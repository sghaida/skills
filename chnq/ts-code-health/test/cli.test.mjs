import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const cli = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
const launcher = fileURLToPath(new URL("../../scripts/analyze.sh", import.meta.url));

function run(cwd, ...args) {
  const result = spawnSync(process.execPath, [cli, ...args], {
    cwd,
    encoding: "utf8",
    timeout: 10_000,
  });
  if (result.error) throw result.error;
  return result;
}

function fixture(t, files) {
  const dir = mkdtempSync(join(tmpdir(), "ts-code-health-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const [name, content] of Object.entries(files)) {
    const path = join(dir, name);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, content);
  }
  return dir;
}

function measurementFiles(report) {
  return report.files.map(({ code_health_score, classification, dimensions, scoring_version, file_count, function_count, dependency_metrics, health, ...file }) => file);
}

const stableProject = {
  schema_version: "1.3",
  language: "typescript",
  max_score: 10,
  analysis_status: "complete",
  files: [
    {
      path: "a.tsx",
      status: "parsed",
      functions: [{
        name: "View",
        line: 1,
        column: 21,
        source_lines: 1,
        branching_complexity: 0,
        max_nesting: 0,
        body_tokens: 7,
        duplicated_tokens: 0,
      }],
      imports: [],
      findings: [],
    },
    { path: "z.ts", status: "parsed", functions: [], imports: [], findings: [] },
  ],
  diagnostics: [],
  metrics: {
    function_count: 1,
    duplication: { window_tokens: 35, total_tokens: 7, duplicated_tokens: 0 },
  },
  dependencies: {
    internal_runtime_edges: 0,
    internal_type_only_edges: 0,
    max_runtime_fan_out: 0,
    max_runtime_fan_in: 0,
    max_runtime_dependency_depth: 1,
    unresolved_runtime_imports: 0,
    runtime_cycles: [],
  },
  scoring_version: "ts-v0.1.0",
  code_health_score: 10,
  classification: "excellent",
  dimensions: { complexity: 10, structure: 10, duplication: 10, coupling: 10 },
  configuration: { include_tests: true, excluded_test_files: 0, duplication_engine: "internal" },
  health: {
    source_lines: 2, exported_declarations: 2, documented_exports: 0, todos: 0, fixmes: 0,
    documentation_percent: 0, max_function_lines: 1, max_branching_complexity: 0,
    max_nesting: 0, duplication_percent: 0, git_churn: null,
  },
};

function stableReport(t) {
  const dir = fixture(t, {
    "tsconfig.json": '{"include":["*.ts","*.tsx"],"exclude":["excluded.tsx"]}',
    "z.ts": "export const total = 1;",
    "a.tsx": "export const View = () => <main>Hello</main>;",
    "excluded.tsx": "const broken = <main>;",
  });
  const result = run(dir, "tsconfig.json", "--format", "json");
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, "");
  return { dir, stdout: result.stdout, report: JSON.parse(result.stdout) };
}

test("parses the TypeScript and TSX files selected by the config", (t) => {
  const dir = fixture(t, {
    "tsconfig.json": '{"files":["helper.ts","view.tsx"]}',
    "helper.ts": 'throw new Error("target code must not run");',
    "view.tsx": "export const View = () => <main>Hello</main>;",
    "not-selected.tsx": "const broken = <main>;",
  });
  const result = run(dir, "tsconfig.json");
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, "Parsed 2 TypeScript source files.\n");
  const explicit = run(dir, "tsconfig.json", "--format", "text");
  assert.equal(explicit.status, 0, explicit.stderr);
  assert.match(explicit.stdout, /^TypeScript health: 10 /);
});

test("reports a file and line for malformed TSX", (t) => {
  const dir = fixture(t, {
    "tsconfig.json": '{"files":["view.tsx"]}',
    "view.tsx": "// component\nexport const View = () => <main></span>;",
  });

  const result = run(dir, "tsconfig.json");
  assert.equal(result.status, 2);
  assert.match(result.stderr, /view\.tsx\(2,\d+\).*error TS/);
  assert.equal(result.stdout, "");
});

