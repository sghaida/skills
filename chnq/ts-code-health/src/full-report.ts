import { lstatSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { isMissingFile, readRegularFile } from "./regular-file.ts";
import { readReportGit } from "./report-git.ts";

const reportIgnore = "*\n";

/** Reads an existing report or ignore file without following symlinks. */
function readManagedFile(path: string): string | undefined {
  try {
    return readRegularFile(path);
  } catch (error) {
    if (isMissingFile(error)) return undefined;
    throw error;
  }
}

/** Publishes a complete file atomically and cleans up staging on failure. */
function writeManagedFile(path: string, data: string): void {
  const staging = mkdtempSync(join(dirname(path), ".report-"));
  try {
    const file = join(staging, basename(path));
    // eslint-disable-next-line security/detect-non-literal-fs-filename -- Exclusive write in a private staging directory.
    writeFileSync(file, data, { flag: "wx", mode: 0o600 });
    // eslint-disable-next-line security/detect-non-literal-fs-filename -- Atomically publish to a managed report path beside the selected config.
    renameSync(file, path);
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
}

/** Reserves a local report directory without editing repository ignore rules. */
function reportDirectory(root: string): string {
  const dir = join(root, ".code-health");
  // eslint-disable-next-line security/detect-non-literal-fs-filename -- The report directory is fixed relative to the selected config.
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  // eslint-disable-next-line security/detect-non-literal-fs-filename -- Reject a symlink or non-directory at the managed path.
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
