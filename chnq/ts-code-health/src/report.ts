import { dirname, isAbsolute, relative, sep } from "node:path";
import type { SourceFile, StringLiteralLikeNode } from "typescript/ast";
import type { Diagnostic, ResolvedModule } from "typescript/sync";
import type { SnapshotCache } from "./cache.ts";
import { resolveDependencies, summarizeDependencies, type Dependency } from "./dependencies.ts";
import type { FileHealth } from "./file-health.ts";
import { measureProject, type Finding, type FunctionMetrics } from "./metrics.ts";
import { scoreProject, type Scores } from "./scoring.ts";
import { summarizePackages } from "./workspace.ts";
import { detectJscpd } from "./jscpd.ts";
import type { DuplicationEngine } from "./policy.ts";

/** Describes whether metrics could be collected from a selected source file. */
type FileStatus = "parsed" | "syntax_error" | "unreadable";

/** Stores a diagnostic with config-relative paths and one-based coordinates when available. */
interface ReportDiagnostic {
  file?: string;
  line?: number;
  column?: number;
  code: string;
  message: string;
}

/** Represents the complete project analysis before presentation filters are applied. */
export interface ProjectReport extends Scores {
  schema_version: "1.3";
  language: "typescript";
  max_score: 10;
  analysis_status: "complete" | "partial";
  files: {
    path: string;
    status: FileStatus;
    functions?: FunctionMetrics[];
    imports?: Dependency[];
    findings?: Finding[];
    dependency_metrics?: { runtime_fan_in: number; runtime_fan_out: number; runtime_dependency_depth: number };
    git_churn?: number;
    health?: FileHealth;
  }[];
  diagnostics: ReportDiagnostic[];
  metrics: ReturnType<typeof measureProject>["summary"];
  dependencies: ReturnType<typeof summarizeDependencies>["summary"];
  package_architecture?: ReturnType<typeof summarizePackages>;
  alternate_duplication?: ReturnType<typeof detectJscpd>;
  configuration: {
    include_tests: boolean;
    excluded_test_files: number;
    max_function_lines?: number;
    duplication_engine: "internal" | "jscpd-rs";
    duplication_fallback?: string;
  };
  health: FileHealth & {
    max_function_lines: number;
    max_branching_complexity: number;
    max_nesting: number;
    duplication_percent: number;
    git_churn: number | null;
    documentation_percent: number | null;
  };
}

/** Orders paths and diagnostics consistently without locale-dependent collation. */
function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

/** Describes the per-program import resolver for a selected source. */
interface Resolution {
  // eslint-disable-next-line no-unused-vars, @typescript-eslint/no-redundant-type-constituents -- Typed callback may not resolve a module.
  resolveModule: (node: StringLiteralLikeNode) => ResolvedModule | undefined;
  // eslint-disable-next-line no-unused-vars -- Parameter name belongs to the callback type.
  hasAmbientModule: (node: StringLiteralLikeNode) => boolean;
  verbatim: boolean;
}

/** Supplies measurement settings without changing report presentation. */
interface AnalysisOptions {
  includeTests: boolean;
  excludedTests: number;
  lineLimit?: number;
  workspace?: boolean;
  engine: DuplicationEngine;
  cache?: SnapshotCache;
  churn?: ReadonlyMap<string, number>;
}

/** Maps compiler diagnostics to report-relative source positions. */
// eslint-disable-next-line no-unused-vars -- Parameter name belongs to the callback type.
function reportDiagnostic(diagnostic: Diagnostic, reportPath: (file: string) => string): ReportDiagnostic {
  const { fileName, startPosition } = diagnostic;
  return {
    ...(fileName && { file: reportPath(fileName) }),
    ...(startPosition && { line: startPosition.line + 1, column: startPosition.character + 1 }),
    code: `${diagnostic.source || "TS"}${diagnostic.code}`,
    message: diagnostic.text,
  };
}

/** Orders diagnostics by path, location, and message. */
function compareDiagnostics(left: ReportDiagnostic, right: ReportDiagnostic): number {
  const path = compareText(left.file ?? "", right.file ?? "");
  const line = compareCoordinate(left.line, right.line);
  const column = compareCoordinate(left.column, right.column);
  return path || line || column || compareText(left.code, right.code) || compareText(left.message, right.message);
}

