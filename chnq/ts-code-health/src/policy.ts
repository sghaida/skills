import { lstatSync } from "node:fs";
import { dirname, join } from "node:path";
import { readRegularFile } from "./regular-file.ts";
import type { ProjectReport } from "./report.ts";
import { dimensions } from "./scoring.ts";

/** Names the scored detector and the supported supplemental clone detectors. */
export type DuplicationEngine = "internal" | "jscpd" | "jscpd-rs";

/** Validates the engine name shared by the CLI and project policy. */
export function isDuplicationEngine(value: unknown): value is DuplicationEngine {
  return value === "internal" || value === "jscpd" || value === "jscpd-rs";
}

/** Falls back to the nearest Git root's policy when no config-local policy exists. */
export function resolvePolicyPath(local: string): string {
  // eslint-disable-next-line security/detect-non-literal-fs-filename -- Locate the policy beside the selected config without following the final symlink.
  if (lstatSync(local, { throwIfNoEntry: false })) return local;
  for (let dir = dirname(local); ; dir = dirname(dir)) {
    // eslint-disable-next-line security/detect-non-literal-fs-filename -- Inspect only the fixed Git marker while walking ancestors.
    if (lstatSync(join(dir, ".git"), { throwIfNoEntry: false })) {
      const rootPolicy = join(dir, ".ts-code-health.json");
      // eslint-disable-next-line security/detect-non-literal-fs-filename -- Probe the fixed policy name at the nearest Git root.
      return lstatSync(rootPolicy, { throwIfNoEntry: false }) ? rootPolicy : local;
    }
    if (dir === dirname(dir)) return local;
  }
}

/** Binds a policy limit to its measured value and comparison direction. */
interface Threshold {
  name: string;
  operator: ">=" | "<=";
  threshold: number;
  // eslint-disable-next-line no-unused-vars -- Parameter name is part of a callback type, not a runtime binding.
  measure: (report: ProjectReport) => number | null;
}

/** Represents validated checks and the scan options they require. */
interface ProjectPolicy {
  thresholds: Threshold[];
  includeTests?: boolean;
  lineLimit?: number;
  engine?: DuplicationEngine;
  requiresGitChurn: boolean;
}

/** Records one comparison and distinguishes failed limits from missing measurements. */
interface PolicyCheck {
  name: string;
  operator: ">=" | "<=";
  threshold: number;
  measured: number | null;
  status: "PASS" | "FAIL" | "UNAVAILABLE";
}

/** Reports the aggregate verdict and all configured comparisons. */
export interface PolicyResult {
  status: "PASS" | "FAIL" | "ERROR";
  checks: PolicyCheck[];
}

/** Narrows parsed policy values to objects with named fields. */
function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Validates score limits against the analyzer's published score range. */
function scoreThreshold(name: string, value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > 10) {
    throw new Error(`${name} must be a number from 0 to 10`);
  }
  return value;
}

/** Prevents dependency gates from passing on a graph with unresolved runtime edges. */
function graphAvailable(report: ProjectReport): boolean {
  return report.dependencies.unresolved_runtime_imports === 0;
}

/** Maps raw policy limits to their measurements, keeping unavailable graph values null. */
const healthFields = {
  minimum_documentation_percent: (report: ProjectReport) => report.health.documentation_percent,
  maximum_todos: (report: ProjectReport) => report.health.todos,
  maximum_fixmes: (report: ProjectReport) => report.health.fixmes,
  maximum_function_lines: (report: ProjectReport) => report.health.max_function_lines,
  maximum_branching_complexity: (report: ProjectReport) => report.health.max_branching_complexity,
  maximum_nesting: (report: ProjectReport) => report.health.max_nesting,
  maximum_duplication_percent: (report: ProjectReport) => report.health.duplication_percent,
  maximum_dependency_depth: (report: ProjectReport) =>
    graphAvailable(report) ? report.dependencies.max_runtime_dependency_depth : null,
  maximum_incoming_dependencies: (report: ProjectReport) =>
    graphAvailable(report) ? report.dependencies.max_runtime_fan_in : null,
  maximum_runtime_cycles: (report: ProjectReport) =>
    graphAvailable(report) ? report.dependencies.runtime_cycles.length : null,
  maximum_git_churn: (report: ProjectReport) => report.health.git_churn,
};

/** Checks a raw threshold name against the supported measurements. */
function isHealthField(name: string): name is keyof typeof healthFields {
  return Object.hasOwn(healthFields, name);
}

/** Rejects unsupported policy keys and scan options before reading gates. */
function validateOptions(value: Record<string, unknown>): void {
  for (const key of Object.keys(value)) {
    if (!["version", "minimum_score", "minimum_dimensions", "health_thresholds", "include_tests", "max_function_lines", "duplication_engine"].includes(key)) {
      throw new Error(`Unknown policy field: ${key}`);
    }
  }
  if (Object.hasOwn(value, "version") && value.version !== 1) throw new Error("Policy version must be 1");
  if (Object.hasOwn(value, "include_tests") && typeof value.include_tests !== "boolean") {
    throw new Error("include_tests must be a boolean");
  }
}