test("the shared launcher selects the nearest TypeScript config and focuses the report", (t) => {
  const dir = fixture(t, {
    "tsconfig.json": '{"files":["outer.ts"]}',
    "outer.ts": "const outside = 1;",
    "nested app/tsconfig.json": '{"files":["src/view.tsx","src/helper.ts"]}',
    "nested app/src/view.tsx": "export const View = () => <main>Hello</main>;",
    "nested app/src/helper.ts": "export const helper = () => 1;",
  });
  const byConfig = spawnSync("sh", [launcher, "nested app/tsconfig.json", "--format", "json"], {
    cwd: dir, encoding: "utf8", timeout: 10_000,
  });
  assert.ifError(byConfig.error);
  assert.equal(byConfig.status, 0, byConfig.stderr);
  const byFile = spawnSync("sh", [launcher, "nested app/src/view.tsx", "--format", "json"], {
    cwd: dir, encoding: "utf8", timeout: 10_000,
  });
  assert.ifError(byFile.error);
  assert.equal(byFile.status, 0, byFile.stderr);
  const complete = JSON.parse(byConfig.stdout);
  const focused = JSON.parse(byFile.stdout);
  assert.deepEqual(complete.files.map(({ path }) => path), ["src/helper.ts", "src/view.tsx"]);
  assert.deepEqual(focused.files.map(({ path }) => path), ["src/view.tsx"]);
  assert.equal(focused.code_health_score, complete.code_health_score);
});

test("rejects a missing config and does not print a success summary", (t) => {
  const dir = fixture(t, {});
  const result = run(dir, "missing.json");
  assert.equal(result.status, 2);
  assert.match(result.stderr, /missing\.json/);
  assert.equal(result.stdout, "");
});

test("rejects a config that explicitly lists a missing source file", (t) => {
  const dir = fixture(t, {
    "tsconfig.json": '{"files":["missing.ts"]}',
  });
  const result = run(dir, "tsconfig.json");
  assert.equal(result.status, 2);
  assert.match(result.stderr, /missing\.ts/);
  assert.equal(result.stdout, "");
});

test("emits stable JSON for the selected files only, in path order", (t) => {
  const { report } = stableReport(t);
  const { directories, hotspots, ...project } = report;
  assert.deepEqual({ ...project, files: measurementFiles(report) }, stableProject);
  assert.deepEqual(directories.map(({ path, file_count }) => [path, file_count]), [[".", 2]]);
  assert.deepEqual(hotspots, []);
});

test("renders stable JSON independently of the current working directory", (t) => {
  const { dir, stdout } = stableReport(t);
  const second = run(tmpdir(), join(dir, "tsconfig.json"), "--format", "json");
  assert.equal(second.status, 0, second.stderr);
  assert.equal(second.stdout, stdout);
});

test("emits a partial JSON report with parsed, malformed, and missing files", (t) => {
  const dir = fixture(t, {
    "tsconfig.json": '{"files":["valid.ts","missing.ts","broken.tsx"]}',
    "valid.ts": "export function total() { return 1; }",
    "broken.tsx": "// component\nconst View = <main></span>;",
  });
  const result = run(dir, "tsconfig.json", "--format", "json");
  assert.equal(result.status, 2, result.stderr);
  assert.equal(result.stderr, "");
  const report = JSON.parse(result.stdout);
  assert.equal(report.analysis_status, "partial");
  assert.equal(report.code_health_score, null);
  assert.deepEqual(measurementFiles(report), [
    { path: "broken.tsx", status: "syntax_error" },
    { path: "missing.ts", status: "unreadable" },
    {
      path: "valid.ts",
      status: "parsed",
      functions: [{
        name: "total",
        line: 1,
        column: 1,
        source_lines: 1,
        branching_complexity: 0,
        max_nesting: 0,
        body_tokens: 5,
        duplicated_tokens: 0,
      }],
      imports: [],
      findings: [],
    },
  ]);
  assert.equal(report.metrics.function_count, 1);
  const [syntax, missing] = report.diagnostics;
  assert.equal(report.diagnostics.length, 2);
  assert.equal(syntax.file, "broken.tsx");
  assert.equal(syntax.line, 2);
  assert.equal(syntax.column, 22);
  assert.match(syntax.code, /^TS\d+$/);
  assert.match(syntax.message, /closing tag/);
  assert.deepEqual(missing, {
    file: "missing.ts",
    code: "unreadable_file",
    message: "Could not read source file",
  });
});

