import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const cli = fileURLToPath(new URL("../dist/cli.js", import.meta.url));

function project(t, files, config = "tsconfig.json") {
  const cwd = mkdtempSync(join(tmpdir(), "ts-health-report-"));
  t.after(() => rmSync(cwd, { force: true, recursive: true }));
  for (const [file, contents] of Object.entries(files)) {
    const path = join(cwd, file);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, contents);
  }
  return {
    cwd,
    scan: (...args) => {
      const result = spawnSync(process.execPath, [cli, config, ...args], { cwd, encoding: "utf8", timeout: 10_000 });
      if (result.error) throw result.error;
      return result;
    },
  };
}

test("policy and saved reports reject symlinks", { skip: process.platform === "win32" }, (t) => {
  const { cwd, scan } = project(t, {
    "tsconfig.json": '{"files":["a.ts"]}',
    "a.ts": "export const a = 1;\n",
    "other.json": '{"minimum_score":0}',
    ".code-health/.gitignore": "*\n",
  });
  const other = join(cwd, "other.json");
  symlinkSync(other, join(cwd, ".ts-code-health.json"));
  const policy = scan("--check");
  assert.equal(policy.status, 2, policy.stderr);
  assert.match(policy.stderr, /Not a regular file:.*\.ts-code-health\.json/);
  symlinkSync(other, join(cwd, ".code-health/ts-full-scan.json"));
  const report = scan("--save-report");
  assert.equal(report.status, 2, report.stderr);
  assert.match(report.stderr, /Not a regular file:.*ts-full-scan\.json/);
  assert.equal(readFileSync(other, "utf8"), '{"minimum_score":0}');
});

test("the skill launcher keeps an ignored, current unfiltered report", (t) => {
  const { cwd } = project(t, {
    "tsconfig.json": '{"files":["a.ts","b.ts"]}',
    "a.ts": "export const a = 1;\n",
    "b.ts": "export const b = 2;\n",
  });
  const launcher = fileURLToPath(new URL("../scripts/analyze.sh", import.meta.url));
  const git = (...args) => spawnSync("git", args, { cwd, encoding: "utf8" });
  assert.equal(git("init").status, 0);
  const run = () => spawnSync("sh", [launcher, "tsconfig.json", "--format", "compact", "--file", "a.ts"], {
    cwd, encoding: "utf8", timeout: 10_000,
  });
  const path = join(cwd, ".code-health/ts-full-scan.json");
  assert.equal(run().status, 0);
  const first = readFileSync(path, "utf8");
  assert.deepEqual(JSON.parse(first).files.map((file) => file.path), ["a.ts", "b.ts"]);
  assert.equal(git("check-ignore", path).status, 0);
  utimesSync(path, 100, 100);
  assert.equal(run().status, 0);
  assert.equal(statSync(path).mtimeMs, 100_000);
  writeFileSync(join(cwd, "b.ts"), "export function b() { return 2; }\n");
  assert.equal(run().status, 0);
  const refreshed = readFileSync(path, "utf8");
  assert.equal(JSON.parse(refreshed).metrics.function_count, 1);
  writeFileSync(join(cwd, "b.ts"), "export function b( {");
  assert.equal(run().status, 2);
  assert.equal(readFileSync(path, "utf8"), refreshed);
});

