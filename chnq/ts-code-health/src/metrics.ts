import {
  isBinaryExpression,
  isFunctionLikeDeclaration,
  isJSDocNodeKind,
  isToken,
  isTriviaKind,
  isVariableDeclaration,
  SyntaxKind,
  type FunctionLikeDeclaration,
  type Node,
  type SourceFile,
} from "typescript/ast";
import { measureFileHealth, type FileHealth } from "./file-health.ts";

const windowTokens = 35;
/** Defines the shared thresholds for structural findings and score penalties. */
export const structureLimits = { branches: 5, lines: 60, nesting: 3 } as const;

/** Reports one function's source location, control flow, and clone coverage. */
export interface FunctionMetrics {
  name: string;
  line: number;
  column: number;
  source_lines: number;
  branching_complexity: number;
  max_nesting: number;
  body_tokens: number;
  duplicated_tokens: number;
}

/** Stores file-local function evidence before project-wide clone coverage is calculated. */
interface FunctionModel {
  metrics: Omit<FunctionMetrics, "duplicated_tokens">;
  segments: number[][];
  rendersJsx: boolean;
}

/** Captures the measurements and token dictionary reusable for one unchanged file. */
export interface FileSnapshot {
  tokens: string[];
  functions: FunctionModel[];
  health: FileHealth;
}

/** Defines the two reuse points for file measurements and project-wide duplication. */
export interface MetricsCache {
  /** Retrieves or measures a file snapshot keyed by its path and source contents. */
  // eslint-disable-next-line no-unused-vars -- Parameter names describe the interface contract.
  measure(file: string, text: string, read: () => FileSnapshot): FileSnapshot;
  /** Restores or computes duplicate-token counts for the current functions. */
  // eslint-disable-next-line no-unused-vars -- Parameter names describe the interface contract.
  duplication(functions: readonly FunctionMetrics[], compute: () => number): number;
}

/** Describes a measured, source-located maintainability issue. */
export interface Finding {
  rule: "complex-jsx-component" | "long-function" | "deep-nesting" | "high-branching";
  severity: "info" | "warning";
  line: number;
  column: number;
  message: string;
}

/** Lists the control-flow nodes that increase measured nesting depth. */
const nestingBranches: ReadonlySet<SyntaxKind> = new Set([
  SyntaxKind.IfStatement, SyntaxKind.ForStatement, SyntaxKind.ForInStatement, SyntaxKind.ForOfStatement,
  SyntaxKind.WhileStatement, SyntaxKind.DoStatement, SyntaxKind.SwitchStatement, SyntaxKind.CatchClause,
  SyntaxKind.ConditionalExpression,
]);

/** Identifies short-circuit operators that count as branches without increasing nesting. */
function isShortCircuit(node: Node): boolean {
  if (!isBinaryExpression(node)) return false;
  const kind = node.operatorToken.kind;
  return kind === SyntaxKind.AmpersandAmpersandToken ||
    kind === SyntaxKind.BarBarToken ||
    kind === SyntaxKind.QuestionQuestionToken;
}

/** Identifies JSX nodes without counting the individual syntax kinds at each visit site. */
function isJsxNode(node: Node): boolean {
  return node.kind === SyntaxKind.JsxElement || node.kind === SyntaxKind.JsxSelfClosingElement ||
    node.kind === SyntaxKind.JsxFragment;
}

/** Identifies branch nodes that do not increase nesting depth. */
function isNonNestingBranch(node: Node): boolean {
  return node.kind === SyntaxKind.CaseClause || isShortCircuit(node);
}

/** Measures branching, nesting, and JSX in a function's own body. */
function measureBody(body: Node) {
  let branching = 0;
  let maxNesting = 0;
  let rendersJsx = false;
  /** Walks control flow without attributing nested function bodies to their parent. */
  function visit(node: Node, depth: number): void {
    if (isFunctionLikeDeclaration(node)) return;
    if (isJsxNode(node)) rendersJsx = true;
    if (isNonNestingBranch(node)) branching++;
    if (nestingBranches.has(node.kind)) {
      if (node.kind !== SyntaxKind.SwitchStatement) branching++;
      depth++;
      maxNesting = Math.max(maxNesting, depth);
    }
    node.forEachChild((child) => {
      visit(child, depth);
    });
  }
  visit(body, 0);
  return { branching, maxNesting, rendersJsx };
}