test("does not emit JSON for an invalid config", (t) => {
  const dir = fixture(t, { "tsconfig.json": '{"files": }' });
  const result = run(dir, "tsconfig.json", "--format", "json");
  assert.equal(result.status, 2);
  assert.equal(result.stdout, "");
  assert.match(result.stderr, /tsconfig\.json/);
});

test("measures JSX branches and nested callbacks independently", (t) => {
  const dir = fixture(t, {
    "tsconfig.json": '{"files":["view.tsx"]}',
    "view.tsx": [
      "// comment above the component",
      "const View = ({ ready, items }) => {",
      "  if (ready) {",
      "    return <main>{items.length ? items.map((item) => item.active && <b>{item.name}</b>) : null}</main>;",
      "  }",
      "  return <section><i>No</i></section>;",
      "};",
    ].join("\n"),
  });
  const result = run(dir, "tsconfig.json", "--format", "json");
  assert.equal(result.status, 0, result.stderr);
  const report = JSON.parse(result.stdout);
  const counts = report.files[0].functions.map((fn) =>
    [fn.name, fn.line, fn.source_lines, fn.branching_complexity, fn.max_nesting]
  );
  assert.deepEqual(counts, [
    ["View", 2, 6, 2, 2],
    ["(anonymous)", 4, 1, 1, 0],
  ]);
});

test("requires at least 35 consecutive matching tokens", (t) => {
  const exact = Array.from({ length: 16 }, (_, i) => `exact${i}`).join(" + ");
  const short = "+" + Array.from({ length: 15 }, (_, i) => `short${i}`).join(" + ");
  const dir = fixture(t, {
    "tsconfig.json": '{"files":["threshold.ts"]}',
    "threshold.ts": [
      `function shortA() { return ${short}; }`,
      `function shortB() { return ${short}; }`,
      `function exactA() { return ${exact}; }`,
      `function exactB() { return ${exact}; }`,
    ].join("\n"),
  });
  const result = run(dir, "tsconfig.json", "--format", "json");
  assert.equal(result.status, 0, result.stderr);
  const report = JSON.parse(result.stdout);
  assert.deepEqual(report.files[0].functions.map((fn) => [fn.body_tokens, fn.duplicated_tokens]), [
    [34, 0],
    [34, 0],
    [35, 35],
    [35, 35],
  ]);
});

test("counts exact windows between functions and unions overlapping matches", (t) => {
  const expression = Array.from({ length: 20 }, (_, i) => `term${i}`).join(" + ");
  const solo = expression.replaceAll("term", "solo");
  const dir = fixture(t, {
    "tsconfig.json": '{"files":["a.ts","b.ts"]}',
    "a.ts": `function first() { return ${expression}; }`,
    "b.ts": [
      `function second() { return ${expression.replace(" + ", " /* ignored */ + ")}; }`,
      `function near() { return ${expression.replace("term9", "changed")}; }`,
      `function selfOnly() { consume(${solo}); consume(${solo}); }`,
    ].join("\n"),
  });
  const result = run(dir, "tsconfig.json", "--format", "json");
  assert.equal(result.status, 0, result.stderr);
  const report = JSON.parse(result.stdout);
  const functions = report.files.flatMap((file) => file.functions);
  assert.deepEqual(functions.map((fn) => [fn.name, fn.body_tokens, fn.duplicated_tokens]), [
    ["first", 43, 43],
    ["second", 43, 43],
    ["near", 43, 0],
    ["selfOnly", 88, 0],
  ]);
  assert.deepEqual(report.metrics.duplication, {
    window_tokens: 35,
    total_tokens: 217,
    duplicated_tokens: 86,
  });
});