test("saved checkout provenance updates without using the commit ID as a cache key", (t) => {
  const { cwd, scan } = project(t, {
    ".gitignore": "metrics.json\n",
    "nested/tsconfig.json": '{"files":["app.ts"]}',
    "nested/app.ts": "export const app = 1;\n",
  }, "nested/tsconfig.json");
  const git = (...args) => {
    const result = spawnSync("git", [
      "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid",
      "-c", "core.hooksPath=/dev/null", "-c", "commit.gpgsign=false", ...args,
    ], { cwd, encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  };
  git("init");
  git("add", ".");
  git("commit", "-m", "Initial source");
  const path = join(cwd, "nested/.code-health/ts-full-scan.json");
  const cachedScan = () => scan("--format", "compact", "--save-report", "--cache-debug", "--cache-file",
    join(cwd, "metrics.json"));
  const initial = cachedScan();
  assert.equal(initial.status, 0, initial.stderr);
  assert.deepEqual(JSON.parse(readFileSync(path)).git, { commit: git("rev-parse", "HEAD"), dirty: false });

  writeFileSync(join(cwd, "README.md"), "# Documentation\n");
  git("add", "README.md");
  git("commit", "-m", "Update documentation");
  const updated = cachedScan();
  assert.equal(updated.status, 0, updated.stderr);
  assert.match(updated.stderr, /full report HIT/);
  const commit = git("rev-parse", "HEAD");
  assert.deepEqual(JSON.parse(readFileSync(path)).git, { commit, dirty: false });

  writeFileSync(join(cwd, "nested/app.ts"), "export function app() { return 2; }\n");
  const changed = cachedScan();
  assert.equal(changed.status, 0, changed.stderr);
  assert.doesNotMatch(changed.stderr, /full report HIT/);
  const report = JSON.parse(readFileSync(path));
  assert.deepEqual(report.git, { commit, dirty: true });
  assert.equal(report.metrics.function_count, 1);

  writeFileSync(join(cwd, ".git/index"), "invalid");
  const failed = cachedScan();
  assert.equal(failed.status, 2, failed.stderr);
  assert.match(failed.stderr, /Could not read Git report provenance/);
  assert.deepEqual(JSON.parse(readFileSync(path)), report);
});

test("workspace follows references and separates package runtime and type-only edges", (t) => {
  const { scan } = project(t, {
    "tsconfig.json": '{"files":[],"references":[{"path":"./packages/a"},{"path":"./packages/b/tsconfig.app.json"}]}',
    "packages/a/package.json": '{"name":"@app/a"}',
    "packages/a/tsconfig.json": '{"compilerOptions":{"composite":true},"files":["index.ts","local.ts"]}',
    "packages/a/index.ts": 'import "./local"; import "../b/index"; export type A = number;',
    "packages/a/local.ts": "export {};",
    "packages/b/package.json": '{"name":"@app/b"}',
    "packages/b/tsconfig.app.json": '{"compilerOptions":{"composite":true},"files":["index.ts"]}',
    "packages/b/index.ts": 'import type { A } from "../a/index"; export type B = A;',
  });
  const result = scan("--workspace", "--format", "json");
  assert.equal(result.status, 0, result.stderr);
  const graph = JSON.parse(result.stdout).package_architecture;
  assert.deepEqual(graph.packages.map(({ path, file_count, runtime_dependencies, type_only_dependencies }) =>
    [path, file_count, runtime_dependencies, type_only_dependencies]), [
    ["packages/a", 2, ["packages/b"], []],
    ["packages/b", 1, [], ["packages/a"]],
  ]);
  assert.equal(graph.max_runtime_dependency_depth, 2);
  assert.deepEqual(graph.runtime_cycles, []);
});

test("a configured long-function limit affects findings and focused scores, not just the gate", (t) => {
  const { scan } = project(t, {
    "tsconfig.json": '{"files":["index.ts"]}',
    "index.ts": "export function example() {\n  const value = 2;\n  return value;\n}\n",
    ".ts-code-health.json": '{"minimum_score":0,"max_function_lines":2,"health_thresholds":{"maximum_function_lines":4}}',
  });
  const result = scan("--check", "--format", "json", "--file", "index.ts");
  assert.equal(result.status, 0, result.stderr);
  const report = JSON.parse(result.stdout);
  assert.equal(report.dimensions.structure, 9.8);
  assert.equal(report.selection.dimensions.structure, 9.8);
  assert.match(report.files[0].findings[0].message, /4 lines \(limit 2\)/);
  const conflict = scan("--check", "--max-function-lines", "3");
  assert.equal(conflict.status, 2);
  assert.match(conflict.stderr, /conflicts with the configured max_function_lines/);
});

for (const [engine, optIn] of [["jscpd", "TS_CODE_HEALTH_TEST_JSCPD"], ["jscpd-rs", "TS_CODE_HEALTH_TEST_JSCPD_RS"]]) {
  test(`${engine} policy returns selected TSX clones and selects the expected scorer`, {
    skip: process.env[optIn] !== "1" && `requires ${engine}`,
  }, (t) => {
    const component = "export const View = () => <section>\n" +
      Array.from({ length: 20 }, (_, line) => `<p>Line ${line}</p>\n`).join("") + "</section>;\n";
    const { scan } = project(t, {
      "tsconfig.json": '{"files":["a.tsx","b.tsx"]}',
      ".ts-code-health.json": JSON.stringify({
        minimum_score: 0, duplication_engine: engine,
        ...(engine === "jscpd-rs" && { health_thresholds: { maximum_duplication_percent: 49 } }),
      }),
      "a.tsx": component, "b.tsx": component, "excluded.tsx": component,
    });
    const builtIn = scan("--format", "json");
    assert.equal(builtIn.status, 0, builtIn.stderr);
    const alternate = scan("--format", "json", "--check");
    assert.equal(alternate.status, engine === "jscpd-rs" ? 3 : 0, alternate.stderr);
    const report = JSON.parse(alternate.stdout);
    if (engine === "jscpd-rs") {
      assert.equal(report.configuration.duplication_engine, "jscpd-rs");
      assert.equal(report.health.duplication_percent, 50);
      assert.equal(report.dimensions.duplication, 5);
    } else {
      assert.deepEqual(report.dimensions, JSON.parse(builtIn.stdout).dimensions);
    }
    assert.equal(report.alternate_duplication.engine, engine);
    assert.equal(report.alternate_duplication.clones.length, 1);
    const [{ first, second }] = report.alternate_duplication.clones;
    assert.deepEqual([first.file, second.file].sort(), ["a.tsx", "b.tsx"]);
    const conflict = scan("--check", "--duplication-engine", "internal");
    assert.equal(conflict.status, 2);
    assert.match(conflict.stderr, /conflicts with the configured duplication_engine/);
  });
}

test("inverted Rust clone pairs do not block built-in policy checks", { skip: process.platform === "win32" }, (t) => {
  const { cwd, scan } = project(t, {
    "tsconfig.json": '{"files":["a.ts","b.ts"]}',
    ".ts-code-health.json": '{"minimum_score":0,"duplication_engine":"jscpd-rs","health_thresholds":{"maximum_duplication_percent":10}}',
    "a.ts": "export const a = 1;\n",
    "b.ts": "export const b = 2;\n",
    "bin/jscpd": `#!/bin/sh
if [ "$1" = "--version" ]; then echo 0.1.12; exit 0; fi
while [ "$1" != "--output" ]; do shift; done
mkdir -p "$2" || exit 1
cat > "$2/jscpd-report.json" <<'JSON'
{"statistics":{"total":{"tokens":100,"duplicatedTokens":50}},"duplicates":[
  {"firstFile":{"name":"0.ts","start":1,"end":1},"secondFile":{"name":"1.ts","start":1,"end":1}},
  {"firstFile":{"name":"0.ts","start":1,"end":1},"secondFile":{"name":"1.ts","start":42,"end":40}}
]}
JSON
`,
  });
  chmodSync(join(cwd, "bin/jscpd"), 0o700);
  const result = spawnSync(process.execPath, [cli, "tsconfig.json", "--check", "--format", "json", "--no-save-report"], {
    cwd, encoding: "utf8", timeout: 10_000, env: { ...process.env, PATH: `${join(cwd, "bin")}:${process.env.PATH ?? ""}` },
  });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stderr, /scoring duplication with internal detector: .*inverted line range/);
  const report = JSON.parse(result.stdout);
  const internal = JSON.parse(scan("--format", "json").stdout);
  assert.deepEqual(report.dimensions, internal.dimensions);
  assert.deepEqual(report.metrics.duplication, internal.metrics.duplication);
  assert.equal(report.configuration.duplication_engine, "internal");
  assert.match(report.configuration.duplication_fallback, /inverted line range/);
  assert.equal(report.alternate_duplication, undefined);
});

test("focused views keep project scores, findings evidence, and policy project-wide", (t) => {
  const nested = "if (flag) ".repeat(11);
  const { scan } = project(t, {
    "tsconfig.json": '{"include":["src/**/*"]}',
    "src/healthy.ts": "export const total = () => 1;",
    "src/sub/problem.tsx": `export function View() { ${nested} return <main />; return null; }`,
    ".ts-code-health.json": '{"minimum_score":10}',
  });
  const full = scan("--format", "json", "--check", "--explain-hotspots");
  assert.equal(full.status, 3, full.stderr);
  const report = JSON.parse(full.stdout);
  assert.equal(report.hotspots[0].path, "src/sub/problem.tsx");
  assert.equal(report.hotspot_explanations[0].most_complex_function.branching_complexity, 11);

  const directory = scan("--format", "json", "--check", "--package", "src");
  assert.equal(directory.status, 3, directory.stderr);
  const focused = JSON.parse(directory.stdout);
  assert.deepEqual(focused.policy, report.policy);
  assert.equal(focused.code_health_score, report.code_health_score);
  assert.deepEqual(focused.metrics, report.metrics);
  assert.deepEqual(focused.files.map(({ path }) => path), ["src/healthy.ts"]);
  assert.equal(focused.selection.code_health_score, 10);
  assert.equal(focused.selection.kind, "directory");

  const file = scan("--format", "json", "--file", "src/sub/problem.tsx");
  assert.equal(file.status, 0, file.stderr);
  assert.deepEqual(JSON.parse(file.stdout).files.map(({ path }) => path), ["src/sub/problem.tsx"]);
  const missing = scan("--format", "json", "--file", "../outside.ts");
  assert.equal(missing.status, 2);
  assert.match(missing.stderr, /outside the project/);
  assert.equal(missing.stdout, "");
});

test("compact checks show failures even when findings are hidden", (t) => {
  const { scan } = project(t, {
    "tsconfig.json": '{"files":["view.tsx"]}',
    "view.tsx": `export function View() { ${"if (ok) ".repeat(11)} return <main />; return null; }`,
    ".ts-code-health.json": '{"minimum_score":0}',
  });
  const pass = scan("--format", "compact", "--check");
  assert.equal(pass.status, 0, pass.stderr);
  assert.match(pass.stdout, /Policy: PASS \(1\/1 checks passed\)/);
  assert.doesNotMatch(pass.stdout, /complexity:|Hotspot/);
  const verbose = scan("--format", "compact", "--check", "--verbose");
  assert.equal(verbose.status, 0, verbose.stderr);
  assert.match(verbose.stdout, /complexity:/);
  assert.match(verbose.stdout, /View contains JSX/);
  const gated = scan("--format", "compact", "--check", "--fail-under", "10", "--max-findings", "0");
  assert.equal(gated.status, 3, gated.stderr);
  assert.match(gated.stdout, /FAIL --fail-under/);
  assert.match(gated.stdout, /Findings: 0\/3 shown/);
  assert.doesNotMatch(gated.stdout, /contains JSX/);
});

test("enforces raw dependency limits on the full graph and excludes configured tests", (t) => {
  const { scan } = project(t, {
    "tsconfig.json": '{"include":["*.ts","__tests__/*.ts"]}',
    "a.ts": 'import "./b";',
    "b.ts": "export {};",
    "c.ts": 'import "./b";',
    "unit.spec.ts": "const broken = ;",
    "__tests__/fixture.ts": "const broken = ;",
    ".ts-code-health.json": '{"version":1,"include_tests":false,"health_thresholds":{"maximum_dependency_depth":2,"maximum_incoming_dependencies":1}}',
  });
  const result = scan("--format", "json", "--check", "--file", "a.ts");
  assert.equal(result.status, 3, result.stderr);
  const report = JSON.parse(result.stdout);
  assert.equal(report.analysis_status, "complete");
  assert.deepEqual(report.configuration, { include_tests: false, excluded_test_files: 2, duplication_engine: "internal" });
  assert.deepEqual(report.files[0].dependency_metrics, {
    runtime_fan_in: 0, runtime_fan_out: 1, runtime_dependency_depth: 2,
  });
  assert.deepEqual(report.policy.checks.map(({ operator, measured, status }) => [operator, measured, status]), [
    ["<=", 2, "PASS"],
    ["<=", 2, "FAIL"],
  ]);
  const conflict = scan("--check", "--include-tests");
  assert.equal(conflict.status, 2);
  assert.match(conflict.stderr, /conflicts/);
  const unchecked = scan("--format", "json", "--no-include-tests");
  assert.equal(unchecked.status, 0, unchecked.stderr);
  assert.equal(JSON.parse(unchecked.stdout).configuration.excluded_test_files, 2);
});

test("automatically measures project-relative Git churn for a configured policy limit", (t) => {
  const { cwd, scan } = project(t, {
    "src/tsconfig.json": '{"files":["app file.ts"]}',
    "src/app file.ts": "export const total = 1;\n",
    "src/.ts-code-health.json": '{"health_thresholds":{"maximum_git_churn":2}}',
    "elsewhere.ts": "export const outside = 1;\n",
  }, "src/tsconfig.json");
  const git = (...args) => {
    const result = spawnSync("git", [
      "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid",
      "-c", "core.hooksPath=/dev/null", "-c", "commit.gpgsign=false", ...args,
    ], { cwd, encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
  };
  git("init");
  git("add", "--", "src/app file.ts", "elsewhere.ts");
  git("commit", "-m", "Add fixture");
  writeFileSync(join(cwd, "src/app file.ts"), "export const total = 2;\n");
  git("add", "--", "src/app file.ts");
  git("commit", "-m", "Change fixture");

  const result = scan("--format", "json", "--check");
  assert.equal(result.status, 3, result.stderr);
  const report = JSON.parse(result.stdout);
  assert.equal(report.health.git_churn, 3);
  assert.deepEqual(report.git_hotspots, [{ path: "app file.ts", git_churn: 3 }]);
  assert.equal(report.policy.checks[0].measured, 3);
  const normal = scan("--format", "json");
  assert.equal(normal.status, 0, normal.stderr);
  assert.equal(JSON.parse(normal.stdout).health.git_churn, null);

  const cachedScan = () => scan("--format", "json", "--cache", "--cache-debug", "--include-git-churn");
  assert.equal(cachedScan().status, 0);
  assert.match(cachedScan().stderr, /full report HIT/);
  git("update-ref", "HEAD", "HEAD^");
  const changedHistory = cachedScan();
  assert.equal(changedHistory.status, 0, changedHistory.stderr);
  assert.doesNotMatch(changedHistory.stderr, /full report HIT/);
  assert.equal(JSON.parse(changedHistory.stdout).health.git_churn, 1);
});

test("counts documentation and work markers without treating JSX text or strings as comments", (t) => {
  const { scan } = project(t, {
    "tsconfig.json": '{"files":["view.tsx"]}',
    "view.tsx": [
      "/** Render the main view. TODO: add a caption. */",
      "export const View = () => <main>// TODO</main>;",
      'export const text = "/* FIXME */"; // fixme: localize',
      "/* TODO: investigate */",
    ].join("\n"),
    ".ts-code-health.json": '{"health_thresholds":{"minimum_documentation_percent":50,"maximum_todos":1,"maximum_fixmes":1}}',
  });
  const result = scan("--format", "json", "--check");
  assert.equal(result.status, 3, result.stderr);
  const report = JSON.parse(result.stdout);
  assert.deepEqual(report.files[0].health, {
    source_lines: 4, exported_declarations: 2, documented_exports: 1, todos: 2, fixmes: 1,
  });
  assert.deepEqual(report.policy.checks.map(({ operator, measured, status }) => [operator, measured, status]), [
    ["<=", 1, "PASS"], ["<=", 2, "FAIL"], [">=", 50, "PASS"],
  ]);
});

test("inspects and bypasses a custom cache without overwriting unrelated files", (t) => {
  const { cwd, scan } = project(t, {
    "tsconfig.json": '{"files":["app.ts"]}',
    "app.ts": "export const foo = () => true;",
    "keep.json": '{"keep":true}',
  });
  const cold = scan("--format", "json", "--cache-file", "metrics.json");
  assert.equal(cold.status, 0, cold.stderr);
  assert.match(cold.stderr, /0 reused, 1 measured/);
  const info = scan("--format", "json", "--cache-info", "--cache-file", "metrics.json");
  assert.equal(info.status, 0, info.stderr);
  assert.deepEqual(JSON.parse(info.stdout), {
    path: realpathSync(join(cwd, "metrics.json")), status: "compatible", file_snapshots: 1,
    cached_duplication: true, cached_report: true,
  });
  const selectedInfo = scan("--cache-info", "--no-check", "--file", "app.ts");
  assert.equal(selectedInfo.status, 2, selectedInfo.stderr);
  assert.match(selectedInfo.stderr, /--cache-info cannot be combined/);
  const bypass = scan("--format", "json", "--no-cache", "--cache-debug", "--cache-file", "metrics.json");
  assert.equal(bypass.status, 0, bypass.stderr);
  assert.equal(bypass.stdout, cold.stdout);
  assert.match(bypass.stderr, /BYPASSED/);
  const unrelated = scan("--format", "json", "--cache-file", "keep.json");
  assert.equal(unrelated.status, 0, unrelated.stderr);
  assert.match(unrelated.stderr, /Ignoring invalid/);
  assert.equal(readFileSync(join(cwd, "keep.json"), "utf8"), '{"keep":true}');
});

test("recomputes invalid cached clone counts without changing the report", (t) => {
  const { cwd, scan } = project(t, {
    "tsconfig.json": '{"files":["app.ts"]}',
    "app.ts": "export const one = () => 1;\nexport const two = () => 2;",
  });
  const cachedScan = () => scan("--format", "json", "--cache-file", "metrics.json", "--cache-debug");
  const cold = cachedScan();
  assert.equal(cold.status, 0, cold.stderr);
  const cachePath = join(cwd, "metrics.json");
  for (const count of ["1", 1_000]) {
    const cache = JSON.parse(readFileSync(cachePath, "utf8"));
    delete cache.report;
    cache.clones.counts[1] = count;
    writeFileSync(cachePath, JSON.stringify(cache));
    const recovered = cachedScan();
    assert.equal(recovered.status, 0, recovered.stderr);
    assert.match(recovered.stderr, /Ignoring invalid TypeScript duplication cache entry/);
    assert.match(recovered.stderr, /project duplication: RECOMPUTED/);
    assert.equal(recovered.stdout, cold.stdout);
  }
});
