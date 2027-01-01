# TypeScript and React Code Health

See the [example scans](examples/README.md) for copyable commands and the
[report interpretation reference](references/reporting.md) for what to include
when sharing results.

`ts-code-health` measures structural maintainability in the `.ts` and `.tsx`
files selected by one `tsconfig.json`. It requires Node.js 22.18 or newer.
It reads project files without executing target code, running a build, or
performing a semantic type check. Project references are included only when
you opt in with `--workspace`.

## Run from the repository root

```sh
npm --prefix chnq/ts-code-health ci
npm --prefix chnq/ts-code-health run build
sh chnq/scripts/analyze.sh /path/to/project/tsconfig.json --format json
```

Pass a `.ts` or `.tsx` path to the shared launcher for a focused report under
the nearest ancestor `tsconfig.json`. If a different config selects the file,
pass that config as the first argument and use `--file`. The shared launcher
recognizes `tsconfig.json` and `tsconfig.*.json`; for other config names, use
`sh chnq/ts-code-health/scripts/analyze.sh /path/to/config.json` directly.

To install the [agent skill](SKILL.md) from a tagged release that includes it,
run `sh install.sh --skill ts --target copilot --scope project` with the
[release installer](../../install.sh), or use `--skill both` to include Go.

Omit report options for the syntax summary. Use `--format text` for the
human-readable report, `--format compact` for a short health report, or
`--format json` for machine-readable details. JSON
lists files in path order, relative to the config directory. Each is `parsed`,
`syntax_error`, or `unreadable`. Syntax diagnostics have one-based lines and
columns when available. Partial scans keep results for parsed files. An
invalid  or no eligible files produces a stderr error without JSON.

## Saved full report

The skill launcher writes `.code-health/ts-full-scan.json` beside the config.
The directory ignores its own generated files in Git. The saved JSON covers
the full project even for syntax-only, compact, or focused output. Use
`--no-save-report` to opt out of saving; the direct `dist/cli.js` command
requires `--save-report` to opt in.

Only the saved JSON includes `git.commit` (local `HEAD`, or `null` before
the first commit) and `git.dirty` (staged, unstaged, or unignored untracked
changes in the worktree). It omits `git` outside Git repositories or when
Git is unavailable. The next complete invocation refreshes this metadata
even on a cache hit, without fetching or pulling. A changed commit alone
does not invalidate cached analysis; enabled churn can still affect reuse.
Incomplete scans and Git status errors preserve the last complete report.
Complete scans that fail a policy can still save the report.
The report, its generated ignore file, and the policy file must be regular
files, not symlinks.

## Focus and hotspots

```sh
node chnq/ts-code-health/dist/cli.js /path/to/project/tsconfig.json \
  --format compact --check --file src/App.tsx
```

`--file` and `--directory` (alias `--package`) filter what the report shows,
not what the analyzer scans. A directory matches only its direct files. The
project score, dependency graph, duplication, diagnostics, and policy verdict
still cover the whole selected TypeScript project. Focused scores retain
cross-file clone counts and dependencies; they are not separate policy verdicts.

Unfiltered reports rank up to five file hotspots scoring below 8. Use
`--hotspots-scope directory` for directory hotspots and `--explain-hotspots`
for the longest and most complex functions in each hotspot. Compact passing
checks show the summary and comparison count; `--verbose` adds dimensions,
passing comparisons, and findings. Failed or unavailable checks and syntax
diagnostics stay visible even when `--max-findings 0` hides the compact findings.

## Workspace package architecture

Run `--workspace` on a solution config to follow its project references
transitively and report the combined file graph and `package_architecture`:

```sh
sh chnq/scripts/analyze.sh /path/to/tsconfig.json --workspace --format json
```

Each analyzed file belongs to its nearest `package.json` directory within the
solution config's directory tree. Files with no such manifest are counted as
unassigned. Package rows list runtime and type-only targets separately;
runtime edges determine package cycles, fan-in, fan-out, and dependency depth.
Only imports that TypeScript resolves to analyzed sources produce edges.
The analyzer does not build referenced projects or guess source targets from
external packages or stale declaration outputs. A source selected by multiple
configs uses the first config that loads it, in entry/reference traversal
order. Existing file-level dependency gates retain their meaning.

## Measurements