test("resolves aliases and re-exports, excluding type-only edges from runtime cycles", (t) => {
  const dir = fixture(t, {
    "tsconfig.json": '{"extends":"./base.json","include":["*.ts"],"exclude":["outside.ts"]}',
    "base.json": '{"compilerOptions":{"module":"esnext","moduleResolution":"bundler","paths":{"@app/*":["./*"]}}}',
    "a.ts": 'export { b } from "@app/b"; export const a = 1;',
    "b.ts": 'import "@app/a"; export const b = 1;',
    "c.ts": 'import { type D } from "@app/d"; export type C = D;',
    "d.ts": 'import "@app/c"; export type D = string;',
    "leaf.ts": 'export type T = import("@app/d").D; void import("@app/a"); import "./outside";',
    "outside.ts": "export {};",
  });
  const result = run(tmpdir(), join(dir, "tsconfig.json"), "--format", "json");
  assert.equal(result.status, 0, result.stderr);
  const report = JSON.parse(result.stdout);
  assert.deepEqual(report.dependencies, {
    internal_runtime_edges: 4,
    internal_type_only_edges: 2,
    max_runtime_fan_out: 1,
    max_runtime_fan_in: 2,
    max_runtime_dependency_depth: 3,
    unresolved_runtime_imports: 0,
    runtime_cycles: [["a.ts", "b.ts"]],
  });
  const leaf = report.files.find(({ path }) => path === "leaf.ts");
  assert.deepEqual(leaf.imports.map(({ kind, resolution, target }) => [kind, resolution, target]), [
    ["type_only", "internal", "d.ts"],
    ["runtime", "internal", "a.ts"],
    ["runtime", "outside_scope", undefined],
  ]);
});

test("keeps an inline type-only import runtime-capable with verbatimModuleSyntax", (t) => {
  const dir = fixture(t, {
    "tsconfig.json": '{"compilerOptions":{"verbatimModuleSyntax":true},"files":["a.ts","b.ts"]}',
    "a.ts": 'import { type T } from "./b"; import type { T as U } from "./b";',
    "b.ts": "export type T = string;",
  });
  const result = run(dir, "tsconfig.json", "--format", "json");
  assert.equal(result.status, 0, result.stderr);
  const report = JSON.parse(result.stdout);
  assert.deepEqual(report.files[0].imports.map(({ kind, target }) => [kind, target]), [
    ["runtime", "b.ts"],
    ["type_only", "b.ts"],
  ]);
});

test("reports the source location of a deeply nested JSX component", (t) => {
  const dir = fixture(t, {
    "tsconfig.json": '{"files":["view.tsx"]}',
    "view.tsx": [
      "const Small = () => <main />;",
      "export function View() {",
      "  if (a) if (b) if (c) if (d) return <main />;",
      "  return null;",
      "}",
    ].join("\n"),
  });
  const result = run(dir, "tsconfig.json", "--format", "json");
  assert.equal(result.status, 0, result.stderr);
  const report = JSON.parse(result.stdout);
  assert.deepEqual(report.files[0].findings.filter(({ rule }) => rule === "complex-jsx-component"), [{
    rule: "complex-jsx-component",
    severity: "info",
    line: 2,
    column: 1,
    message: "View contains JSX and spans 4 lines with nesting depth 4.",
  }]);
});