/** Orders missing source coordinates before one-based source positions. */
function compareCoordinate(left: number | undefined, right: number | undefined): number {
  return (left ?? 0) - (right ?? 0);
}

/** Collects parsed sources and resolves imports while retaining unmeasured file evidence. */
function collectInputs(
  root: string, files: readonly string[], diagnostics: readonly Diagnostic[],
  // eslint-disable-next-line no-unused-vars, @typescript-eslint/no-redundant-type-constituents -- SourceFile is a compiler interface; a source can be unreadable.
  getSource: (file: string) => SourceFile | undefined, getResolution: (file: string) => Resolution,
) {
  /** Converts a compiler filename to the portable path used by the report. */
  const reportPath = (file: string) => relative(root, file).split(sep).join("/");
  const malformed = new Set<string | undefined>(diagnostics.map((diagnostic) => diagnostic.fileName));
  const reportDiagnostics = diagnostics.map((diagnostic) => reportDiagnostic(diagnostic, reportPath));
  const sources = new Map<string, SourceFile>();
  const selected = new Set(files.map(reportPath));
  /** Returns a report path only when the resolved dependency belongs to the scan. */
  const internalPath = (file: string) => {
    const path = reportPath(file);
    return selected.has(path) ? path : undefined;
  };
  const imports = new Map<string, Dependency[]>();
  const reportFiles: ProjectReport["files"] = [];
  for (const file of files) {
    const path = reportPath(file);
    if (malformed.has(file)) {
      reportFiles.push({ path, status: "syntax_error" });
      continue;
    }
    const source = getSource(file);
    if (source) {
      const resolution = getResolution(file);
      sources.set(path, source);
      imports.set(path, resolveDependencies(
        source, resolution.verbatim, resolution.resolveModule, resolution.hasAmbientModule, internalPath,
      ));
    } else {
      reportFiles.push({ path, status: "unreadable" });
      reportDiagnostics.push({
        file: path,
        code: "unreadable_file",
        message: "Could not read source file",
      });
    }
  }
  reportDiagnostics.sort(compareDiagnostics);
  return { sources, imports, reportFiles, reportDiagnostics };
}

/** Adds measured file and dependency facts and summarizes raw source health. */
function summarizeFiles(
  reportFiles: ProjectReport["files"], measured: ReturnType<typeof measureProject>["files"],
  imports: ReadonlyMap<string, Dependency[]>, graph: ReturnType<typeof summarizeDependencies>["files"],
) {
  let maxLines = 0;
  let maxBranching = 0;
  let maxNesting = 0;
  const health: FileHealth = { source_lines: 0, exported_declarations: 0, documented_exports: 0, todos: 0, fixmes: 0 };
  for (const [path, metrics] of measured) {
    const outgoing = imports.get(path);
    const graphMetrics = graph.get(path);
    if (!outgoing || !graphMetrics) throw new Error(`Missing dependency analysis for ${path}`);
    for (const fn of metrics.functions) {
      maxLines = Math.max(maxLines, fn.source_lines);
      maxBranching = Math.max(maxBranching, fn.branching_complexity);
      maxNesting = Math.max(maxNesting, fn.max_nesting);
    }
    for (const key of ["source_lines", "exported_declarations", "documented_exports", "todos", "fixmes"] as const) {
      // eslint-disable-next-line security/detect-object-injection -- Only fixed numeric health fields are accumulated.
      health[key] += metrics.health[key];
    }
    reportFiles.push({ path, status: "parsed", ...metrics, imports: outgoing, dependency_metrics: graphMetrics });
  }
  return { ...health, max_function_lines: maxLines, max_branching_complexity: maxBranching, max_nesting: maxNesting };
}

/** Attaches churn per file and reports unavailable totals for files outside the scan root. */
function applyChurn(files: ProjectReport["files"], churn: AnalysisOptions["churn"]): number | null {
  if (!churn) return null;
  let total: number | null = 0;
  for (const file of files) {
    if (file.path === ".." || file.path.startsWith("../") || isAbsolute(file.path)) {
      total = null;
    } else {
      file.git_churn = churn.get(file.path) ?? 0;
      if (total !== null) total += file.git_churn;
    }
  }
  return total;
}

