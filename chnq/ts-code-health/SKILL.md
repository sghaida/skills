---
name: ts-code-health
description: Measure structural maintainability in TypeScript and React projects selected by a tsconfig.json, explain findings, and check project health policy. Use for code health, complexity, duplication, dependency cycles, and refactoring priorities; not for security, type correctness, or test coverage.
---

# TypeScript and React Code Health

1. Locate the `tsconfig.json` that selects the requested sources. In a workspace
   with multiple projects, identify the intended config; a solution config does
   not automatically scan its referenced projects.
2. Run the analyzer from the skill directory, passing an absolute config path:

   ```sh
   sh scripts/analyze.sh /path/to/tsconfig.json --format compact --explain-hotspots
   ```

3. If `.ts-code-health.json` exists next to that config or at the nearest Git
   repository root, add `--check` to enforce it. A config-local policy takes
   precedence. If no policy exists, report the baseline and get approval for thresholds
   before creating one. Do not copy Go thresholds or lower an existing policy
   without approval.
4. Report the overall score and dimensions, policy result, and the most useful
   findings with file and line evidence. Use `--format json` for machine-readable
   evidence. `--file` and `--directory` focus presentation only; scores and
   policy still apply to the complete selected project.

## Choose the smallest useful output

- Start with `--format compact --max-findings 3`. Increase the limit only
  when it would help explain a failed threshold. `--max-findings 0` still
  shows failures and diagnostics.
- Use `--explain-hotspots` or focus a file to find the functions driving
  complexity and structure scores. Fix behavior-preserving issues first:
  name independent branches, flatten unnecessary nesting, or split
  functions around distinct responsibilities. Use tests to confirm behavior.
- For monorepos, run the solution config with `--workspace`. Inspect package
  runtime edges before recommending new boundaries; a type-only edge is
  not evidence of a runtime cycle. Report unresolved imports or unassigned
  files as limitations, not as evidence of a clean graph.
- Report the effective duplication engine. Rust statistics drive scoring when
  valid; on Rust failure the internal detector scores the full project and the
  report records the reason. JavaScript `jscpd` clone pairs are informational.
  Review clones before extracting helpers; similar tokens do not prove the
  behavior should share one abstraction.
- For repeat local investigations, `--cache` can reuse a validated full
  report. Use `--check` for policy verdicts; it does not trust local cached
  results. After a fix, report what changed and which policy failures remain.

Exit `0` means a complete unchecked scan or a passing check. Exit `2` means
invalid input, incomplete analysis, or an unavailable required measurement.
Exit `3` means a threshold was not met. Do not report a passing policy for an
unchecked scan. Scores are structural indicators, not correctness or security
claims, and are not comparable with Go scores.

The analyzer does not execute target code. Node.js 22.18 or newer is required.
See the [CLI guide](README.md) for source setup, policy keys, and cache options.
See the [example scans](examples/README.md) for runnable commands and the
[report interpretation reference](references/reporting.md) for how to present
the results.

## Local full reports

The installed launcher creates `.code-health/ts-full-scan.json` beside the
analyzed config on the first complete scan and atomically refreshes it when
the evidence changes. It leaves identical reports untouched and saves full
JSON even when the displayed output is compact or focused. A failing
threshold does not prevent saving a complete scan. An incomplete scan leaves
the previous complete report in place and reports that it was not updated.
Cache-info does not write reports. The reports directory manages its own
Git ignore rule; use `--no-save-report` to opt out.

The saved report records local `git.commit` (null before the first commit)
and `git.dirty` (staged, unstaged, or unignored untracked changes across the
worktree). It omits `git` if Git or a worktree is unavailable. Each complete
invocation refreshes provenance, even on a cache hit. A new commit alone
does not invalidate the cache; Git history remains an input when churn is
enabled. The launcher never fetches or pulls.