test("scores a component and enforces the policy at the reported score boundary", (t) => {
  const dir = fixture(t, {
    "tsconfig.json": '{"files":["view.tsx"]}',
    "view.tsx": [
      "export function View() {",
      "  if (a) if (b) if (c) if (d) if (e) if (f) return <main />;",
      "  return null;",
      "}",
    ].join("\n"),
    ".ts-code-health.json": '{"minimum_score":8.8,"minimum_dimensions":{"structure":6.3}}',
  });
  const pass = run(dir, "tsconfig.json", "--format", "json", "--check");
  assert.equal(pass.status, 0, pass.stderr);
  const report = JSON.parse(pass.stdout);
  assert.equal(report.code_health_score, 8.8);
  assert.deepEqual(report.dimensions, { complexity: 9.4, structure: 6.3, duplication: 10, coupling: 10 });
  assert.deepEqual(report.policy.checks.map(({ status, measured }) => [status, measured]), [
    ["PASS", 8.8], ["PASS", 6.3],
  ]);
  writeFileSync(join(dir, ".ts-code-health.json"), '{"minimum_score":8.9}');
  const fail = run(dir, "tsconfig.json", "--check");
  assert.equal(fail.status, 3, fail.stderr);
  assert.match(fail.stdout, /FAIL minimum_score: 8\.8 >= 8\.9/);
});

test("does not pass a required score if runtime imports are unresolved or parsing is partial", (t) => {
  const dir = fixture(t, {
    "tsconfig.json": '{"files":["view.tsx"]}',
    "view.tsx": 'import "./missing"; export const View = () => <main />;',
    ".ts-code-health.json": '{"minimum_score":0}',
  });
  const unresolved = run(dir, "tsconfig.json", "--format", "json", "--check");
  assert.equal(unresolved.status, 2, unresolved.stderr);
  const report = JSON.parse(unresolved.stdout);
  assert.equal(report.analysis_status, "complete");
  assert.equal(report.code_health_score, null);
  assert.equal(report.dimensions.coupling, null);
  assert.equal(report.files[0].imports[0].resolution, "unresolved");
  assert.equal(report.policy.checks[0].status, "UNAVAILABLE");

  writeFileSync(join(dir, "view.tsx"), "export const View = () => <main>;");
  const partial = run(dir, "tsconfig.json", "--format", "json", "--check");
  assert.equal(partial.status, 2, partial.stderr);
  const partialReport = JSON.parse(partial.stdout);
  assert.equal(partialReport.analysis_status, "partial");
  assert.equal(partialReport.policy.status, "ERROR");
});

test("uses the nearest Git root policy only when the config has no local policy", (t) => {
  const dir = fixture(t, {
    ".git/HEAD": "ref: refs/heads/main\n",
    ".ts-code-health.json": '{"health_thresholds":{"maximum_todos":0}}',
    "app/tsconfig.json": '{"files":["app.ts"]}',
    "app/app.ts": "// TODO: revisit\nexport const value = 1;",
  });
  const check = () => run(dir, "app/tsconfig.json", "--check", "--format", "compact");
  const inherited = check();
  assert.equal(inherited.status, 3, inherited.stderr);
  assert.match(inherited.stdout, /FAIL maximum_todos: 1 <= 0/);

  mkdirSync(join(dir, "app/.git"));
  const nested = check();
  assert.equal(nested.status, 2, nested.stderr);
  assert.match(nested.stderr, /Could not load policy .*app\/\.ts-code-health\.json/);

  rmdirSync(join(dir, "app/.git"));
  writeFileSync(join(dir, "app/.ts-code-health.json"), '{"minimum_score":0}');
  const local = check();
  assert.equal(local.status, 0, local.stderr);
  assert.match(local.stdout, /Policy: PASS/);
});

test("rejects a misspelled policy dimension instead of silently passing", (t) => {
  const dir = fixture(t, {
    "tsconfig.json": '{"files":["view.ts"]}',
    "view.ts": "export {};",
    ".ts-code-health.json": '{"minimum_dimensions":{"complxity":2}}',
  });
  const result = run(dir, "tsconfig.json", "--check", "--format", "json");
  assert.equal(result.status, 2);
  assert.equal(result.stdout, "");
  assert.match(result.stderr, /Unknown scoring dimension: complxity/);
});

