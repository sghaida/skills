package main

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestDuplicationConfigurationAndReportParsing(t *testing.T) {
	root := t.TempDir()
	writeFixture(t, root, ".go-code-health.json", `{"duplication_engine":"internal"}`)
	if engine, err := loadDuplicationEngine(root); err != nil || engine != duplicationEngineInternal {
		t.Fatalf("engine load failed: %q %v", engine, err)
	}
	writeFixture(t, root, ".go-code-health.json", `{"duplication_engine":"unknown"}`)
	if _, err := loadDuplicationEngine(root); err == nil {
		t.Fatal("expected invalid engine error")
	}
	writeFixture(t, root, ".go-code-health.json", "{")
	if _, err := loadDuplicationEngine(root); err == nil {
		t.Fatal("expected invalid config error")
	}
	if _, err := readJSCPDReport(filepath.Join(root, "missing")); err == nil {
		t.Fatal("expected missing jscpd report error")
	}
	var encoded jscpdReport
	if err := json.Unmarshal([]byte(`{"statistics":{"total":{"tokens":10,"duplicatedTokens":2,"percentageTokens":20}}}`), &encoded); err != nil {
		t.Fatal(err)
	}
	summary := Summary{}
	applyJSCPDReport(encoded, nil, &summary)
	if summary.DuplicateTokens != 2 || summary.DuplicationPercent != 20 {
		t.Fatalf("unexpected jscpd summary: %+v", summary)
	}
}

func TestJSCPDExecutionAndSourceMapping(t *testing.T) {
	root := t.TempDir()
	script := filepath.Join(root, "jscpd")
	writeFixture(t, root, "jscpd", `#!/bin/sh
out=""
	config=""
while [ "$#" -gt 0 ]; do
  if [ "$1" = "--output" ]; then shift; out="$1"; fi
	  if [ "$1" = "--config" ]; then shift; config="$1"; fi
  shift
done
	[ "$config" = "$out/config.json" ] && [ -f "$config" ] || exit 1
	[ "$(pwd -P)" = "$(cd "$out" && pwd -P)" ] || exit 1
printf '%s' '{"statistics":{"total":{"tokens":20,"duplicatedTokens":4,"percentageTokens":20},"formats":{"go":{"sources":{"pkg/a.go":{"tokens":10,"duplicatedTokens":2,"percentageTokens":20}}}}}}' > "$out/jscpd-report.json"
`)
	if err := os.Chmod(script, 0755); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", root+string(os.PathListSeparator)+os.Getenv("PATH"))
	files := []*sourceFile{{path: "pkg/a.go"}}
	summary := Summary{}
	if err := detectWithJSCPDRS(root, files, &summary); err != nil {
		t.Fatal(err)
	}
	if summary.DuplicateTokens != 4 || files[0].externalDuplicateTokens != 2 {
		t.Fatalf("jscpd mapping failed: %+v %+v", summary, files[0])
	}
	if err := runJSCPD("/bin/false", root, root); err == nil {
		t.Fatal("expected jscpd execution failure")
	}
	if err := runJSCPD("./jscpd", root, root); err == nil || !strings.Contains(err.Error(), "must be absolute") {
		t.Fatalf("expected a relative executable to be rejected, got %v", err)
	}
	failScript := filepath.Join(root, "jscpd-fail")
	writeFixture(t, root, "jscpd-fail", "#!/bin/sh\necho failure >&2\nexit 1\n")
	if err := os.Chmod(failScript, 0755); err != nil {
		t.Fatal(err)
	}
	if err := runJSCPD(failScript, root, root); err == nil || !strings.Contains(err.Error(), "failure") {
		t.Fatal("expected stderr from failed jscpd")
	}
	applySourceStatistic("unmatched.go", jscpdStatistic{Tokens: 1}, files)
	if _, err := locateJSCPD(); err != nil {
		t.Fatalf("fake jscpd should be discoverable: %v", err)
	}
}

func TestJSCPDErrors(t *testing.T) {
	reportDir := t.TempDir()
	writeFixture(t, reportDir, "jscpd-report.json", "{")
	if _, err := readJSCPDReport(reportDir); err == nil {
		t.Fatal("expected malformed report error")
	}
	writeFixture(t, reportDir, "jscpd-report.json", `{"statistics":{"total":{"tokens":1}}}`)
	if _, err := readJSCPDReport(reportDir); err != nil {
		t.Fatal("valid report should parse")
	}
}