/** Reads the optional supplemental engine without accepting unknown names. */
function readEngine(value: Record<string, unknown>): DuplicationEngine | undefined {
  if (!Object.hasOwn(value, "duplication_engine")) return undefined;
  if (!isDuplicationEngine(value.duplication_engine)) {
    throw new Error("duplication_engine must be internal, jscpd, or jscpd-rs");
  }
  return value.duplication_engine;
}

/** Reads the optional scoring cutoff independently of the raw line gate. */
function readLineLimit(value: Record<string, unknown>): number | undefined {
  const lineLimit = value.max_function_lines;
  if (!Object.hasOwn(value, "max_function_lines")) return undefined;
  if (typeof lineLimit !== "number" || !Number.isSafeInteger(lineLimit) || lineLimit < 1) {
    throw new Error("max_function_lines must be a positive integer");
  }
  return lineLimit;
}

/** Reads dimension gates in scoring order and rejects unknown dimension names. */
function dimensionThresholds(value: Record<string, unknown>): Threshold[] {
  if (!Object.hasOwn(value, "minimum_dimensions")) return [];
  const minimums = value.minimum_dimensions;
  if (!isObject(minimums)) throw new Error("minimum_dimensions must be an object");
  for (const key of Object.keys(minimums)) {
    if (!dimensions.some((dimension) => dimension === key)) {
      throw new Error(`Unknown scoring dimension: ${key}`);
    }
  }
  return dimensions.filter((dimension) => Object.hasOwn(minimums, dimension)).map((dimension) => ({
    name: `minimum_dimensions.${dimension}`,
    operator: ">=",
    // eslint-disable-next-line security/detect-object-injection -- Reads an own property for a known scoring dimension.
    threshold: scoreThreshold(`minimum_dimensions.${dimension}`, minimums[dimension]),
    // eslint-disable-next-line security/detect-object-injection -- The captured dimension comes from the fixed dimension list.
    measure: (report) => report.dimensions[dimension],
  }));
}

/** Validates a percentage health threshold. */
function percentageLimit(name: string, value: unknown): number {
  if (typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 100) return value;
  throw new Error(`${name} must be a number from 0 to 100`);
}

/** Validates an integer health threshold. */
function integerLimit(name: string, value: unknown): number {
  if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) return value;
  throw new Error(`${name} must be a nonnegative integer`);
}

/** Validates the range and units for a single health threshold. */
function healthLimit(name: string, value: unknown): number {
  return name.endsWith("_percent") ? percentageLimit(name, value) : integerLimit(name, value);
}

/** Builds validated raw metric thresholds in deterministic order. */
function healthThresholds(value: Record<string, unknown>): Threshold[] {
  if (!Object.hasOwn(value, "health_thresholds")) return [];
  const limits = value.health_thresholds;
  if (!isObject(limits)) throw new Error("health_thresholds must be an object");
  return Object.keys(limits).sort().map((name) => {
    if (!isHealthField(name)) throw new Error(`Unknown health threshold: ${name}`);
    // eslint-disable-next-line security/detect-object-injection -- Keys are own policy fields verified against the measurement allowlist.
    return { name, operator: name.startsWith("minimum_") ? ">=" : "<=", threshold: healthLimit(name, limits[name]), measure: healthFields[name] };
  });
}

/** Reads and validates a policy without inventing thresholds or ignoring unknown fields. */
export function readPolicy(path: string): ProjectPolicy {
  const value: unknown = JSON.parse(readRegularFile(path));
  if (!isObject(value)) throw new Error("Policy must be a JSON object");
  validateOptions(value);
  const lineLimit = readLineLimit(value);
  const engine = readEngine(value);
  const thresholds: Threshold[] = [];
  if (Object.hasOwn(value, "minimum_score")) {
    thresholds.push({
      name: "minimum_score", operator: ">=", threshold: scoreThreshold("minimum_score", value.minimum_score),
      measure: (report) => report.code_health_score,
    });
  }
  thresholds.push(...dimensionThresholds(value), ...healthThresholds(value));
  if (thresholds.length === 0) throw new Error("Policy must define at least one threshold");
  return {
    thresholds, requiresGitChurn: thresholds.some(({ name }) => name === "maximum_git_churn"),
    ...(lineLimit !== undefined && { lineLimit }),
    ...(engine !== undefined && { engine }),
    ...(typeof value.include_tests === "boolean" && { includeTests: value.include_tests }),
  };
}

/** Evaluates each configured limit and makes unavailable measurements an error verdict. */
export function evaluatePolicy(report: ProjectReport, policy: ProjectPolicy): PolicyResult {
  const checks = policy.thresholds.map(({ name, operator, threshold, measure }): PolicyCheck => {
    const measured = report.analysis_status === "complete" ? measure(report) : null;
    const pass = measured !== null && (operator === ">=" ? measured >= threshold : measured <= threshold);
    return {
      name, operator,
      threshold,
      measured,
      status: measured === null ? "UNAVAILABLE" : pass ? "PASS" : "FAIL",
    };
  });
  const status = checks.some((check) => check.status === "UNAVAILABLE") ? "ERROR" :
    checks.some((check) => check.status === "FAIL") ? "FAIL" : "PASS";
  return { status, checks };
}
