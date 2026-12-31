import { isBuiltin } from "node:module";
import {
  isCallExpression,
  isExportDeclaration,
  isExternalModuleReference,
  isImportDeclaration,
  isImportEqualsDeclaration,
  isImportTypeNode,
  isLiteralTypeNode,
  isNamedExports,
  isNamedImports,
  isNoSubstitutionTemplateLiteral,
  isStringLiteral,
  SyntaxKind,
  type ExportDeclaration,
  type ImportDeclaration,
  type Node,
  type SourceFile,
  type StringLiteralLikeNode,
} from "typescript/ast";
import type { ResolvedModule } from "typescript/sync";

/** Distinguishes runtime-capable references from references used only for types. */
type ImportKind = "runtime" | "type_only";

/** Describes a source-level module reference and its resolution within the scan. */
export interface Dependency {
  specifier: string;
  line: number;
  column: number;
  kind: ImportKind;
  resolution: "internal" | "external" | "outside_scope" | "ambient" | "unresolved";
  target?: string;
}

/** Carries a literal module specifier and its type-only classification before resolution. */
interface Reference {
  specifier: StringLiteralLikeNode;
  typeOnly: boolean;
}

/** Accepts literal module names, including template literals without substitutions. */
function isStringLike(node: Node): node is StringLiteralLikeNode {
  return isStringLiteral(node) || isNoSubstitutionTemplateLiteral(node);
}

/** Recognizes a nonempty named import or export list containing only type bindings. */
// eslint-disable-next-line @typescript-eslint/no-redundant-type-constituents -- Node is an interface from the compiler AST API.
function onlyTypeBindings(bindings: Node | undefined): boolean {
  if (!bindings || !(isNamedImports(bindings) || isNamedExports(bindings))) return false;
  return bindings.elements.length > 0 && bindings.elements.every((item) => item.isTypeOnly);
}

/** Classifies static import declarations under the configured module emission mode. */
function staticImport(node: ImportDeclaration, verbatim: boolean): Reference | undefined {
  if (!isStringLike(node.moduleSpecifier)) return undefined;
  const clause = node.importClause;
  const typeOnly = clause?.phaseModifier === SyntaxKind.TypeKeyword ||
    (!verbatim && !clause?.name && onlyTypeBindings(clause?.namedBindings));
  return { specifier: node.moduleSpecifier, typeOnly };
}

/** Classifies re-exports under the configured module emission mode. */
function staticExport(node: ExportDeclaration, verbatim: boolean): Reference | undefined {
  if (!node.moduleSpecifier || !isStringLike(node.moduleSpecifier)) return undefined;
  return {
    specifier: node.moduleSpecifier,
    typeOnly: !!node.isTypeOnly || (!verbatim && onlyTypeBindings(node.exportClause)),
  };
}

/** Recognizes TypeScript import-equals and import type expressions. */
function typedReference(node: Node): Reference | undefined {
  if (isImportEqualsDeclaration(node) && isExternalModuleReference(node.moduleReference) &&
      isStringLike(node.moduleReference.expression)) {
    return { specifier: node.moduleReference.expression, typeOnly: node.isTypeOnly };
  }
  if (isImportTypeNode(node) && isLiteralTypeNode(node.argument) && isStringLike(node.argument.literal)) {
    return { specifier: node.argument.literal, typeOnly: true };
  }
  return undefined;
}

/** Recognizes supported literal references in source order. */
function reference(node: Node, verbatim: boolean): Reference | undefined {
  if (isImportDeclaration(node)) return staticImport(node, verbatim);
  if (isExportDeclaration(node)) return staticExport(node, verbatim);
  if (isCallExpression(node) && node.expression.kind === SyntaxKind.ImportKeyword) {
    const [arg] = node.arguments;
    if (arg && isStringLike(arg)) return { specifier: arg, typeOnly: false };
  }
  return typedReference(node);
}

