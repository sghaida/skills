#!/usr/bin/env node
import { dirname, join, resolve } from "node:path";
import { lstatSync } from "node:fs";
import { parseArgs } from "node:util";
import { API, formatDiagnostics, type Diagnostic, type ParsedCommandLine, type Snapshot } from "typescript/sync";
import { inspectCache, SnapshotCache } from "./cache.ts";
import { readGitChurn } from "./git-churn.ts";
import { buildProjectReport } from "./report.ts";
import { evaluatePolicy, isDuplicationEngine, readPolicy, resolvePolicyPath } from "./policy.ts";
import { renderReport, saveProjectReport, type ViewOptions } from "./report-view.ts";

const usage = `Usage: ts-code-health <path-to-tsconfig.json> [--format text|json|compact]
  [--check] [--fail-under <score>] [--max-function-lines <count>] [--workspace]
  [--duplication-engine internal|jscpd|jscpd-rs]
  [--save-report | --no-save-report]
  [--cache | --no-cache] [--cache-file <path>] [--cache-info] [--cache-debug]
  [--file <path> | --directory <path> | --package <path>]
  [--include-tests | --no-include-tests] [--include-git-churn]
  [--verbose] [--max-findings <count>] [--explain-hotspots] [--hotspots-scope file|directory]

--save-report saves an ignored .code-health/ts-full-scan.json beside the config,
with local Git provenance when available. The skill launcher enables it by default.`;

const cliOptions = {
  format: { type: "string" },
  check: { type: "boolean", default: false },
  cache: { type: "boolean" },
  "cache-file": { type: "string" },
  "cache-info": { type: "boolean", default: false },
  "cache-debug": { type: "boolean", default: false },
  "fail-under": { type: "string" },
  file: { type: "string" },
  directory: { type: "string" },
  package: { type: "string" },
  verbose: { type: "boolean", default: false },
  "max-findings": { type: "string" },
  "max-function-lines": { type: "string" },
  workspace: { type: "boolean", default: false },
  "duplication-engine": { type: "string" },
  "save-report": { type: "boolean", default: false },
  "explain-hotspots": { type: "boolean", default: false },
  "hotspots-scope": { type: "string" },
  "include-tests": { type: "boolean" },
  "include-git-churn": { type: "boolean" },
} as const;

/** Parses CLI syntax against the declared option schema. */
function readArguments(args: string[]) {
  return parseArgs({ args, options: cliOptions, allowPositionals: true, allowNegative: true });
}

/** Holds optional arguments after syntactic parsing and before semantic validation. */
type ArgumentValues = ReturnType<typeof readArguments>["values"];

/** Resolves the selected scope and rejects competing selectors. */
function readSelection({ file, directory, package: pkg }: ArgumentValues): ViewOptions["selection"] {
  const selectors = [file, directory, pkg].filter((value) => value !== undefined);
  if (selectors.length > 1 || selectors.includes("")) throw new Error("Provide at most one nonempty file or directory selector");
  const path = selectors.at(0);
  return path === undefined ? undefined : {
    kind: file === undefined ? "directory" : "file", path,
  };
}

/** Validates a CLI count without accepting fractions, signs, or unsafe integers. */
function readCount(raw: string, minimum: number, message: string): number {
  const value = Number(raw);
  if (!/^\d+$/.test(raw) || !Number.isSafeInteger(value) || value < minimum) throw new Error(message);
  return value;
}

/** Validates the optional overall CLI score threshold. */
function readMinimum(minimum: string | undefined): number | undefined {
  if (minimum === undefined) return undefined;
  const value = Number(minimum);
  if (!minimum.trim() || !Number.isFinite(value) || value < 0 || value > 10) {
    throw new Error("--fail-under must be a number from 0 to 10");
  }
  return value;
}

/** Validates the requested report format. */
function readFormat(raw: string | undefined): ViewOptions["format"] {
  const format = raw ?? "text";
  if (format !== "text" && format !== "json" && format !== "compact") throw new Error(`Unknown format: ${format}`);
  return format;
}

/** Normalizes the package alias for ranking directory hotspots. */
function readHotspotScope(raw: string | undefined): ViewOptions["hotspotsScope"] {
  const scope = raw ?? "file";
  if (scope !== "file" && scope !== "directory" && scope !== "package") throw new Error(`Unknown hotspots scope: ${scope}`);
  return scope === "file" ? "file" : "directory";
}