- **Functions:** physical lines from the function start through its last
  token, branching count, and maximum control-flow nesting. Branches include
  `if`, loops, `catch`, non-default switch cases, ternaries, and `&&`, `||`,
  and `??`. Nesting includes `if`, loops, `catch`, switches, and ternaries.
  JSX markup is not a branch. Nested callbacks are measured independently.
- **Duplication:** exact 35-token windows in different function bodies.
  Comments and whitespace between tokens are ignored; identifier and literal
  spellings are retained. Windows cannot cross a skipped nested function.
  Overlapping matches count each token once.
  Add `--duplication-engine jscpd-rs` to score duplication using its
  whole-file token statistics for the selected `.ts` and `.tsx` sources. Install it with
  `make install-jscpd-rs` or put the Rust `jscpd` executable on `PATH`.
  `--duplication-engine jscpd` selects the JavaScript jscpd 4 executable
  instead. The analyzer uses isolated copies
  of the selected sources, not project-local jscpd config or ignore rules.
  `alternate_duplication` reports clone pairs with original paths and
  line ranges. The JavaScript detector is informational only. Function-level
  clone metrics remain internal; focused views retain the project-wide
  duplication dimension when scored by Rust.
- **Dependencies:** TypeScript resolves static imports, re-exports,
  `import = require(...)`, and literal `import(...)` references with the target
  config. Selected files are internal; external packages and Node built-ins,
  resolved files outside the selection, ambient modules such as declared CSS
  or SVG imports, and unresolved imports are reported separately. An ambient
  declaration does not verify the asset exists. Type-only edges are excluded
  from runtime cycles. Under
  `verbatimModuleSyntax`, a clause with only inline `type` bindings can
  still load the module, so it remains runtime-capable. This is a static graph,
  not an emitted bundle or runtime trace: implicit JSX-runtime imports,
  generic `require()` calls, and computed specifiers are not measured.
- **Dependency depth and fan-in:** file-level incoming and outgoing runtime
  edges. Depth counts files on the longest internal dependency chain,
  including the file itself. A cyclic group is counted by its size, so the
  depth in cyclic graphs is a conservative bound rather than a simple path.
- **Source health:** physical lines, exported top-level declarations with
  JSDoc coverage, and `TODO`/`FIXME` markers in comments. General findings flag
  long, deeply nested, or highly branching functions.
- **Git churn:** `--include-git-churn` reads committed added and deleted lines
  across refs and ranks the five most-changed files in the analysis scope.
  Counts are by historical path; renames are not followed. Uncommitted changes
  don't count. Git history is not read unless explicitly enabled or required
  by a configured churn gate.
- **JSX findings:** an uppercase-named function whose own body contains JSX and
  exceeds 80 lines or reaches nesting depth 4 produces an informational
  finding at its declaration. This is a component heuristic, not a Hooks rule.

## Scoring and CI

The experimental `ts-v0.1.0` score is out of 10. Compare results only under
the same scoring version, not against Go scores or unrelated projects.

| Dimension | Weight | Penalty from 10 |
|---|---:|---|
| Complexity | 40% | Per function: 0.6 per branch beyond 5 |
| Structure | 25% | Per function: 0.1 per line beyond 60 and 1.25 per nesting level beyond 3 |
| Duplication | 20% | 10 times the fraction of body tokens covered by exact clones |
| Coupling | 15% | 0.5 per maximum internal runtime fan-out beyond 3, plus 2 per strongly connected runtime cycle group |

Dimension scores are bounded to 0–10. Complexity and structure each use
60% mean plus 40% worst function score. No functions means no observed
function penalty. The overall score is the weighted sum of unrounded
dimensions; published scores and policy comparisons use one decimal place.
Partial scans have no scores. Unresolved runtime imports make coupling and
the overall score unavailable; unresolved type-only references do not.

Run a baseline assessment before setting thresholds. Put a policy in
`.ts-code-health.json` at the Git repository root to share it across TypeScript
projects. A policy next to the analyzed `tsconfig.json` takes precedence; for
projects outside Git, put the policy next to the config.

```json
{
  "version": 1,
  "minimum_score": 8,
  "minimum_dimensions": {
    "coupling": 7
  },
  "include_tests": false,
  "health_thresholds": {
    "maximum_runtime_cycles": 0,
    "maximum_dependency_depth": 10
  }
}
```

