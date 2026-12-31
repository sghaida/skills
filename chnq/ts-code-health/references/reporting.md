# Interpreting TypeScript code health reports

- **Scores:** Report the overall score out of 10, the scoring version, and
  the complexity, structure, duplication, and coupling dimensions. Compare
  before and after only for the same project selection, scoring version,
  and scoring options. Use the [scoring guide](../README.md#scoring-and-ci)
  to explain a change rather than inferring it from a finding count.
- **Policy:** Say whether a check was run. For each failed threshold worth
  highlighting, show the measured value and configured limit. An unchecked
  scan is not a policy pass. If a required value is unavailable, report it
  as unavailable rather than treating it as zero.
- **Findings:** List the most actionable findings with their file and line,
  the measured issue, and a behavior-preserving next step. A focused view
  changes which findings you see, not what the project scores measure.
  Distinguish runtime cycle groups from type-only edges, and keep optional
  external clone counts separate from scored duplication.
- **Limitations:** For incomplete scans, report the diagnostic and do not
  reuse a previous saved report as evidence of the current run. Unresolved
  runtime imports can leave dependency metrics or scores unavailable.
  Structural scores do not establish correctness, security, or test coverage.

See the [example scans](../examples/README.md) for commands that produce
compact findings or machine-readable JSON.
