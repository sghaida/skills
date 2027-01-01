import { createHash } from "node:crypto";
import { linkSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { version as compilerVersion } from "typescript";
import type { CompilerOptions } from "typescript/sync";
import type { FileSnapshot, FunctionMetrics, MetricsCache } from "./metrics.ts";
import { isMissingFile, readRegularFile } from "./regular-file.ts";
import type { ProjectReport } from "./report.ts";

const cacheVersion = 4;
const cacheName = ".ts-code-health-cache.json";
const cacheKind = "ts-code-health";
const reportRevision = 1;

/** Couples a source-content digest with independently reusable file metrics. */
interface CacheEntry {
  hash: string;
  snapshot: FileSnapshot;
}

/** Stores per-function duplicate counts in the scan order of an exact input match. */
interface CloneCache {
  key: string;
  counts: number[];
}

/** Stores a complete pre-presentation report and detects corrupted payloads. */
interface ReportEntry {
  key: string;
  digest: string;
  report: ProjectReport;
}

/** Records whether the on-disk cache is compatible and safe to replace. */
interface CacheState {
  status: "missing" | "invalid" | "incompatible" | "compatible";
  writable: boolean;
  files: Map<string, unknown>;
  clones?: unknown;
  report?: unknown;
}

/** Fingerprints the exact UTF-16 code units used by the compiler's source model. */
function hash(value: string): string {
  return createHash("sha256").update(value, "utf16le").digest("hex");
}

/** Narrows untrusted cache data to an object with named fields. */
function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Rejects incompatible report envelopes before checking their payload integrity. */
function isCachedReport(report: unknown): report is ProjectReport {
  return isObject(report) && report.schema_version === "1.3" && report.language === "typescript" &&
    report.analysis_status === "complete" && Array.isArray(report.files) && Array.isArray(report.diagnostics) &&
    [report.metrics, report.dependencies, report.configuration, report.health, report.dimensions].every(isObject);
}

/** Validates a stored count or token index before it is used in arithmetic. */
function isCount(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

/** Pairs validated clone counts with functions before mutating any metrics. */
function readCloneCounts(value: unknown, functions: readonly FunctionMetrics[]) {
  if (!Array.isArray(value) || value.length !== functions.length) return undefined;
  const counts: readonly unknown[] = value;
  const entries: { fn: FunctionMetrics; count: number }[] = [];
  for (const [index, fn] of functions.entries()) {
    const count = counts.at(index);
    if (!isCount(count) || count > fn.body_tokens) return undefined;
    entries.push({ fn, count });
  }
  return entries;
}

/** Checks source health counters and that documented exports are a subset of exports. */
function isFileHealth(health: unknown): boolean {
  if (!isObject(health)) return false;
  const { source_lines, exported_declarations, documented_exports, todos, fixmes } = health;
  return isCount(exported_declarations) && isCount(documented_exports) && documented_exports <= exported_declarations &&
    [source_lines, todos, fixmes].every(isCount);
}

/** Validates cached function coordinates and nonnegative measurement counts. */
function isFunctionMetrics(metrics: unknown): metrics is Omit<FunctionMetrics, "duplicated_tokens"> {
  if (!isObject(metrics) || typeof metrics.name !== "string") return false;
  return [metrics.line, metrics.column, metrics.source_lines].every((count) => isCount(count) && count > 0) &&
    [metrics.branching_complexity, metrics.max_nesting, metrics.body_tokens].every(isCount);
}

/** Checks that cached token spans index the dictionary and cover the recorded token count. */
function validSegments(value: unknown, tokens: number, expected: number): boolean {
  if (!Array.isArray(value)) return false;
  let total = 0;
  for (const segment of value) {
    if (!Array.isArray(segment) || !segment.every((id: unknown) => isCount(id) && id < tokens)) return false;
    total += segment.length;
  }
  return total === expected;
}

/** Checks cached function facts before reuse. */
function isFunctionSnapshot(fn: unknown, tokens: number): boolean {
  return isObject(fn) && typeof fn.rendersJsx === "boolean" &&
    isFunctionMetrics(fn.metrics) && validSegments(fn.segments, tokens, fn.metrics.body_tokens);
}

/** Checks snapshot fields and ensures every token index belongs to the file dictionary. */
function isSnapshot(value: unknown): value is FileSnapshot {
  if (!isObject(value) || !Array.isArray(value.tokens) || !Array.isArray(value.functions) || !isFileHealth(value.health)) return false;
  const tokens: unknown[] = value.tokens;
  return tokens.every((token) => typeof token === "string") && value.functions.every((fn) => isFunctionSnapshot(fn, tokens.length));
}

/** Sends recoverable cache failures to stderr without contaminating report output. */
function cacheWarning(message: string, error: unknown): void {
  console.error(`${message}: ${error instanceof Error ? error.message : String(error)}`);
}

/** Locates the default cache alongside the selected TypeScript config. */
function defaultPath(config: string): string {
  return join(dirname(config), cacheName);
}

/** Identifies the compiler, cache format, project, and resolved compiler options. */
function fingerprint(config: string, options: CompilerOptions): string {
  return hash(JSON.stringify([cacheVersion, compilerVersion, config, options]));
}

/** Reads cache metadata without following symlinks or claiming unrelated files. */
function readCache(path: string, fingerprint: string, useDefault: boolean): CacheState {
  let contents: string;
  try {
    contents = readRegularFile(path);
  } catch (error) {
    if (isMissingFile(error)) return { status: "missing", writable: true, files: new Map() };
    cacheWarning("Could not read TypeScript scan cache", error);
    return { status: "invalid", writable: false, files: new Map() };
  }
  return decodeCache(contents, fingerprint, useDefault);
}

/** Validates the stored envelope before loading a compatible cache. */
function decodeCache(contents: string, fingerprint: string, useDefault: boolean): CacheState {
  let cache: unknown;
  try {
    cache = JSON.parse(contents);
  } catch (error) {
    cacheWarning("Ignoring invalid TypeScript scan cache", error);
    return { status: "invalid", writable: useDefault, files: new Map() };
  }
  if (!isObject(cache) || cache.kind !== cacheKind || !isObject(cache.files)) {
    console.error("Ignoring invalid TypeScript scan cache");
    return { status: "invalid", writable: useDefault, files: new Map() };
  }
  if (cache.fingerprint !== fingerprint) {
    console.error("Rebuilding TypeScript scan cache because the analyzer or project configuration changed");
    return { status: "incompatible", writable: true, files: new Map() };
  }
  return {
    status: "compatible", writable: true, files: new Map(Object.entries(cache.files)),
    clones: cache.clones, report: cache.report,
  };
}

/** Describes cache compatibility without checking source contents or writing files. */
export function inspectCache(config: string, options: CompilerOptions, path: string = defaultPath(config)) {
  const state = readCache(path, fingerprint(config, options), path === defaultPath(config));
  return {
    path,
    status: state.status,
    file_snapshots: state.files.size,
    cached_duplication: state.clones !== undefined,
    cached_report: state.report !== undefined,
  };
}

/** Reuses structural measurements while leaving syntax and dependency analysis to the current scan. */
export class SnapshotCache implements MetricsCache {
  readonly #path: string;
  readonly #fingerprint: string;
  readonly #prior: CacheState;
  readonly #next = new Map<string, CacheEntry>();
  readonly #debug: boolean;
  readonly #custom: boolean;
  #reused = 0;
  #clones: CloneCache | undefined;
  #reusedClones = false;
  #report: ReportEntry | undefined;
  #reportHit = false;

  /** Loads prior snapshots for the requested project without creating the cache file. */
  constructor(config: string, options: CompilerOptions, path: string = defaultPath(config), debug = false) {
    this.#path = path;
    this.#debug = debug;
    this.#custom = path !== defaultPath(config);
    this.#fingerprint = fingerprint(config, options);
    this.#prior = readCache(path, this.#fingerprint, !this.#custom);
  }

  /** Restores compatible file metrics or records a fresh measurement for the current scan. */
  measure(file: string, text: string, compute: () => FileSnapshot): FileSnapshot {
    const key = hash(text);
    const old = this.#prior.files.get(file);
    if (isObject(old) && old.hash === key && isSnapshot(old.snapshot)) {
      this.#next.set(file, { hash: key, snapshot: old.snapshot });
      this.#reused++;
      return old.snapshot;
    }
    if (old !== undefined && (!isObject(old) || typeof old.hash !== "string" || old.hash === key)) {
      console.error(`Ignoring invalid TypeScript scan cache entry for ${file}`);
    }
    const snapshot = compute();
    this.#next.set(file, { hash: key, snapshot });
    return snapshot;
  }

  /** Restores duplicate counts on an exact match and updates the current function metrics. */
  duplication(functions: readonly FunctionMetrics[], compute: () => number): number {
    const key = hash(JSON.stringify([...this.#next].map(([file, value]) => [file, value.hash])));
    const cached = this.#prior.clones;
    if (this.#reused === this.#next.size && isObject(cached) && cached.key === key) {
      const entries = readCloneCounts(cached.counts, functions);
      if (entries) {
        let total = 0;
        const counts = entries.map(({ fn, count }) => {
          fn.duplicated_tokens = count;
          total += count;
          return count;
        });
        this.#clones = { key, counts };
        this.#reusedClones = true;
        return total;
      }
      console.error("Ignoring invalid TypeScript duplication cache entry");
    }
    const total = compute();
    this.#clones = { key, counts: functions.map((fn) => fn.duplicated_tokens) };
    return total;
  }

  /** Fingerprints current observations that affect the report, excluding presentation options. */
  reportKey(sources: ReadonlyMap<string, { text: string }>, observations: unknown): string {
    return hash(JSON.stringify([
      reportRevision, this.#fingerprint,
      [...sources].map(([path, source]) => [path, hash(source.text)]), observations,
    ]));
  }

  /** Reuses a complete report only when its input key and stored payload match. */
  restoreReport(key: string): ProjectReport | undefined {
    const entry = this.#prior.report;
    if (isObject(entry) && entry.key === key) {
      if (isCachedReport(entry.report) && entry.digest === hash(JSON.stringify(entry.report))) {
        this.#reportHit = true;
        if (this.#debug) console.error("Cache state: full report HIT");
        return entry.report;
      }
      console.error("Ignoring invalid TypeScript full-report cache entry");
    }
    return undefined;
  }

  /** Queues the completed report for the same atomic write as the file snapshots. */
  saveReport(key: string, report: ProjectReport): void {
    if (report.analysis_status === "complete") {
      this.#report = { key, digest: hash(JSON.stringify(report)), report };
    }
  }

  /** Publishes the current snapshots atomically when the cache needs an update. */
  finish(): void {
    if (this.#reportHit) return;
    const measured = this.#next.size - this.#reused;
    console.error(`TypeScript scan cache: ${this.#reused} reused, ${measured} measured`);
    if (this.#debug) {
      console.error(`Cache state: ${this.#prior.status}; project duplication: ${this.#reusedClones ? "HIT" : "RECOMPUTED"}`);
    }
    if (this.#needsWrite()) this.#publish();
  }

  /** Checks whether the scan added data and whether the destination is writable. */
  #needsWrite(): boolean {
    const unchanged = this.#reusedClones && this.#prior.files.size === this.#next.size;
    return this.#prior.writable && (this.#report !== undefined || !unchanged);
  }

  /** Stages the cache before publishing and always removes the staging directory. */
  #publish(): void {
    try {
      const staging = mkdtempSync(`${this.#path}.tmp-`);
      try {
        this.#writeStaged(staging);
      } finally {
        removeStaging(staging);
      }
    } catch (error) {
      cacheWarning("Could not write TypeScript scan cache", error);
    }
  }

  /** Publishes a new custom file without replacing an unrelated concurrent write. */
  #writeStaged(staging: string): void {
    const file = join(staging, "cache.json");
    // eslint-disable-next-line security/detect-non-literal-fs-filename -- Exclusive write to a fixed name in a private staging directory.
    writeFileSync(file, JSON.stringify({
      kind: cacheKind,
      fingerprint: this.#fingerprint,
      files: Object.fromEntries(this.#next),
      clones: this.#clones,
      report: this.#report,
    }), { flag: "wx", mode: 0o600 });
    // eslint-disable-next-line security/detect-non-literal-fs-filename -- Publish to the caller's cache path without clobbering a new file.
    if (this.#custom && this.#prior.status === "missing") linkSync(file, this.#path);
    // eslint-disable-next-line security/detect-non-literal-fs-filename -- Atomically replace the managed cache at the selected path.
    else renameSync(file, this.#path);
  }
}

/** Reports cleanup failures without masking publish failures. */
function removeStaging(staging: string): void {
  try {
    rmSync(staging, { recursive: true, force: true });
  } catch (error) {
    cacheWarning("Could not remove TypeScript scan cache staging directory", error);
  }
}
