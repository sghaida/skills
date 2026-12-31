# Repository Agent Instructions

## Repository structure

- This repository contains reusable agent skills.
- `chnq/` contains the Go and TypeScript code health packages.
- The Go module is `chnq/go-code-health/go.mod`.
- The standalone TypeScript CLI and its npm manifest are in `chnq/ts-code-health/`.
- Keep skill-specific implementation and documentation inside the relevant skill
  directory. Keep repository-wide documentation at the root.

## Development workflow

Use the top-level Makefile from the repository root:

```sh
make test
make vet
make build
```

The default Go project directory is `chnq/go-code-health`. Override it with
`PROJECT_DIR=/path/to/project` when needed.

## Go code changes

- Preserve the analyzer's deterministic, read-only behavior.
- Use the standard library unless a dependency is explicitly required.
- Follow [Effective Go](https://go.dev/doc/effective_go) and
  [Uber's Go Style Guide](https://github.com/uber-go/guide/blob/master/style.md)
  for all Go development.
- Add a short, readable comment for every function, struct, and type
  declaration, including unexported declarations.
- Keep declaration comments lowercase and concise; do not end them with a
  period or dash.
- Every Go iteration must run formatting, tests, vet, and lint:
  `make fmt`, `go mod tidy`, `go test ./...`, `go vet ./...`, and `make lint`.
- Use the latest `golangci-lint` CLI for linting, installed with
  `go install github.com/golangci/golangci-lint/v2/cmd/golangci-lint@latest`;
  verify the executable is available before linting.
- Keep lint settings in the root [.golangci.yml](.golangci.yml) file.
- Maintain at least 90% project code coverage.
- Every Go source file must have a corresponding test file.
- Keep the module path in `chnq/go-code-health/go.mod` consistent with package imports.
- Do not commit generated files from `chnq/go-code-health/.build/`.

## Documentation changes

- Update the root `README.md` for repository-level information.
- Update `chnq/go-code-health/SKILL.md` for the Go skill's agent-facing behavior.
- Update `chnq/ts-code-health/SKILL.md` for the TypeScript skill's agent-facing
  behavior and `chnq/ts-code-health/README.md` for CLI usage changes.
- Keep usage examples accurate and runnable from the repository root.

## TypeScript code changes

- Use Node.js 22.18 or newer. From the repository root, install locked
  dependencies with `npm --prefix chnq/ts-code-health ci`.
- Run `npm --prefix chnq/ts-code-health test` to compile and run the test suite.
- Run `npm --prefix chnq/ts-code-health run lint` for type and unused-symbol
  checks, and `npm --prefix chnq/ts-code-health run coverage` for the CLI
  coverage report.
- Keep analysis deterministic and do not execute target project code. Document
  declared functions, interfaces, classes, and types with concise JSDoc.
- Run the repository's TypeScript policy before and after source changes:
  `sh chnq/scripts/analyze.sh chnq/ts-code-health/tsconfig.json --check --format compact`.
  Report existing failures separately from regressions; do not lower thresholds
  without approval.
- Do not commit `chnq/ts-code-health/dist/`, dependencies, or analyzer caches.

## Git hygiene

- Do not commit secrets, local editor settings, build output, or profiling
  artifacts.
- Make focused changes and avoid unrelated formatting or refactoring.