/** Builds presentation settings independently of analysis and cache options. */
function readView(values: ArgumentValues, root: string): ViewOptions {
  const format = readFormat(values.format);
  const hotspotsScope = readHotspotScope(values["hotspots-scope"]);
  const maxFindings = readCount(values["max-findings"] ?? "10", 0, "--max-findings must be a nonnegative integer");
  const failUnder = readMinimum(values["fail-under"]);
  const selection = readSelection(values);
  return {
    format, root, verbose: values.verbose, maxFindings, hotspotsScope,
    explain: values["explain-hotspots"], ...(selection && { selection }), ...(failUnder !== undefined && { failUnder }),
  };
}

/** Prevents inspection from being combined with options that request an actual scan. */
function validateCacheInfo(values: ArgumentValues, view: ViewOptions): void {
  const requiresScan = [
    values.check, view.selection !== undefined, values.cache === false,
    view.failUnder !== undefined, values["include-git-churn"],
  ].includes(true);
  if (requiresScan) {
    throw new Error("--cache-info cannot be combined with checks, selections, Git churn, or --no-cache");
  }
}

/** Resolves cache location and rejects caching for enforced policy checks. */
function readCacheOptions(values: ArgumentValues, view: ViewOptions) {
  const cacheInfo = values["cache-info"];
  const cacheDebug = values["cache-debug"];
  const cacheLocation = values["cache-file"];
  if (cacheLocation === "") throw new Error("--cache-file requires a nonempty path");
  const cachePath = cacheLocation === undefined ? undefined : resolve(view.root, cacheLocation);
  const cacheEnabled = !cacheInfo && (values.cache ?? cachePath !== undefined);
  if (cacheEnabled && values.check) throw new Error("Caching cannot be combined with --check");
  if (cacheInfo) validateCacheInfo(values, view);
  return { cacheEnabled, cacheInfo, cacheDebug, cachePath };
}

/** Validates CLI options and separates scan settings from presentation. */
function parseOptions(args: string[]) {
  const { positionals, values } = readArguments(args);
  const [config] = positionals;
  if (!config || positionals.length !== 1) throw new Error("Provide one TypeScript config path");
  const configPath = resolve(config);
  const view = readView(values, dirname(configPath));
  const cache = readCacheOptions(values, view);
  const rawLineLimit = values["max-function-lines"];
  const lineLimit = rawLineLimit === undefined ? undefined :
    readCount(rawLineLimit, 1, "--max-function-lines must be a positive integer");
  const engine = values["duplication-engine"];
  if (engine !== undefined && !isDuplicationEngine(engine)) throw new Error("--duplication-engine must be internal, jscpd, or jscpd-rs");
  const gitChurn = values["include-git-churn"];
  const needsReport = [
    values.format !== undefined, values.check, view.selection, view.explain, view.failUnder !== undefined,
    gitChurn, cache.cacheEnabled, lineLimit !== undefined, values.workspace, engine !== undefined && engine !== "internal",
  ].some(Boolean);
  return { config, configPath, check: values.check, ...cache, view, needsReport, includeTests: values["include-tests"],
    gitChurn, lineLimit, workspace: values.workspace, engine, saveReport: values["save-report"] } as const;
}

/** Recognizes test filename conventions without reading the file. */
function isTestFile(path: string): boolean {
  return /(?:^|[/\\])__tests__(?:[/\\])|(?:\.test|\.spec)\.tsx?$/.test(path);
}

/** Reads the entry configuration and, when requested, its transitive references. */
function loadProjects(compiler: API, entry: string, workspace: boolean): Map<string, ParsedCommandLine> {
  const projects = new Map<string, ParsedCommandLine>();
  const pending = [entry];
  for (const path of pending) {
    if (projects.has(path)) continue;
    const project = compiler.parseConfigFile(path);
    if (project.errors.length > 0) throw new Error(formatDiagnostics(project.errors, compiler).trimEnd());
    projects.set(path, project);
    if (workspace) {
      for (const { path } of project.projectReferences ?? []) pending.push(referenceConfig(path));
    }
  }
  return projects;
}

/** Resolves both directory and explicit config-file references. */
function referenceConfig(reference: string): string {
  const path = resolve(reference);
  // eslint-disable-next-line security/detect-non-literal-fs-filename -- Classify a reference from the caller-selected config; this only reads metadata.
  return path.endsWith(".json") || lstatSync(path, { throwIfNoEntry: false })?.isFile()
    ? path : join(path, "tsconfig.json");
}