/** Describes a resolved import without conflating ambient declarations with files. */
function dependencyResolution(
  // eslint-disable-next-line @typescript-eslint/no-redundant-type-constituents -- ResolvedModule is a compiler interface; resolution can be absent.
  target: string | undefined, resolved: ResolvedModule | undefined, specifier: StringLiteralLikeNode,
  // eslint-disable-next-line no-unused-vars -- Parameter name belongs to the callback type.
  hasAmbientModule: (node: StringLiteralLikeNode) => boolean,
): Dependency["resolution"] {
  if (target !== undefined) return "internal";
  if (resolved?.isExternalLibraryImport || isBuiltin(specifier.text)) return "external";
  if (resolved) return "outside_scope";
  return hasAmbientModule(specifier) ? "ambient" : "unresolved";
}
/** Resolves supported references in source order without treating ambient declarations as files. */
export function resolveDependencies(
  source: SourceFile,
  verbatim: boolean,
  // eslint-disable-next-line no-unused-vars, @typescript-eslint/no-redundant-type-constituents -- Typed callback may not resolve a module.
  resolveModule: (node: StringLiteralLikeNode) => ResolvedModule | undefined,
  hasAmbientModule: (node: StringLiteralLikeNode) => boolean,
  // eslint-disable-next-line no-unused-vars -- Parameter name belongs to the callback type.
  internalPath: (resolvedFile: string) => string | undefined,
): Dependency[] {
  const dependencies: Dependency[] = [];
  /** Records each supported specifier before walking the rest of the syntax tree. */
  function visit(node: Node): void {
    const entry = reference(node, verbatim);
    if (entry) {
      const { specifier, typeOnly } = entry;
      const { line, character } = source.getLineAndCharacterOfPosition(specifier.getStart(source));
      const resolved = resolveModule(specifier);
      const target = resolved ? internalPath(resolved.resolvedFileName) : undefined;
      const resolution = dependencyResolution(target, resolved, specifier, hasAmbientModule);
      dependencies.push({
        specifier: specifier.text,
        line: line + 1,
        column: character + 1,
        kind: typeOnly || source.isDeclarationFile ? "type_only" : "runtime",
        resolution,
        ...(target !== undefined && { target }),
      });
    }
    node.forEachChild(visit);
  }
  visit(source);
  return dependencies;
}

/** Holds the directed runtime graph over analyzed paths. */
type RuntimeGraph = ReadonlyMap<string, ReadonlySet<string>>;

/** Indexes all vertices, including targets with no analyzed outgoing edges. */
function reverseGraph(graph: RuntimeGraph) {
  const reverse = new Map<string, Set<string>>();
  for (const [source, targets] of graph) {
    if (!reverse.has(source)) reverse.set(source, new Set());
    for (const target of targets) {
      const parents = reverse.get(target);
      if (parents) parents.add(source);
      else reverse.set(target, new Set([source]));
    }
  }

  return reverse;
}

/** Walks outgoing edges iteratively and records DFS completion order. */
function finishingOrder(graph: RuntimeGraph, paths: Iterable<string>): string[] {
  const visited = new Set<string>();
  const finished: string[] = [];
  for (const path of paths) {
    const stack = [{ path, expanded: false }];
    while (stack.length > 0) {
      const next = stack.pop();
      if (!next) break;
      if (next.expanded) {
        finished.push(next.path);
        continue;
      }
      if (visited.has(next.path)) continue;
      visited.add(next.path);
      stack.push({ path: next.path, expanded: true });
      for (const target of graph.get(next.path) ?? []) stack.push({ path: target, expanded: false });
    }
  }
  return finished.reverse();
}

/** Walks incoming edges in reverse finishing order to form strong components. */
function strongComponents(reverse: RuntimeGraph, roots: readonly string[]) {
  const visited = new Set<string>();
  const groups: string[][] = [];
  const component = new Map<string, number>();
  for (const path of roots) {
    if (visited.has(path)) continue;
    visited.add(path);
    const members = [path];
    for (const member of members) {
      for (const parent of reverse.get(member) ?? []) {
        if (!visited.has(parent)) {
          visited.add(parent);
          members.push(parent);
        }
      }
    }
    for (const member of members) component.set(member, groups.length);
    groups.push(members);
  }
  return { groups, component };
}