/** Skips nested function bodies while keeping clone windows separated. */
function skipNestedFunction(node: Node, segment: number[], segments: number[][]): number[] | undefined {
  if (!isFunctionLikeDeclaration(node)) return undefined;
  if (segment.length > 0) segments.push(segment);
  return [];
}

/** Adds one compiler token to its file-local dictionary and current segment. */
function appendToken(node: Node, source: SourceFile, dictionary: Map<string, number>, segment: number[]): boolean {
  if (!isToken(node)) return false;
  const text = node.getText(source);
  if (!text) return true;
  const key = `${node.kind}:${text}`;
  let id = dictionary.get(key);
  if (id === undefined) {
    id = dictionary.size;
    dictionary.set(key, id);
  }
  segment.push(id);
  return true;
}

/** Builds exact token sequences bounded by nested functions and ignoring trivia. */
function tokenSegments(body: Node, source: SourceFile, dictionary: Map<string, number>): number[][] {
  const segments: number[][] = [];
  let segment: number[] = [];
  /** Walks non-trivia syntax and delegates token and nested-function handling. */
  function visit(node: Node): void {
    if (isJSDocNodeKind(node.kind) || isTriviaKind(node.kind)) return;
    const nextSegment = skipNestedFunction(node, segment, segments);
    if (nextSegment !== undefined) {
      segment = nextSegment;
      return;
    }
    if (appendToken(node, source, dictionary, segment)) return;
    for (const child of node.getChildren(source)) {
      visit(child);
    }
  }
  visit(body);
  if (segment.length > 0) segments.push(segment);
  return segments;
}

/** Chooses a declared or inferred name for use in findings and reports. */
function functionName(node: FunctionLikeDeclaration, source: SourceFile): string {
  if ("name" in node && node.name) return node.name.getText(source);
  if (node.kind === SyntaxKind.Constructor) return "constructor";
  if (isVariableDeclaration(node.parent) && node.parent.initializer === node) {
    return node.parent.name.getText(source);
  }
  return "(anonymous)";
}

/** Builds a file-local snapshot without depending on other source files. */
function measureFile(source: SourceFile): FileSnapshot {
  const dictionary = new Map<string, number>();
  const functions: FunctionModel[] = [];
  /** Measures each declaration with a body, including nested functions separately. */
  function visit(node: Node): void {
    if (isFunctionLikeDeclaration(node) && node.body) {
      const { line, character } = source.getLineAndCharacterOfPosition(node.getStart(source));
      const end = source.getLineAndCharacterOfPosition(node.getEnd() - 1).line;
      const { branching, maxNesting, rendersJsx } = measureBody(node.body);
      const segments = tokenSegments(node.body, source, dictionary);
      functions.push({
        metrics: {
          name: functionName(node, source),
          line: line + 1,
          column: character + 1,
          source_lines: end - line + 1,
          branching_complexity: branching,
          max_nesting: maxNesting,
          body_tokens: segments.reduce((count, segment) => count + segment.length, 0),
        },
        segments,
        rendersJsx,
      });
    }
    node.forEachChild(visit);
  }
  visit(source);
  return { tokens: [...dictionary.keys()], functions, health: measureFileHealth(source) };
}

/** Visits every full clone window within one uninterrupted token sequence. */
// eslint-disable-next-line no-unused-vars -- The callback type names the key passed to the implementation.
function forEachWindow(segment: readonly number[], visit: (key: string, start: number) => void): void {
  for (let start = 0; start + windowTokens <= segment.length; start++) {
    visit(segment.slice(start, start + windowTokens).join(","), start);
  }
}

