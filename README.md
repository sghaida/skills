<!-- markdownlint-disable MD013 MD041 -->
[![Codacy Badge](https://app.codacy.com/project/badge/Grade/58254c68d00b4e268740898031ca76fb)](https://app.codacy.com/gh/sghaida/skills/dashboard?utm_source=gh&utm_medium=referral&utm_content=&utm_campaign=Badge_grade)
[![Codacy Badge](https://app.codacy.com/project/badge/Coverage/58254c68d00b4e268740898031ca76fb)](https://app.codacy.com/gh/sghaida/skills/dashboard?utm_source=gh&utm_medium=referral&utm_content=&utm_campaign=Badge_coverage)
<!-- markdownlint-enable MD013 MD041 -->

# Skills

This repository contains reusable agent skills that extend coding agents with
focused workflows, project guidance, and practical developer tooling. Each
skill is self-contained so it can be installed and used independently in an
agent-enabled development environment.

## `chnq` — Code Health and Quality

`chnq` provides two independent skills for measuring structural
maintainability, explaining hotspots, and checking project health policies:

| Skill | Guide | Agent instructions |
| --- | --- | --- |
| Go Code Health | [Go guide](chnq/go-code-health/README.md) | [Go skill](chnq/go-code-health/SKILL.md) |
| TypeScript and React Code Health | [TypeScript guide](chnq/ts-code-health/README.md) | [TypeScript skill](chnq/ts-code-health/SKILL.md) |

## Current Capabilities vs. Market Leaders

<!-- markdownlint-disable MD013 MD060 -->

| Feature | chnq Go | chnq TypeScript | SonarQube | CodeScene | GolangCI-Lint | Codacy |
| --- | --- | --- | --- | --- | --- | --- |
| Analysis scope | Go repositories, packages, and files | `.ts`/`.tsx` selected by `tsconfig.json`; optional workspace analysis | Multi-language | Multi-language | Go | Multi-language |
| Maintainability rating | Structural score (0–10) | Experimental structural score (0–10) | Maintainability rating | Code Health score | Linter findings, no overall score | Quality grade |
| Architecture | Import cycles, interface compliance, and duck typing | Static runtime and type-only import graphs, runtime cycles, and workspace package metrics | Rules and dependency analysis | Architecture analysis | Configured linters | Configured rules |
| Local runtime | Prebuilt binary; no Go toolchain required | Node.js 22.18+ and npm-installed runtime dependencies | Scanner and server/cloud service | Platform | Local binary | Platform and optional local tooling |
| CI gates | `--check` with `.go-code-health.json` | `--check` with `.ts-code-health.json` | Quality gates | Quality gates | Linter exit status | Quality gates |
| Cache and reuse | Exact report reuse and incremental file snapshots by default | Opt-in report and snapshot reuse; `--check` bypasses cache | Scanner/analysis dependent | Platform-managed | Local analysis cache | Platform-managed |
| Hotspots and history | File/package hotspots and opt-in Git churn | File/directory hotspots and opt-in Git churn | Issue hotspots, including security hotspots | Code health hotspots and change history | Linter findings | Issue reporting |
| Security scanning | No | No | Yes | Not its primary focus | Optional security linters | Yes |
| Coverage reporting | No | No | Imports coverage reports | Integration dependent | No | Imports coverage reports |
| Hosted API/dashboard | No | No | Yes | Yes | No | Yes |

<!-- markdownlint-enable MD013 MD060 -->

This is a high-level comparison, not a feature or performance benchmark.
Vendor features vary by version and plan. Both `chnq` analyzers run locally
and produce deterministic structural findings for the same inputs and
settings. Their scores use different formulas and are not comparable.

## How the Skill Works

1. **Select the target.** Choose the Go project root or the TypeScript config
   that selects the intended files. For workspace and file-selection options,
   see the relevant guide.
2. **Measure a baseline.** The analyzer reads sources without building or
   executing the target project. Review the measured hotspots and findings.
3. **Check the policy.** Use `--check` with the project's existing policy.
   If none exists, report the baseline and get approval before setting
   thresholds. A focused view changes the findings shown, not the policy scope.
4. **Verify changes.** Rerun the same analysis after an authorized change.
   Report new regressions separately from pre-existing failures; do not treat
   an unchecked scan as a passing gate. Health scores don't replace normal
   tests, type checking, security analysis, or code review.

Calibrate thresholds against representative projects in the same language
before using scores to block pull requests across teams.

### Saved reports

On the first complete scan, the installed launchers write a full JSON report
under `.code-health/` in the analyzed project: `go-full-scan.json` at the Go
scan root and `ts-full-scan.json` beside the TypeScript config. Subsequent
scans replace stale reports but leave identical ones untouched. Focused or
compact terminal output does not narrow the saved report. The generated
directory ignores its own files in Git; installation itself does not scan
the project or edit its `.gitignore`.

Saved reports include the local checkout's `git.commit` and `git.dirty`.
`dirty` covers staged, unstaged, and unignored untracked changes anywhere in
the worktree; keep local caches Git-ignored. An unborn branch has a `null`
commit, and reports omit `git` outside Git worktrees or when Git is unavailable.
The next invocation refreshes this metadata even on an analysis cache hit.
A new commit alone does not force reanalysis; reuse still depends on the
analysis inputs, including Git history when churn is enabled. The launchers
never fetch or pull.

## Install as an agent skill for users

For end users on macOS or Linux, download the release installer:

```sh
curl --fail --location \
  https://github.com/sghaida/skills/releases/latest/download/install.sh \
  --output install.sh
chmod +x install.sh
./install.sh
```

The installer asks whether to install for Claude, Codex, or Copilot, and
whether to install for the current project or the user environment. It
defaults to Go and downloads the matching native binary without requiring a
Go toolchain. It detects the OS and architecture reported by `uname`.

| Operating system | ARM64 (Apple Silicon on macOS) | x86-64 (Intel/AMD) |
| --- | --- | --- |
| macOS | `darwin-arm64` | `darwin-amd64` |
| Linux | `linux-arm64` | `linux-amd64` |

Pass `--skill ts` for TypeScript only or `--skill both` for both skills.
TypeScript requires Node.js 22.18+ and npm.

The installer uses the latest published release by default. To update, rerun
the same installer with the same skill, target, and scope. To install or roll
back to a specific release, pass its tag:

```sh
./install.sh --version v0.0.4 --skill go --target copilot --scope project
./install.sh --version latest --skill go --target copilot --scope project
```

`GO_CODE_HEALTH_VERSION` also works; `--version` takes precedence.

Non-interactive examples:

```sh
./install.sh --target claude --scope user
./install.sh --target codex --scope project
./install.sh --target copilot --scope user
```

The release workflow runs on `v*` tag pushes and publishes platform-specific
Go archives, a platform-independent TypeScript archive, the standalone
installer, and SHA-256 checksums.

## Contributing

Keep shared documentation here and language-specific guidance in the skill
folders. Use the [Go development commands](chnq/go-code-health/README.md#developer-dependencies)
or the [TypeScript development commands](chnq/ts-code-health/README.md#contributing)
as appropriate. Keep generated output and local caches out of commits, and
report the validation performed in the pull request.
