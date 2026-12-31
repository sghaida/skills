import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, join } from "node:path";
import type { SourceFile } from "typescript/ast";
import type { DuplicationEngine } from "./policy.ts";

/** Identifies one side of a clone by its original report-relative source location. */
interface CloneLocation {
  file: string;
  start_line: number;
  end_line: number;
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
      !validLine(value.start) || !validLine(value.end) || value.end < value.start) {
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

/** Runs the optional detector on isolated copies of the analyzer's selected TS and TSX files. */
export function detectJscpd(sources: ReadonlyMap<string, SourceFile>, engine: Exclude<DuplicationEngine, "internal">) {
  const executable = resolveExecutable(engine);
  const staging = mkdtempSync(join(tmpdir(), "ts-code-health-jscpd-"));
  try {
    const input = join(staging, "sources");
    const output = join(staging, "report");
    const config = join(staging, "config.json");
    mkdirSync(input);
    writeFileSync(config, "{}");
    const originals = new Map<string, string>();
    for (const [file, source] of sources) {
      const name = `${originals.size}${file.endsWith(".tsx") ? ".tsx" : ".ts"}`;
      originals.set(name, file);
      writeFileSync(join(input, name), source.text);
    }
    const result = spawnSync(executable, [
      "--config", config, "--format", "typescript,tsx", "--min-tokens", "35",
      "--max-lines", "2147483647", "--max-size", "1gb", "--reporters", "json",
      "--output", output, "--silent", "--absolute", "--no-gitignore", input,
    ], { cwd: staging, encoding: "utf8", timeout: 120_000 });
    if (result.error) {
      throw new Error(`Could not run ${engine} (make its executable available on PATH): ${result.error.message}`);
    }
    if (result.status !== 0) throw new Error(`jscpd failed: ${result.stderr.trim() || result.signal || result.status}`);
    const report: unknown = JSON.parse(readFileSync(join(output, "jscpd-report.json"), "utf8"));
    if (!isRecord(report) || !Array.isArray(report.duplicates)) throw new Error("Invalid jscpd JSON report");
    return {
      engine,
      clones: report.duplicates.map((clone: unknown) => {
        if (!isRecord(clone)) throw new Error("Invalid jscpd clone");
        return { first: location(clone.firstFile, originals), second: location(clone.secondFile, originals) };
      }),
    };
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
}
