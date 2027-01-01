import { isAbsolute, relative, resolve, sep } from "node:path";
import { updateFullReport } from "./full-report.ts";
import type { Finding } from "./metrics.ts";
import type { PolicyResult } from "./policy.ts";
import type { ProjectReport } from "./report.ts";
import { scoreProject, type Scores } from "./scoring.ts";

/** Represents one source file as stored in the underlying project report. */
type File = ProjectReport["files"][number];
/** Lists the supported project report formats. */
type Format = "json" | "text" | "compact";
/** Identifies the filesystem unit used for selection or hotspot ranking. */
type Scope = "file" | "directory";

/** Controls report presentation and an optional CLI gate without changing scan inputs. */
export interface ViewOptions {
  format: Format;
  root: string;
  selection?: { kind: Scope; path: string };
  hotspotsScope: Scope;
  explain: boolean;
  maxFindings: number;
  verbose: boolean;
  failUnder?: number;
}

/** Holds a focused score and counts derived from the full project's evidence. */
interface ScopeScore extends Scores {
  path: string;
  file_count: number;
  function_count: number;
}

/** Orders report-relative paths independently of the current locale. */
function comparePaths(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** Returns the parent of a report-relative path, using a dot for root files. */
function directory(path: string): string {
  return path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : ".";
}

/** Scores a file or directory using project-wide clone and dependency evidence. */
function scoreScope(project: ProjectReport, path: string, files: readonly File[]): ScopeScore {
  const paths = new Set(files.map((file) => file.path));
  const functions = files.flatMap((file) => file.functions ?? []);
  let total = 0;
  let duplicated = 0;
  let maxFanOut = 0;
  let unresolved = 0;
  for (const fn of functions) {
    total += fn.body_tokens;
    duplicated += fn.duplicated_tokens;
  }
  for (const file of files) {
    const targets = new Set<string>();
    for (const dependency of file.imports ?? []) {
      if (dependency.kind !== "runtime") continue;
      if (dependency.target !== undefined) targets.add(dependency.target);
      if (dependency.resolution === "unresolved") unresolved++;
    }
    maxFanOut = Math.max(maxFanOut, targets.size);
  }
  const duplication = project.configuration.duplication_engine === "jscpd-rs"
    ? project.metrics.duplication
    : { window_tokens: project.metrics.duplication.window_tokens, total_tokens: total, duplicated_tokens: duplicated };
  return {
    path,
    file_count: files.length,
    function_count: functions.length,
    ...scoreProject(project.analysis_status === "complete", [{ functions }], duplication, {
      max_runtime_fan_out: maxFanOut,
      unresolved_runtime_imports: unresolved,
      runtime_cycles: project.dependencies.runtime_cycles.filter((cycle) => cycle.some((member) => paths.has(member))),
    }, project.configuration.max_function_lines),
  };
}

/** Ranks up to five scored scopes, keeping the score cutoff only for unfiltered views. */
function topHotspots(scopes: readonly ScopeScore[], selected: boolean): ScopeScore[] {
  return scopes.filter(({ code_health_score: score }) => score !== null && (selected || score < 8))
    .sort((a, b) => (a.code_health_score ?? 10) - (b.code_health_score ?? 10) || comparePaths(a.path, b.path))
    .slice(0, 5);
}

/** Selects project files for display and rejects views with no parsed evidence. */
function resolveSelection(project: ProjectReport, options: ViewOptions): File[] {
  if (!options.selection) return project.files;
  const { kind, path } = options.selection;
  const rel = relative(options.root, resolve(options.root, path)).split(sep).join("/") || ".";
  if ((rel === ".." || rel.startsWith("../") || isAbsolute(rel)) &&
      !project.files.some((file) => kind === "file" ? file.path === rel : directory(file.path) === rel)) {
    throw new Error(`Selected ${kind} is outside the project: ${path}`);
  }
  const files = project.files.filter((file) => kind === "file" ? file.path === rel : directory(file.path) === rel);
  if (!files.some((file) => file.status === "parsed")) {
    throw new Error(`No parsed files in selected ${kind}: ${path}`);
  }
  return files;
}

/** Connects a hotspot's dimensions to its longest and highest-branching functions. */
function explain(scope: ScopeScore, files: readonly File[]) {
  const functions = files.flatMap((file) => (file.functions ?? []).map((fn) => ({ file: file.path, ...fn })));
  const longest = [...functions].sort((a, b) => b.source_lines - a.source_lines).at(0);
  const mostComplex = [...functions].sort((a, b) => b.branching_complexity - a.branching_complexity).at(0);
  return {
    path: scope.path,
    dimensions: scope.dimensions,
    longest_function: longest ?? null,
    most_complex_function: mostComplex ?? null,
  };
}

/** Displays missing scores explicitly rather than treating them as zero. */
function formatScore(score: number | null): number | string {
  return score ?? "unavailable";
}

/** Orders findings by failed-gate relevance, severity, and deterministic source location. */
function findingsFor(files: readonly File[], policy: PolicyResult | undefined) {
  const failed = new Set(policy?.checks.filter((check) => check.status !== "PASS").map((check) => check.name));
  const related: Record<Finding["rule"], string[]> = {
    "long-function": ["minimum_dimensions.structure", "maximum_function_lines"],
    "deep-nesting": ["minimum_dimensions.structure", "maximum_nesting"],
    "high-branching": ["minimum_dimensions.complexity", "maximum_branching_complexity"],
    "complex-jsx-component": ["minimum_dimensions.structure"],
  };
  /** Identifies findings that directly explain an unsuccessful policy comparison. */
  const relevant = (rule: Finding["rule"]) => related[rule].some((name) => failed.has(name));
  return files.flatMap((file) => (file.findings ?? []).map((finding) => ({ ...finding, path: file.path })))
    .sort((a, b) => Number(relevant(b.rule)) - Number(relevant(a.rule)) ||
      Number(b.severity === "warning") - Number(a.severity === "warning") ||
      comparePaths(a.path, b.path) || a.line - b.line || comparePaths(a.rule, b.rule));
}

/** Sends source-located diagnostics to stderr so stdout can hold a standalone report. */
export function writeDiagnostics(diagnostics: ProjectReport["diagnostics"]): void {
  for (const { file, line, column, code, message } of diagnostics) {
    const location = file === undefined ? "" : `${file}${line === undefined ? "" : `:${line}:${column}`}: `;
    console.error(`${location}${code}: ${message}`);
  }
}

/** Computes focused file and directory scores from the selected evidence. */
function scoreSelection(project: ProjectReport, selected: readonly File[]) {
  const grouped = new Map<string, File[]>();
  const files = selected.map((file) => {
    const dir = directory(file.path);
    const group = grouped.get(dir);
    if (group) group.push(file);
    else grouped.set(dir, [file]);
    return { ...file, ...scoreScope(project, file.path, [file]) };
  });
  const directories = [...grouped].map(([path, group]) => scoreScope(project, path, group))
    .sort((a, b) => comparePaths(a.path, b.path));
  return { files, directories };
}

/** Returns the most changed files for an unfiltered view with Git evidence. */
function rankGitHotspots(files: readonly File[]) {
  return files.filter((file) => (file.git_churn ?? 0) > 0)
    .sort((a, b) => (b.git_churn ?? 0) - (a.git_churn ?? 0) || comparePaths(a.path, b.path))
    .slice(0, 5).map(({ path, git_churn }) => ({ path, git_churn }));
}

/** Describes the requested focus separately from project-wide metrics. */
function describeSelection(scores: ReturnType<typeof scoreSelection>, requested: ViewOptions["selection"]) {
  if (!requested) return undefined;
  const focus = (requested.kind === "file" ? scores.files : scores.directories).at(0);
  if (!focus) return undefined;
  return {
    kind: requested.kind,
    path: focus.path,
    code_health_score: focus.code_health_score,
    classification: focus.classification,
    dimensions: focus.dimensions,
    file_count: focus.file_count,
  };
}

/** Computes the optional overall gate without treating missing scores as zero. */
function describeGate(score: number | null, threshold: number | undefined) {
  if (threshold === undefined) return undefined;
  return {
    threshold, measured: score,
    status: score === null ? "UNAVAILABLE" : score >= threshold ? "PASS" : "FAIL",
  };
}

/** Projects the complete report into its presentation fields. */
function projectView(project: ProjectReport, selected: readonly File[], policy: PolicyResult | undefined, options: ViewOptions) {
  const scores = scoreSelection(project, selected);
  const ranking = options.hotspotsScope === "file" ? scores.files : scores.directories;
  const hotspots = topHotspots(ranking, options.selection !== undefined);
  const gitHotspots = options.selection !== undefined || project.health.git_churn === null ? undefined : rankGitHotspots(scores.files);
  const explanations = options.explain ? hotspots.map((scope) => explain(scope, selected.filter((file) =>
    options.hotspotsScope === "file" ? file.path === scope.path : directory(file.path) === scope.path
  ))) : undefined;
  return {
    ...project, ...scores, hotspots, policy,
    fail_under: describeGate(project.code_health_score, options.failUnder),
    selection: describeSelection(scores, options.selection),
    hotspot_explanations: explanations, git_hotspots: gitHotspots,
  };
}

/** Writes project status and optional supplemental summaries. */
function writeOverview(project: ProjectReport): void {
  console.log(`TypeScript health: ${formatScore(project.code_health_score)} (${project.classification}; ${project.scoring_version}; ${project.analysis_status})`);
  console.log(`Analyzed: ${project.files.length} files, ${project.metrics.function_count} functions, ${project.health.source_lines} source lines`);
  if (project.package_architecture) {
    const graph = project.package_architecture;
    console.log(`Packages: ${graph.packages.length} | Runtime cycles: ${graph.runtime_cycles.length} | Unassigned files: ${graph.unassigned_files}`);
  }
  if (project.alternate_duplication) {
    const qualifier = project.configuration.duplication_engine === "jscpd-rs" ? "used for duplication scoring" : "informational";
    console.log(`${project.alternate_duplication.engine}: ${project.alternate_duplication.clones.length} clone pairs (${qualifier})`);
  }
}

/** Writes compact or text policy status, including optional focused and CLI scores. */
function writeStatus(view: ReturnType<typeof projectView>, compact: boolean): void {
  const { policy, selection, fail_under: gate } = view;
  if (compact) {
    const count = policy?.checks.filter((check) => check.status === "PASS").length;
    console.log(`Policy: ${policy?.status ?? "NOT CHECKED"}${policy ? ` (${count}/${policy.checks.length} checks passed)` : ""}`);
  } else if (policy) {
    console.log(`Policy: ${policy.status}`);
  }
  if (selection) console.log(`Selected ${selection.kind} ${selection.path}: ${formatScore(selection.code_health_score)}`);
  if (gate) console.log(`${gate.status} --fail-under: ${formatScore(gate.measured)} >= ${gate.threshold}`);
}

/** Prints detailed gate comparisons when useful, always including failed comparisons. */
function writeChecks(policy: PolicyResult | undefined, summarize: boolean): void {
  for (const item of policy?.checks ?? []) {
    if (!summarize || item.status !== "PASS") {
      console.log(`${item.status} ${item.name}: ${formatScore(item.measured)} ${item.operator} ${item.threshold}`);
    }
  }
}

/** Writes ranked evidence with a bounded findings list for compact reports. */
function writeEvidence(view: ReturnType<typeof projectView>, limit: number | undefined): void {
  for (const hotspot of view.hotspots) console.log(`Hotspot ${hotspot.path}: ${formatScore(hotspot.code_health_score)}`);
  for (const hotspot of view.git_hotspots ?? []) console.log(`Git churn ${hotspot.path}: ${hotspot.git_churn} changed lines`);
  const findings = findingsFor(view.files, view.policy);
  const displayed = findings.slice(0, limit);
  for (const finding of displayed) console.log(`${finding.path}:${finding.line}: ${finding.message}`);
  if (displayed.length !== findings.length) console.log(`Findings: ${displayed.length}/${findings.length} shown`);
}

/** Writes the scored dimensions used by both complete and failed compact reports. */
function writeDimensions(view: ReturnType<typeof projectView>): void {
  for (const [dimension, score] of Object.entries(view.selection?.dimensions ?? view.dimensions)) {
    console.log(`${dimension}: ${formatScore(score)}`);
  }
}

/** Writes detail sections while keeping failed checks visible in passing summaries. */
function writeDetailSections(view: ReturnType<typeof projectView>, options: ViewOptions, summarize: boolean): void {
  const showDetails = !summarize || !isPassingSummary(view);
  if (showDetails) writeDimensions(view);
  writeChecks(view.policy, summarize);
  if (showDetails) writeEvidence(view, options.format === "compact" ? options.maxFindings : undefined);
}

/** Writes the optional function explanations for ranked scopes. */
function writeExplanations(items: ReturnType<typeof projectView>["hotspot_explanations"]): void {
  for (const item of items ?? []) {
    if (item.longest_function) console.log(`${item.path} longest: ${item.longest_function.name} (${item.longest_function.source_lines} lines)`);
    if (item.most_complex_function) console.log(`${item.path} most complex: ${item.most_complex_function.name} (${item.most_complex_function.branching_complexity} branches)`);
  }
}

/** Determines whether the passing summary can omit dimensions and findings. */
function isPassingSummary(view: ReturnType<typeof projectView>): boolean {
  return view.policy?.status === "PASS" && (!view.fail_under || view.fail_under.status === "PASS") && !view.selection;
}

/** Emits the human-readable report without hiding failed checks or diagnostics. */
function writeText(view: ReturnType<typeof projectView>, options: ViewOptions): void {
  writeOverview(view);
  const compact = options.format === "compact";
  writeStatus(view, compact);
  const summarize = compact && !options.verbose;
  writeDetailSections(view, options, summarize);
  writeExplanations(view.hotspot_explanations);
  writeDiagnostics(view.diagnostics);
  if (view.dependencies.unresolved_runtime_imports > 0) {
    console.error(`Unresolved runtime imports: ${view.dependencies.unresolved_runtime_imports}; coupling and overall score unavailable.`);
  }
}

/** Returns the exit code independently of presentation and selection. */
function reportExit({ analysis_status, policy, fail_under: gate }: ReturnType<typeof projectView>): number {
  if (analysis_status === "partial" || policy?.status === "ERROR" || gate?.status === "UNAVAILABLE") return 2;
  return policy?.status === "FAIL" || gate?.status === "FAIL" ? 3 : 0;
}

/** Persists unfiltered JSON independently of compact output and focused views. */
export function saveProjectReport(project: ProjectReport, policy: PolicyResult | undefined, options: ViewOptions): void {
  if (project.analysis_status !== "complete") {
    console.error("Full report not updated: analysis is incomplete");
    return;
  }
  const full = { ...options };
  delete full.selection;
  updateFullReport(options.root, projectView(project, project.files, policy, { ...full, explain: false, hotspotsScope: "file" }));
}

/** Renders the requested view and returns the exit code for the project-wide result. */
export function renderReport(project: ProjectReport, policy: PolicyResult | undefined, options: ViewOptions): number {
  let selected: File[];
  try {
    selected = resolveSelection(project, options);
  } catch (error) {
    writeDiagnostics(project.diagnostics);
    console.error(error instanceof Error ? error.message : String(error));
    return 2;
  }
  const view = projectView(project, selected, policy, options);
  if (options.format === "json") console.log(JSON.stringify(view, null, 2));
  else writeText(view, options);
  return reportExit(view);
}