Use the thresholds appropriate to your project; the example is not a
default. At least one threshold is required. The CLI rejects unknown fields
and score thresholds outside 0–10. `--fail-under <score>` adds a project-wide
minimum without requiring a policy and cannot weaken a configured gate.
By default all test files selected by TypeScript are included. Pass
`--no-include-tests` or set `include_tests: false` in a checked policy to
exclude `*.test.ts(x)`, `*.spec.ts(x)`, and files under `__tests__` directories.

Raw limits under `health_thresholds`:

| Thresholds | What they compare |
|---|---|
| `maximum_function_lines`, `maximum_branching_complexity`, `maximum_nesting` | Project-wide maximum function measurements |
| `maximum_duplication_percent`, `minimum_documentation_percent` | Token coverage and JSDoc coverage, each 0–100 |
| `maximum_todos`, `maximum_fixmes` | Comment marker counts |
| `maximum_dependency_depth`, `maximum_incoming_dependencies`, `maximum_runtime_cycles` | Runtime depth, fan-in maximum, and count of cyclic groups |
| `maximum_git_churn` | Total committed changed lines; automatically enables Git measurement |

Dependency thresholds are unavailable when runtime imports are unresolved.
Documentation coverage is unavailable when there are no measured exports.
Raw metric limits do not change the scoring formula.

Set top-level `max_function_lines` in a checked policy (or use
`--max-function-lines` on the CLI) to change the line count where both the
long-function finding and the structure penalty begin. The default is 60.
This differs from `health_thresholds.maximum_function_lines`, which only
sets a pass/fail limit. Compare structure scores only under the same line
limit and scoring version.

Set top-level `"duplication_engine": "jscpd-rs"` in a policy to run the
Rust detector with `--check`. The policy also accepts `internal` or `jscpd`.
An explicit CLI engine conflicting with the policy is rejected. A valid
Rust result drives both the duplication dimension and
`maximum_duplication_percent`. If Rust is unavailable, fails to run, or
returns an invalid report, the analyzer warns and scores the entire
duplication measurement with the internal detector instead. The policy
applies the same thresholds to the resulting score. JSON records the
effective `configuration.duplication_engine` and, on fallback, the
`configuration.duplication_fallback` reason. Compare duplication scores only
when the effective engines match.

```sh
node chnq/ts-code-health/dist/cli.js /path/to/project/tsconfig.json --check --format json
```

Exit codes: `0` for a complete scan or passing gate, `2` for invalid input,
partial scans, or a required score that is unavailable, and `3` for a
configured threshold that was not met. An unchecked complete scan can exit 0
without an overall score; check the JSON for unavailable dimensions.

## Local cache

`--cache` opts into writing `.ts-code-health-cache.json` next to the config.
`--cache-file <path>` enables the cache at a different location (relative to
the config directory). Use `--cache-info` to inspect compatible snapshot
metadata without retrieving source ASTs, `--cache-debug` for hit details on
stderr, and `--no-cache` to bypass reads and writes.

An exact match reuses the complete report before applying presentation
options. The analyzer still checks syntax, resolves imports, checks package
ownership in workspace mode, and measures any requested Git churn. Observed
changes in any of these inputs prevent a stale hit, even if source files
didn't change. On a miss, unchanged file snapshots are reused; duplication
totals are reused only when the selected, parsed source manifest matches.
Partial reports and jscpd runs do not use full-report reuse. Keep cache
files out of version control. `--check` always bypasses the local cache.

## Contributing

From the repository root:

```sh
npm --prefix chnq/ts-code-health ci
npm --prefix chnq/ts-code-health run lint
npm --prefix chnq/ts-code-health run coverage
```

Lint runs the compiler's type and unused-symbol checks. Coverage uses Node's
test runner and reports executable lines, branches, and functions in the CLI
implementation; it is not an analyzer score. CI publishes the coverage
summary without imposing a coverage floor.
To exercise the optional engines when installed, set
`TS_CODE_HEALTH_TEST_JSCPD=1` for jscpd 4 on `PATH` or
`TS_CODE_HEALTH_TEST_JSCPD_RS=1` for the Rust detector.

## Differences from Go Code Health

The analyzers share reporting and CI workflows, not scoring formulas. The
TypeScript compiler owns parsing and module resolution. A JavaScript worker
pool would need to transfer file data or create separate compiler instances;
that adds overhead and does not parallelize the shared dependency graph.
There is no `--workers` flag. The TypeScript CLI keeps
JSX and type-only imports as TypeScript-specific signals and does not imitate
Go's interface, goroutine, channel, goto, or recursion-justification checks.