/** Counts the union of token windows shared by different functions and updates their metrics. */
function measureDuplication(functions: readonly { metrics: FunctionMetrics; segments: number[][] }[]): number {
  const owners = new Map<string, number>();
  const shared = -1;
  functions.forEach(({ segments }, index) => {
    for (const segment of segments) {
      forEachWindow(segment, (key) => {
        const owner = owners.get(key);
        if (owner === undefined) owners.set(key, index);
        else if (owner !== index && owner !== shared) owners.set(key, shared);
      });
    }
  });
  let duplicated = 0;
  for (const { metrics, segments } of functions) {
    for (const segment of segments) {
      let coveredThrough = 0;
      forEachWindow(segment, (key, start) => {
        if (owners.get(key) !== shared) return;
        const end = start + windowTokens;
        metrics.duplicated_tokens += end - Math.max(start, coveredThrough);
        coveredThrough = end;
      });
    }
    duplicated += metrics.duplicated_tokens;
  }
  return duplicated;
}

/** Turns one function's measured facts into findings in rule order. */
function functionFindings({ metrics, rendersJsx }: FileSnapshot["functions"][number], lineLimit: number): Finding[] {
  const findings: Finding[] = [];
  const { name, line, column, max_nesting, source_lines, branching_complexity } = metrics;
  if (source_lines > lineLimit) {
    findings.push({ rule: "long-function", severity: "warning", line, column,
      message: `${name} spans ${source_lines} lines (limit ${lineLimit}).` });
  }
  if (max_nesting > structureLimits.nesting) {
    findings.push({ rule: "deep-nesting", severity: "warning", line, column,
      message: `${name} reaches nesting depth ${max_nesting} (limit ${structureLimits.nesting}).` });
  }
  if (branching_complexity > structureLimits.branches) {
    findings.push({ rule: "high-branching", severity: "warning", line, column,
      message: `${name} has ${branching_complexity} branches (limit ${structureLimits.branches}).` });
  }
  if (rendersJsx && /^[A-Z]/.test(name) && (max_nesting >= 4 || source_lines > 80)) {
    findings.push({
      rule: "complex-jsx-component", severity: "info", line, column,
      message: `${name} contains JSX and spans ${source_lines} lines with nesting depth ${max_nesting}.`,
    });
  }
  return findings;
}

/** Translates file-local token IDs to the project's shared token dictionary. */
function mapFileFunctions(snapshot: FileSnapshot, dictionary: Map<string, number>, file: string) {
  const ids = snapshot.tokens.map((token) => {
    const existing = dictionary.get(token);
    if (existing !== undefined) return existing;
    const id = dictionary.size;
    dictionary.set(token, id);
    return id;
  });
  return snapshot.functions.map((model) => ({
    metrics: { ...model.metrics, duplicated_tokens: 0 },
    segments: model.segments.map((segment) => segment.map((local) => {
      // eslint-disable-next-line security/detect-object-injection -- Token IDs are numeric and cached IDs are bounds-checked on load.
      const id = ids[local];
      // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition -- Indexed access may return undefined at runtime.
      if (id === undefined) throw new Error(`Unknown duplication token in ${file}`);
      return id;
    })),
  }));
}

/** Combines parsed files into project measurements and source-located findings. */
export function measureProject(sources: ReadonlyMap<string, SourceFile>, cache?: MetricsCache, lineLimit: number = structureLimits.lines) {
  const dictionary = new Map<string, number>();
  const files = new Map<string, { functions: FunctionMetrics[]; findings: Finding[]; health: FileHealth }>();
  const functions: ReturnType<typeof mapFileFunctions> = [];
  let totalTokens = 0;
  for (const [file, source] of sources) {
    const snapshot = cache ? cache.measure(file, source.text, () => measureFile(source)) : measureFile(source);
    const entries = mapFileFunctions(snapshot, dictionary, file);
    const fileFunctions = entries.map(({ metrics }) => metrics);
    const findings = snapshot.functions.flatMap((model) => functionFindings(model, lineLimit));
    files.set(file, { functions: fileFunctions, findings, health: snapshot.health });
    for (const entry of entries) {
      functions.push(entry);
      totalTokens += entry.metrics.body_tokens;
    }
  }
  const duplicated = cache
    ? cache.duplication(functions.map(({ metrics }) => metrics), () => measureDuplication(functions))
    : measureDuplication(functions);
  return {
    files,
    summary: {
      function_count: functions.length,
      duplication: {
        window_tokens: windowTokens,
        total_tokens: totalTokens,
        duplicated_tokens: duplicated,
      },
    },
  };
}