/** Loads the policy and rejects CLI overrides that would change the configured scan. */
function loadCheckedPolicy(opts: ReturnType<typeof parseOptions>) {
  let path = join(dirname(opts.configPath), ".ts-code-health.json");
  let policy: ReturnType<typeof readPolicy>;
  try {
    path = resolvePolicyPath(path);
    policy = readPolicy(path);
  } catch (error) {
    throw new Error(`Could not load policy ${path}: ${error instanceof Error ? error.message : String(error)}`);
  }
  checkOverride(opts.includeTests, policy.includeTests, "--include-tests conflicts with the configured include_tests policy");
  if (policy.requiresGitChurn && opts.gitChurn === false) {
    throw new Error("--no-include-git-churn conflicts with the configured maximum_git_churn policy");
  }
  checkOverride(opts.lineLimit, policy.lineLimit, "--max-function-lines conflicts with the configured max_function_lines policy");
  checkOverride(opts.engine, policy.engine, "--duplication-engine conflicts with the configured duplication_engine policy");
  return policy;
}

/** Rejects an explicitly supplied value that disagrees with a policy setting. */
function checkOverride<T>(requested: T | undefined, configured: T | undefined, message: string): void {
  if (requested !== undefined && configured !== undefined && requested !== configured) throw new Error(message);
}

/** Assigns each selected source to one program and keeps its syntax diagnostics. */
function collectSources(snapshot: Snapshot, projects: ReadonlyMap<string, ParsedCommandLine>, files: readonly string[]) {
  const owners = new Map<string, NonNullable<ReturnType<typeof snapshot.getConfiguredProject>>>();
  const selected = new Set(files);
  const diagnostics: Diagnostic[] = [];
  for (const [path, parsed] of projects) {
    const configured = snapshot.getConfiguredProject(path);
    if (!configured) throw new Error(`Could not open TypeScript project ${path}`);
    const loaded = new Set(configured.program.getSourceFileNames());
    const readable = parsed.fileNames.filter((file) => selected.has(file) && !owners.has(file) && loaded.has(file));
    for (const file of readable) owners.set(file, configured);
    if (readable.length > 0) diagnostics.push(...configured.program.getSyntacticDiagnostics(readable));
  }
  return { owners, diagnostics };
}

/** Adds the entry config to compiler errors while retaining the compiler diagnostic. */
function openProjects(compiler: API, opts: ReturnType<typeof parseOptions>) {
  try {
    return loadProjects(compiler, opts.configPath, opts.workspace);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`Could not load config ${opts.config}: ${message}`);
  }
}

/** Prints the stored cache metadata without opening a compiler snapshot. */
function showCache(opts: ReturnType<typeof parseOptions>, project: ParsedCommandLine): number {
  const info = inspectCache(opts.configPath, project.options, opts.cachePath);
  if (opts.view.format === "json") {
    console.log(JSON.stringify(info, null, 2));
  } else {
    console.log(`TypeScript scan cache: ${info.status} (${info.file_snapshots} file snapshots)`);
    console.log(`Path: ${info.path}`);
  }
  return info.status === "invalid" ? 2 : 0;
}

/** Applies the requested test selection to the compiler's input files. */
function selectFiles(
  projects: ReadonlyMap<string, ParsedCommandLine>,
  policyTests: boolean | undefined, requestedTests: boolean | undefined,
) {
  const includeTests = policyTests ?? requestedTests ?? true;
  const discovered = [...new Set([...projects.values()].flatMap(({ fileNames }) => fileNames))]
    .filter((file) => /\.tsx?$/.test(file)).sort();
  const files = includeTests ? discovered : discovered.filter((file) => !isTestFile(file));
  return { files, includeTests, excludedTests: discovered.length - files.length };
}