test("keeps reports identical across cold, warm, and incremental scans", (t) => {
  const expression = Array.from({ length: 20 }, (_, i) => `term${i}`).join(" + ");
  const dir = fixture(t, {
    "tsconfig.json": '{"files":["a.ts","b.ts"]}',
    "a.ts": `import "./external"; function a() { return ${expression}; }`,
    "b.ts": `function b() { return ${expression}; }`,
  });
  const scan = (...args) => run(dir, "tsconfig.json", "--format", "json", ...args);
  const cold = scan();
  assert.equal(cold.status, 0, cold.stderr);
  assert.equal(JSON.parse(cold.stdout).metrics.duplication.duplicated_tokens, 86);
  const populated = scan("--cache");
  assert.equal(populated.status, 0, populated.stderr);
  assert.equal(populated.stdout, cold.stdout);
  assert.match(populated.stderr, /0 reused, 2 measured/);
  const warm = scan("--cache", "--cache-debug");
  assert.equal(warm.status, 0, warm.stderr);
  assert.equal(warm.stdout, cold.stdout);
  assert.match(warm.stderr, /full report HIT/);

  writeFileSync(join(dir, "external.ts"), "export {};");
  const resolutionChanged = scan("--cache");
  assert.equal(resolutionChanged.status, 0, resolutionChanged.stderr);
  assert.match(resolutionChanged.stderr, /2 reused, 0 measured/);
  assert.equal(JSON.parse(resolutionChanged.stdout).files[0].imports[0].resolution, "outside_scope");
  assert.equal(resolutionChanged.stdout, scan().stdout);

  writeFileSync(join(dir, "b.ts"), `function b() { return ${expression.replace("term9", "changed")}; }`);
  const incremental = scan("--cache", "--cache-debug");
  assert.equal(incremental.status, 0, incremental.stderr);
  assert.match(incremental.stderr, /1 reused, 1 measured/);
  assert.match(incremental.stderr, /project duplication: RECOMPUTED/);
  assert.equal(JSON.parse(incremental.stdout).metrics.duplication.duplicated_tokens, 0);
  assert.equal(incremental.stdout, scan().stdout);

  writeFileSync(join(dir, ".ts-code-health-cache.json"), "{broken");
  const recovered = scan("--cache");
  assert.equal(recovered.status, 0, recovered.stderr);
  assert.equal(recovered.stdout, incremental.stdout);
  assert.match(recovered.stderr, /Ignoring invalid TypeScript scan cache/);
  assert.match(recovered.stderr, /0 reused, 2 measured/);
});

test("does not allow CI gates to trust the project-local metrics cache", (t) => {
  const result = run(fixture(t, {}), "tsconfig.json", "--format", "json", "--cache", "--check");
  assert.equal(result.status, 2);
  assert.match(result.stderr, /cannot be combined with --check/);
  assert.equal(result.stdout, "");
});

test("recognizes declared React assets without treating missing source modules as ambient", (t) => {
  const dir = fixture(t, {
    "tsconfig.json": '{"files":["view.tsx","assets.d.ts"]}',
    "assets.d.ts": 'declare module "*.css" {} declare module "*.svg" { const url: string; export default url; }',
    "view.tsx": 'import "./app.css"; import icon from "/icon.svg"; import "./missing"; export const View = () => <img src={icon} />;',
  });
  const result = run(dir, "tsconfig.json", "--format", "json");
  assert.equal(result.status, 0, result.stderr);
  const report = JSON.parse(result.stdout);
  assert.deepEqual(report.files.find(({ path }) => path === "view.tsx").imports.map(({ resolution }) => resolution), [
    "ambient", "ambient", "unresolved",
  ]);
  assert.equal(report.dependencies.unresolved_runtime_imports, 1);
});
