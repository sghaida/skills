import { spawnSync } from "node:child_process";

/** Describes the local checkout when a complete report is saved. */
interface ReportGit {
  commit: string | null;
  dirty: boolean;
}

/** Reads the commit header and whether porcelain status lists changes. */
function parseGitStatus(status: string): ReportGit {
  const lines = status.split("\n");
  const prefix = "# branch.oid ";
  const revision = lines.find((line) => line.startsWith(prefix))?.slice(prefix.length);
  return {
    commit: revision === "(initial)" ? null : revision ?? null,
    dirty: lines.some((line) => line.length > 0 && !line.startsWith("# ")),
  };
}

/** Reads local provenance without fetching or updating the index. */
export function readReportGit(root: string): ReportGit | undefined {
  const result = spawnSync("git", [
    "--no-optional-locks", "-c", "core.fsmonitor=false", "status", "--porcelain=v2",
    "--branch", "--no-ahead-behind", "--untracked-files=normal", "--ignore-submodules=none",
  ], { cwd: root, env: { ...process.env, LC_ALL: "C" }, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  if (result.error) {
    if ("code" in result.error && result.error.code === "ENOENT") return undefined;
    throw result.error;
  }
  if (result.stderr.startsWith("fatal: not a git repository")) return undefined;
  if (result.status !== 0) throw new Error(`Could not read Git report provenance: ${result.stderr.trim() || result.status}`);
  return parseGitStatus(result.stdout);
}