/** Reads the Git evidence only when explicitly requested or required by policy. */
function scanChurn(opts: ReturnType<typeof parseOptions>, policy: ReturnType<typeof readPolicy> | undefined) {
  if (!opts.gitChurn && !policy?.requiresGitChurn) return undefined;
  try {
    return readGitChurn(opts.view.root);
  } catch (error) {
    throw new Error(`Could not read Git churn: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/** Combines policy-controlled measurement settings with CLI options and defaults. */
function measurementSettings(opts: ReturnType<typeof parseOptions>, policy: ReturnType<typeof readPolicy> | undefined) {
  const lineLimit = policy?.lineLimit ?? opts.lineLimit;
  return {
    ...(lineLimit !== undefined && { lineLimit }),
    engine: policy?.engine ?? opts.engine ?? "internal",
  };
}

/** Measures and renders the selected project while retaining project-wide policy evidence. */
function emitReport(
  opts: ReturnType<typeof parseOptions>,
  project: ParsedCommandLine,
  policy: ReturnType<typeof readPolicy> | undefined,
  selection: ReturnType<typeof selectFiles>,
  { owners, diagnostics }: ReturnType<typeof collectSources>,
): number {
  const { config, configPath } = opts;
  const cache = opts.cacheEnabled ? new SnapshotCache(configPath, project.options, opts.cachePath, opts.cacheDebug) : undefined;
  const churn = scanChurn(opts, policy);
  try {
    const report = buildProjectReport(
      configPath, selection.files, diagnostics,
      (file) => owners.get(file)?.program.getSourceFile(file),
      (file) => {
        const owner = owners.get(file);
        if (!owner) throw new Error(`Missing TypeScript program for ${file}`);
        return {
          resolveModule: (node) => owner.program.getResolvedModuleFromModuleSpecifier(node),
          hasAmbientModule: (node) => owner.checker.getSymbolAtLocation(node) !== undefined,
          verbatim: owner.parsedCommandLine.options.verbatimModuleSyntax === true,
        };
      },
      {
        includeTests: selection.includeTests,
        excludedTests: selection.excludedTests,
        ...measurementSettings(opts, policy),
        workspace: opts.workspace,
        ...(cache && { cache }),
        ...(churn && { churn }),
      },
    );
    cache?.finish();
    return presentReport(report, policy, opts);
  } catch (error) {
    throw new Error(`Could not analyze ${config}: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/** Applies project-wide gates before saving or displaying any focused view. */
function presentReport(
  report: ReturnType<typeof buildProjectReport>,
  policy: ReturnType<typeof readPolicy> | undefined,
  opts: ReturnType<typeof parseOptions>,
): number {
  const fallback = report.configuration.duplication_fallback;
  if (fallback !== undefined) {
    console.error(`jscpd-rs failed; scoring duplication with internal detector: ${fallback}`);
  }
  const verdict = policy && evaluatePolicy(report, policy);
  if (opts.saveReport) saveProjectReport(report, verdict, opts.view);
  return opts.needsReport ? renderReport(report, verdict, opts.view) : 0;
}

/** Prints the syntax-only summary and reports unreadable files and diagnostics. */
function emitSyntax(compiler: API, files: readonly string[], { owners, diagnostics }: ReturnType<typeof collectSources>): number {
  const missing = files.filter((file) => !owners.has(file));
  for (const file of missing) {
    console.error(`Could not read ${file}`);
  }
  if (diagnostics.length > 0) {
    process.stderr.write(formatDiagnostics(diagnostics, compiler));
  }
  if (missing.length > 0 || diagnostics.length > 0) {
    return 2;
  }
  const label = files.length === 1 ? "file" : "files";
  console.log(`Parsed ${files.length} TypeScript source ${label}.`);
  return 0;
}

/** Opens the requested compiler inputs and dispatches to inspection or scan. */
function execute(opts: ReturnType<typeof parseOptions>): number {
  const policy = opts.check ? loadCheckedPolicy(opts) : undefined;
  using compiler = new API({ runExternalCode: false });
  const projects = openProjects(compiler, opts);
  const project = projects.get(opts.configPath);
  if (!project) throw new Error(`Missing parsed project ${opts.configPath}`);
  if (opts.cacheInfo) return showCache(opts, project);
  if (opts.cacheDebug && !opts.cacheEnabled) console.error("Cache state: BYPASSED");
  const selection = selectFiles(projects, policy?.includeTests, opts.includeTests);
  if (selection.files.length === 0) throw new Error(`No .ts or .tsx files selected by ${opts.config}`);
  using snapshot = compiler.createSnapshot({ openProjects: [...projects.keys()], ensurePrograms: true });
  const sources = collectSources(snapshot, projects, selection.files);
  return emitScan(compiler, opts, project, policy, selection, sources);
}

/** Saves full evidence while keeping syntax-only output unchanged when requested. */
function emitScan(
  compiler: API, opts: ReturnType<typeof parseOptions>, project: ParsedCommandLine,
  policy: ReturnType<typeof readPolicy> | undefined, selection: ReturnType<typeof selectFiles>,
  sources: ReturnType<typeof collectSources>,
): number {
  if (opts.needsReport || opts.saveReport) {
    const status = emitReport(opts, project, policy, selection, sources);
    if (opts.needsReport || status !== 0) return status;
  }
  return emitSyntax(compiler, selection.files, sources);
}

/** Runs the requested scan or cache inspection and returns the CLI exit code. */
function run(args: string[]): number {
  if (args.length === 1 && (args[0] === "--help" || args[0] === "-h")) {
    console.log(usage);
    return 0;
  }
  let opts: ReturnType<typeof parseOptions>;
  try {
    opts = parseOptions(args);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    console.error(usage);
    return 2;
  }
  try {
    return execute(opts);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    return 2;
  }
}

process.exitCode = run(process.argv.slice(2));