// testjscpdreportrejectsinvertedranges checks that invalid clone evidence cannot supply scored statistics
func TestJSCPDReportRejectsInvertedRanges(t *testing.T) {
	dir := t.TempDir()
	writeFixture(t, dir, "jscpd-report.json", `{
		"statistics":{"total":{"tokens":20,"duplicatedTokens":4}},
		"duplicates":[
			{"firstFile":{"name":"a.go","start":1,"end":10},"secondFile":{"name":"b.go","start":12,"end":21}},
			{"firstFile":{"name":"a.go","start":1,"end":10},"secondFile":{"name":"b.go","start":42,"end":40}}
		]
	}`)
	report, err := readJSCPDReport(dir)
	if err == nil || !strings.Contains(err.Error(), `"b.go": 42 to 40`) {
		t.Fatalf("expected an inverted range error, got %v", err)
	}
	if report.Statistics.Total != nil {
		t.Fatalf("invalid report returned scoreable statistics: %+v", report.Statistics.Total)
	}
}

// testjscpdrustfallback checks that a malformed Rust report is replaced by a complete internal measurement
func TestJSCPDRustFallback(t *testing.T) {
	root := t.TempDir()
	writeFixture(t, root, "go.mod", "module example.com/fallback\n")
	writeFixture(t, root, "main.go", "package fallback\nfunc value() int { return 1 }\n")
	writeFixture(t, root, projectConfigFileName, `{"version":1,"minimum_score":0,"duplication_engine":"jscpd-rs"}`)
	script := filepath.Join(root, "jscpd")
	writeFixture(t, root, "jscpd", `#!/bin/sh
while [ "$#" -gt 0 ] && [ "$1" != "--output" ]; do shift; done
printf '%s' '{"statistics":{"total":{"tokens":20,"duplicatedTokens":4,"percentageTokens":20}},"duplicates":[{"firstFile":{"start":1,"end":2},"secondFile":{"start":42,"end":40}}]}' > "$2/jscpd-report.json"
`)
	if err := os.Chmod(script, 0o700); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", root+string(os.PathListSeparator)+os.Getenv("PATH"))
	cachePath := filepath.Join(root, "cache.json")
	code, output, diagnostics := runHealthCLI(t, "--path", root, "--check", "--format", "json", "--cache-file", cachePath)
	var report Report
	if code != 0 {
		t.Fatalf("expected fallback check to complete: %d %s %s", code, diagnostics, output)
	}
	if err := json.Unmarshal([]byte(output), &report); err != nil {
		t.Fatal(err)
	}
	if report.Configuration.DuplicationEngine != duplicationEngineInternal ||
		!strings.Contains(strings.Join(report.Warnings, "\n"), "42 to 40") ||
		report.Summary.DuplicateTokens != 0 || report.Summary.FunctionTokens == 0 {
		t.Fatalf("expected internal measurement and Rust failure warning: %+v", report)
	}
	cache, err := NewCacheManager(cachePath).ReadCache()
	if err != nil || cache.Report != nil {
		t.Fatalf("fallback should not be cached as an exact report: %v", err)
	}
}

// testjscpddetectorerrors checks failure reporting without using a host installation
func TestJSCPDDetectorErrors(t *testing.T) {
	for _, tt := range []struct {
		name   string
		script string
		want   string
	}{
		{name: "missing executable", want: "jscpd executable was not found"},
		{name: "failed executable", script: "#!/bin/sh\nexit 1\n", want: "run jscpd-rs:"},
		{name: "missing report", script: "#!/bin/sh\nexit 0\n", want: "read jscpd-rs JSON report:"},
	} {
		t.Run(tt.name, func(t *testing.T) {
			root := t.TempDir()
			t.Setenv("PATH", root)
			t.Setenv("HOME", root)
			if tt.script != "" {
				writeFixture(t, root, "jscpd", tt.script)
				if err := os.Chmod(filepath.Join(root, "jscpd"), 0o700); err != nil {
					t.Fatal(err)
				}
			}
			if err := detectWithJSCPDRS(root, nil, &Summary{}); err == nil || !strings.Contains(err.Error(), tt.want) {
				t.Fatalf("expected error containing %q, got %v", tt.want, err)
			}
		})
	}
}

// testjscpdreportrejectssymlinks verifies that only the generated file is read
func TestJSCPDReportRejectsSymlinks(t *testing.T) {
	dir := t.TempDir()
	writeFixture(t, dir, "actual.json", `{"statistics":{"total":{"tokens":1}}}`)
	if err := os.Symlink("actual.json", filepath.Join(dir, "jscpd-report.json")); err != nil {
		t.Fatal(err)
	}
	if _, err := readJSCPDReport(dir); err == nil || !strings.Contains(err.Error(), "not a regular file") {
		t.Fatalf("expected a symlink report to be rejected, got %v", err)
	}
}
