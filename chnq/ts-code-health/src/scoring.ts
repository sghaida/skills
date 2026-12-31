import type { summarizeDependencies } from "./dependencies.ts";
import { structureLimits, type FunctionMetrics, type measureProject } from "./metrics.ts";

/** Identifies the scoring formula independently of the report schema version. */
export const scoringVersion = "ts-v0.1.0";
/** Lists the score components in report and policy order. */
export const dimensions = ["complexity", "structure", "duplication", "coupling"] as const;
/** Names a weighted scoring component accepted by the project policy. */
export type Dimension = (typeof dimensions)[number];

/** Holds the versioned scores, with null for any unavailable measurement. */
export interface Scores {
  scoring_version: typeof scoringVersion;
  code_health_score: number | null;
  classification: "excellent" | "healthy" | "moderate" | "unhealthy" | "critical" | "unavailable";
  dimensions: Record<Dimension, number | null>;
}

/** Rounds the value used in reports and score-gate comparisons to one decimal place. */
function round(value: number): number {
  return Math.round(value * 10) / 10;
}

/** Assigns the published classification to a rounded score. */
function classify(score: number | null): Scores["classification"] {
  if (score === null) return "unavailable";
  if (score >= 9) return "excellent";
  if (score >= 8) return "healthy";
  if (score >= 6) return "moderate";
  if (score >= 4) return "unhealthy";
  return "critical";
}

/** Applies a penalty to a perfect score without going below zero. */
function subtractPenalty(penalty: number): number {
  return Math.max(0, 10 - penalty);
}

/** Combines the function average and worst result without penalizing an empty scope. */
function aggregate(scores: readonly number[]): number {
  if (scores.length === 0) return 10;
  let total = 0;
  let worst = 10;
  for (const score of scores) {
    total += score;
    worst = Math.min(worst, score);
  }
  return 0.6 * total / scores.length + 0.4 * worst;
}

/** Aggregates the function-level complexity and structure scores. */
function scoreFunctions(
  files: Iterable<{ functions: readonly FunctionMetrics[] }>,
  lineLimit: number,
) {
  const complexityScores: number[] = [];
  const structureScores: number[] = [];
  for (const { functions } of files) {
    for (const fn of functions) {
      complexityScores.push(subtractPenalty(0.6 * Math.max(0, fn.branching_complexity - structureLimits.branches)));
      structureScores.push(subtractPenalty(
        0.1 * Math.max(0, fn.source_lines - lineLimit) +
        1.25 * Math.max(0, fn.max_nesting - structureLimits.nesting),
      ));
    }
  }
  return { complexity: aggregate(complexityScores), structure: aggregate(structureScores) };
}

/** Scores a scan or view from raw measurements without inventing missing dependency data. */
export function scoreProject(
  complete: boolean,
  files: Iterable<{ functions: readonly FunctionMetrics[] }>,
  duplication: ReturnType<typeof measureProject>["summary"]["duplication"],
  dependencies: Pick<ReturnType<typeof summarizeDependencies>["summary"],
    "unresolved_runtime_imports" | "max_runtime_fan_out" | "runtime_cycles">,
  lineLimit: number = structureLimits.lines,
): Scores {
  if (!complete) {
    return {
      scoring_version: scoringVersion,
      code_health_score: null,
      classification: "unavailable",
      dimensions: { complexity: null, structure: null, duplication: null, coupling: null },
    };
  }
  const { complexity, structure } = scoreFunctions(files, lineLimit);
  const cloneScore = duplication.total_tokens === 0 ? 10 :
    subtractPenalty(10 * duplication.duplicated_tokens / duplication.total_tokens);
  const coupling = dependencies.unresolved_runtime_imports > 0 ? null : subtractPenalty(
    0.5 * Math.max(0, dependencies.max_runtime_fan_out - 3) + 2 * dependencies.runtime_cycles.length,
  );
  const score = coupling === null ? null : round(0.4 * complexity + 0.25 * structure + 0.2 * cloneScore + 0.15 * coupling);
  return {
    scoring_version: scoringVersion,
    code_health_score: score,
    classification: classify(score),
    dimensions: {
      complexity: round(complexity),
      structure: round(structure),
      duplication: round(cloneScore),
      coupling: coupling === null ? null : round(coupling),
    },
  };
}
