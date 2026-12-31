import { lstatSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { readReportGit } from "./report-git.ts";

const reportIgnore = "*\n";

/** Reads an existing report or ignore file without following symlinks. */
function readManagedFile(path: string): string | undefined {
  const info = lstatSync(path, { throwIfNoEntry: false });
  if (!info) return undefined;
  if (!info.isFile()) throw new Error(`Report path is not a regular file: ${path}`);
  return readFileSync(path, "utf8");
}

/** Publishes a complete file atomically and cleans up staging on failure. */
function writeManagedFile(path: string, data: string): void {
  const staging = mkdtempSync(join(dirname(path), ".report-"));
  try {
    const file = join(staging, basename(path));
    writeFileSync(file, data, { mode: 0o600 });
    renameSync(file, path);
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
}

/** Reserves a local report directory without editing repository ignore rules. */
function reportDirectory(root: string): string {
  const dir = join(root, ".code-health");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (!lstatSync(dir).isDirectory()) throw new Error(`Report directory is not a directory: ${dir}`);
  const ignore = join(dir, ".gitignore");
  const previous = readManagedFile(ignore);
  if (previous === undefined) writeManagedFile(ignore, reportIgnore);
  else if (previous !== reportIgnore) throw new Error(`Report ignore file is not managed by code health: ${ignore}`);
  return dir;
}

/** Maintains the full project report without rewriting identical output. */
export function updateFullReport(root: string, report: object): void {
  const path = join(reportDirectory(root), "ts-full-scan.json");
  const git = readReportGit(root);
  const data = `${JSON.stringify({ ...report, git }, null, 2)}\n`;
  if (readManagedFile(path) !== data) writeManagedFile(path, data);
}