/** Computes exact report identity only for complete scans using built-in measurements. */
function cacheIdentity(inputs: ReturnType<typeof collectInputs>, options: AnalysisOptions, architecture: ProjectReport["package_architecture"]) {
  if (inputs.reportDiagnostics.length > 0 || options.engine !== "internal") return undefined;
  return options.cache?.reportKey(inputs.sources, [
    [...inputs.imports], options.includeTests, options.excludedTests, options.lineLimit,
    architecture, options.churn && [...options.churn],
  ]);
}

/** Runs the selected detector, preserving the reason for any Rust fallback. */
function externalDuplication(sources: ReadonlyMap<string, SourceFile>, engine: DuplicationEngine) {
  if (engine === "internal" || sources.size === 0) return {};
  if (engine === "jscpd") return { alternate: detectJscpd(sources, engine) };
  try {
    return { alternate: detectJscpd(sources, engine) };
  } catch (error) {
    return { fallback: error instanceof Error ? error.message : String(error) };
  }
}

/** Assembles health metrics and versioned scores from validated scan evidence. */
function assembleReport(
  inputs: ReturnType<typeof collectInputs>, options: AnalysisOptions,
  packageArchitecture: ProjectReport["package_architecture"],
): ProjectReport {
  const { imports, reportFiles, reportDiagnostics, sources } = inputs;
  const complete = reportDiagnostics.length === 0;
  const { files: measured, summary } = measureProject(sources, options.cache, options.lineLimit);
  const { alternate, fallback } = externalDuplication(sources, options.engine);
  if (alternate?.statistics) Object.assign(summary.duplication, alternate.statistics);
  const { files: graph, summary: dependencies } = summarizeDependencies(imports);
  const { max_function_lines, max_branching_complexity, max_nesting, ...health } =
    summarizeFiles(reportFiles, measured, imports, graph);
  const gitChurn = applyChurn(reportFiles, options.churn);
  reportFiles.sort((left, right) => compareText(left.path, right.path));
  return {
    schema_version: "1.3",
    language: "typescript",
    max_score: 10,
    analysis_status: complete ? "complete" : "partial",
    files: reportFiles,
    diagnostics: reportDiagnostics,
    metrics: summary,
    dependencies,
    ...(alternate && { alternate_duplication: alternate }),
    ...(packageArchitecture && { package_architecture: packageArchitecture }),
    configuration: {
      include_tests: options.includeTests,
      excluded_test_files: options.excludedTests,
      duplication_engine: alternate?.statistics ? "jscpd-rs" : "internal",
      ...(fallback !== undefined && { duplication_fallback: fallback }),
      ...(options.lineLimit !== undefined && { max_function_lines: options.lineLimit }),
    },
    health: {
      ...health,
      documentation_percent: health.exported_declarations === 0 ? null :
        100 * health.documented_exports / health.exported_declarations,
      max_function_lines, max_branching_complexity, max_nesting,
      duplication_percent: summary.duplication.total_tokens === 0 ? 0 :
        100 * summary.duplication.duplicated_tokens / summary.duplication.total_tokens,
      git_churn: gitChurn,
    },
    ...scoreProject(complete, measured.values(), summary.duplication, dependencies, options.lineLimit),
  };
}

/** Builds or restores the complete report before applying presentation options. */
export function buildProjectReport(
  config: string, files: readonly string[], diagnostics: readonly Diagnostic[],
  getSource: (file: string) => SourceFile | undefined, getResolution: (file: string) => Resolution,
  options: AnalysisOptions,
): ProjectReport {
  const root = dirname(config);
  const inputs = collectInputs(root, files, diagnostics, getSource, getResolution);
  const architecture = options.workspace ? summarizePackages(root, inputs.imports) : undefined;
  const cacheKey = cacheIdentity(inputs, options, architecture);
  const cached = cacheKey === undefined ? undefined : options.cache?.restoreReport(cacheKey);
  if (cached) return cached;
  const report = assembleReport(inputs, options, architecture);
  if (cacheKey !== undefined) options.cache?.saveReport(cacheKey, report);
  return report;
}