/** Finds the longest downstream component chain, excluding edges within the component. */
function downstreamDepth(
  members: readonly string[], id: number, graph: RuntimeGraph,
  component: ReadonlyMap<string, number>, depths: ReadonlyMap<number, number>,
): number {
  let tail = 0;
  for (const member of members) {
    for (const target of graph.get(member) ?? []) {
      const next = component.get(target);
      if (next === id) continue;
      const depth = next === undefined ? undefined : depths.get(next);
      if (depth === undefined) throw new Error(`Missing runtime dependency depth for ${target}`);
      tail = Math.max(tail, depth);
    }
  }
  return tail;
}

/** Measures weighted depth and cycle participation over the collapsed graph. */
function componentDepths(graph: RuntimeGraph, { groups, component }: ReturnType<typeof strongComponents>) {
  // The components are in topological order; back-to-front gives downstream depths first.
  const depths = new Map<number, number>();
  const cycles: string[][] = [];
  const pathDepths = new Map<string, number>();
  let maxDepth = 0;
  for (const [id, members] of [...groups.entries()].reverse()) {
    const depth = members.length + downstreamDepth(members, id, graph, component, depths);
    depths.set(id, depth);
    maxDepth = Math.max(maxDepth, depth);
    for (const member of members) pathDepths.set(member, depth);
    if (members.length > 1 || members.some((member) => graph.get(member)?.has(member))) cycles.push(members.sort());
  }
  cycles.sort(([left = ""], [right = ""]) => left < right ? -1 : left > right ? 1 : 0);
  return { cycles, pathDepths, maxDepth };
}

/** Collapses strongly connected components to measure cycles, fan-in, and weighted depth. */
function analyzeRuntimeGraph(graph: RuntimeGraph) {
  const reverse = reverseGraph(graph);
  const components = strongComponents(reverse, finishingOrder(graph, reverse.keys()));
  const { cycles, pathDepths, maxDepth } = componentDepths(graph, components);
  const files = new Map<string, { runtime_fan_in: number; runtime_fan_out: number; runtime_dependency_depth: number }>();
  let maxFanIn = 0;
  for (const [path, depth] of pathDepths) {
    const fanIn = reverse.get(path)?.size ?? 0;
    maxFanIn = Math.max(maxFanIn, fanIn);
    files.set(path, {
      runtime_fan_in: fanIn, runtime_fan_out: graph.get(path)?.size ?? 0, runtime_dependency_depth: depth,
    });
  }
  return { cycles, files, maxDepth, maxFanIn };
}

/** Aggregates distinct internal edges, excluding type-only edges from the runtime graph. */
export function summarizeDependencies(files: ReadonlyMap<string, readonly Dependency[]>) {
  const graph = new Map<string, Set<string>>();
  let runtimeEdges = 0;
  let typeEdges = 0;
  let maxFanOut = 0;
  let unresolvedRuntime = 0;
  for (const [file, dependencies] of files) {
    const runtime = new Set<string>();
    const types = new Set<string>();
    graph.set(file, runtime);
    for (const dependency of dependencies) {
      if (dependency.kind === "runtime" && dependency.resolution === "unresolved") unresolvedRuntime++;
      if (dependency.target === undefined) continue;
      (dependency.kind === "runtime" ? runtime : types).add(dependency.target);
    }
    runtimeEdges += runtime.size;
    typeEdges += types.size;
    maxFanOut = Math.max(maxFanOut, runtime.size);
  }
  const { cycles, files: measurements, maxDepth, maxFanIn } = analyzeRuntimeGraph(graph);
  return {
    files: measurements,
    summary: {
      internal_runtime_edges: runtimeEdges,
      internal_type_only_edges: typeEdges,
      max_runtime_fan_out: maxFanOut,
      max_runtime_fan_in: maxFanIn,
      max_runtime_dependency_depth: maxDepth,
      unresolved_runtime_imports: unresolvedRuntime,
      runtime_cycles: cycles,
    },
  };
}
