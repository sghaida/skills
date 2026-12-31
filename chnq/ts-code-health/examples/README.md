# Example TypeScript health scans

From the root of a project with the Copilot skill installed, set the launcher
and select the `tsconfig.json` for the code you want to measure:

```sh
launcher=.github/skills/ts-code-health/scripts/analyze.sh
config=tsconfig.json
```

In this repository, after building the CLI as described in the
[CLI guide](../README.md#run-from-the-repository-root), use
`launcher=chnq/ts-code-health/scripts/analyze.sh` and
`config=chnq/ts-code-health/tsconfig.json` instead.

## Establish a baseline, then investigate a hotspot

```sh
sh "$launcher" "$config" --format compact --max-findings 3 --no-save-report
sh "$launcher" "$config" --format compact --explain-hotspots --no-save-report
```

To focus on one file, add `--file` with a path relative to the config
directory, such as `--file src/cli.ts` for this repository's CLI. The focused
view still reports project-wide scores.

## Check an existing project policy

```sh
sh "$launcher" "$config" --check --format json --no-save-report
```

Use this after setting thresholds in [a project policy](../README.md#scoring-and-ci).
Exit `3` means a threshold was not met; exit `2` means the scan or required
measurements could not be completed. See [interpreting reports](../references/reporting.md)
before summarizing CI results.
