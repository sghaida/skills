import { lstatSync } from "node:fs";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import { summarizeDependencies, type Dependency } from "./dependencies.ts";

/** Finds and memoizes the nearest package manifest without leaving the scan root. */
function findPackage(root: string, start: string, manifests: Map<string, string | undefined>): string | undefined {
  const visited: string[] = [];
  let owner: string | undefined;
  for (let dir = start; ; dir = dirname(dir)) {
    if (manifests.has(dir)) {
      owner = manifests.get(dir);
      break;
    }
    visited.push(dir);
    // eslint-disable-next-line security/detect-non-literal-fs-filename -- Check metadata for a fixed manifest name within the workspace.
    if (lstatSync(join(dir, "package.json"), { throwIfNoEntry: false })?.isFile()) {
      owner = relative(root, dir).split(sep).join("/") || ".";
      break;
    }
    if (dir === root || dir === dirname(dir)) break;
  }
  for (const dir of visited) manifests.set(dir, owner);
  return owner;
}

/** Maps eligible files to their nearest in-scope package. */
function packageOwners(root: string, files: Iterable<string>): Map<string, string> {
  const owners = new Map<string, string>();
  const manifests = new Map<string, string | undefined>();
  for (const file of files) {
    if (file === ".." || file.startsWith("../") || isAbsolute(file)) continue;
    const owner = findPackage(root, dirname(join(root, file)), manifests);
    if (owner !== undefined) owners.set(file, owner);
  }
  return owners;
}

/** Translates file edges to package edges while retaining unresolved imports. */
function packageImports(imports: readonly Dependency[], owner: string, owners: ReadonlyMap<string, string>): Dependency[] {
  const result: Dependency[] = [];
  for (const dependency of imports) {
    const target = dependency.target === undefined ? undefined : owners.get(dependency.target);
    if (target === owner) continue;
    if (target !== undefined) result.push({ ...dependency, target });
    else if (dependency.resolution === "unresolved") result.push(dependency);
  }
  return result;
}

/** Groups files and their cross-package dependency evidence. */
function groupPackages(imports: ReadonlyMap<string, readonly Dependency[]>, owners: ReadonlyMap<string, string>) {
  const grouped = new Map<string, { files: string[]; dependencies: Dependency[] }>();
  for (const [file, owner] of owners) {
    let entry = grouped.get(owner);
    if (!entry) {
      entry = { files: [], dependencies: [] };
      grouped.set(owner, entry);
    }
    entry.files.push(file);
    for (const dependency of packageImports(imports.get(file) ?? [], owner, owners)) entry.dependencies.push(dependency);
  }
  return grouped;
}

/** Computes runtime graph measurements over the nearest package manifests. */
export function summarizePackages(root: string, imports: ReadonlyMap<string, readonly Dependency[]>) {
  const owners = packageOwners(root, imports.keys());
  const grouped = groupPackages(imports, owners);
  const graph = summarizeDependencies(new Map([...grouped].map(([path, entry]) => [path, entry.dependencies])));
  return {
    ...graph.summary,
    unassigned_files: imports.size - owners.size,
    packages: [...grouped].sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0).map(([path, entry]) => ({
      path,
      file_count: entry.files.length,
      runtime_dependencies: [...new Set(entry.dependencies.flatMap(({ kind, target }) =>
        kind === "runtime" && target !== undefined ? [target] : []))].sort(),
      type_only_dependencies: [...new Set(entry.dependencies.flatMap(({ kind, target }) =>
        kind === "type_only" && target !== undefined ? [target] : []))].sort(),
      ...graph.files.get(path),
    })),
  };
}
