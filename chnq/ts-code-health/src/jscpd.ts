import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, join } from "node:path";
import type { SourceFile } from "typescript/ast";
import type { DuplicationEngine } from "./policy.ts";
import { readRegularFile } from "./regular-file.ts";

/** Identifies one side of a clone by its original report-relative source location. */
interface CloneLocation {
  file: string;
  start_line: number;
  end_line: number;
}

/** Holds staged paths and the map back to selected source files. */
interface StagedSources {
  input: string;
  output: string;
  config: string;
  originals: Map<string, string>;
}

/** Narrows JSON from the optional executable without trusting its schema. */
function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** Validates the lower and upper source-line bounds from the reporter. */
function validLine(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 1;
}

/** Maps a clone location from the staged file back to a source file. */
function location(value: unknown, originals: ReadonlyMap<string, string>): CloneLocation {
  if (!isRecord(value) || typeof value.name !== "string" ||
      !validLine(value.start) || !validLine(value.end)) {
    throw new Error("Invalid jscpd clone location");
  }
  const file = originals.get(basename(value.name));
  if (file === undefined) throw new Error(`Unknown jscpd source: ${value.name}`);
  return { file, start_line: value.start, end_line: value.end };
}

/** Finds the Rust detector without mistaking the JavaScript executable for it. */
function resolveExecutable(engine: Exclude<DuplicationEngine, "internal">): string {
  if (engine === "jscpd") return "jscpd";
  const home = homedir();
  for (const candidate of ["jscpd", join(home, ".local/bin/jscpd"), join(home, ".local/node_modules/.bin/jscpd")]) {
    const version = spawnSync(candidate, ["--version"], { encoding: "utf8", timeout: 5_000 });
    if (version.status === 0 && /^0\.\d+\.\d+\b/.test(version.stdout.trim())) return candidate;
  }
  throw new Error("jscpd-rs selected, but no Rust jscpd executable was found; run `make install-jscpd-rs` or add it to PATH");
}

/** Copies selected sources to isolated staged names and records their originals. */
function stageSources(sources: ReadonlyMap<string, SourceFile>, staging: string): StagedSources {
  const input = join(staging, "sources");
  const output = join(staging, "report");
  const config = join(staging, "config.json");
  // eslint-disable-next-line security/detect-non-literal-fs-filename -- Fixed directory name inside private detector staging.
  mkdirSync(input);
  // eslint-disable-next-line security/detect-non-literal-fs-filename -- Exclusive write of a fixed config inside private detector staging.
  writeFileSync(config, "{}", { flag: "wx" });
  const originals = new Map<string, string>();
  for (const [file, source] of sources) {
    const name = `${originals.size}${file.endsWith(".tsx") ? ".tsx" : ".ts"}`;
    originals.set(name, file);
    // eslint-disable-next-line security/detect-non-literal-fs-filename -- Staged basenames are generated numbers with fixed extensions.
    writeFileSync(join(input, name), source.text, { flag: "wx" });
  }
  return { input, output, config, originals };
}

/** Runs jscpd and reports execution and exit failures consistently. */
function runDetector(executable: string, engine: Exclude<DuplicationEngine, "internal">, staging: string, staged: StagedSources): void {
  const result = spawnSync(executable, [
    "--config", staged.config, "--format", "typescript,tsx", "--min-tokens", "35",
    "--max-lines", "2147483647", "--max-size", "1gb", "--reporters", "json",
    "--output", staged.output, "--silent", "--absolute", "--no-gitignore", staged.input,
  ], { cwd: staging, encoding: "utf8", timeout: 120_000 });
  if (result.error) {
    throw new Error(`Could not run ${engine} (make its executable available on PATH): ${result.error.message}`);
  }
  if (result.status !== 0) throw new Error(`jscpd failed: ${result.stderr.trim() || (result.signal ?? result.status)}`);
}

/** Validates the Rust detector's project-wide token counts for scoring. */
function readTokenCounts(statistics: unknown) {
  const total = isRecord(statistics) ? statistics.total : undefined;
  if (!isRecord(total) || typeof total.tokens !== "number" || typeof total.duplicatedTokens !== "number" ||
      !Number.isSafeInteger(total.tokens) || !Number.isSafeInteger(total.duplicatedTokens) ||
      total.duplicatedTokens < 0 || total.tokens < total.duplicatedTokens) {
    throw new Error("Invalid jscpd-rs total duplication statistics");
  }
  return { total_tokens: total.tokens, duplicated_tokens: total.duplicatedTokens };
}

/** Reads and validates clone evidence and any statistics used for scoring. */
function readClones(output: string, originals: ReadonlyMap<string, string>, engine: Exclude<DuplicationEngine, "internal">) {
  const report: unknown = JSON.parse(readRegularFile(join(output, "jscpd-report.json")));
  if (!isRecord(report) || !Array.isArray(report.duplicates)) throw new Error("Invalid jscpd JSON report");
  const clones = report.duplicates.map((clone: unknown) => {
    if (!isRecord(clone)) throw new Error("Invalid jscpd clone");
    const first = location(clone.firstFile, originals);
    const second = location(clone.secondFile, originals);
    if (first.end_line < first.start_line || second.end_line < second.start_line) {
      throw new Error("Invalid jscpd clone location: inverted line range");
    }
    return { first, second };
  });
  return { clones, ...(engine === "jscpd-rs" && { statistics: readTokenCounts(report.statistics) }) };
}

/** Runs the optional detector on isolated copies of the analyzer's selected TS and TSX files. */
export function detectJscpd(sources: ReadonlyMap<string, SourceFile>, engine: Exclude<DuplicationEngine, "internal">) {
  const executable = resolveExecutable(engine);
  const staging = mkdtempSync(join(tmpdir(), "ts-code-health-jscpd-"));
  try {
    const staged = stageSources(sources, staging);
    runDetector(executable, engine, staging, staged);
    return { engine, ...readClones(staged.output, staged.originals, engine) };
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
}
