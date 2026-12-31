import { spawnSync } from "node:child_process";

/** Reads historical numstat records without invoking configured diff drivers. */
function gitNumstat(root: string): string {
  const result = spawnSync("git", [
    "log", "--all", "--relative", "--format=", "--numstat", "-z", "--no-renames",
    "--no-ext-diff", "--no-textconv", "--no-notes", "--no-show-signature", "--", ".",
  ], {
    cwd: root,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(result.stderr.trim() || `git log exited with ${result.status}`);
  return result.stdout;
}

/** Parses one text-file record, skipping empty and binary entries. */
function parseNumstat(record: string) {
  if (!record.trim()) return undefined;
  const fields = /^\n*(\d+|-)\t(\d+|-)\t([\s\S]+)$/.exec(record);
  if (!fields || fields[3] === undefined) throw new Error("Unexpected Git numstat output");
  const [, added, removed, path] = fields;
  if (added === "-" || removed === "-") return undefined;
  return { path, added: Number(added), removed: Number(removed) };
}

/** Counts committed added and deleted lines by project-relative historical path. */
export function readGitChurn(root: string): Map<string, number> {
  const churn = new Map<string, number>();
  for (const record of gitNumstat(root).split("\0")) {
    const entry = parseNumstat(record);
    if (!entry) continue;
    const { path, added, removed } = entry;
    const total = (churn.get(path) ?? 0) + added + removed;
    if (!Number.isSafeInteger(total)) throw new Error(`Git churn is too large for ${path}`);
    churn.set(path, total);
  }
  return churn;
}
