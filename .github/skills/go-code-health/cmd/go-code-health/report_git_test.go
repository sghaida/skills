package main

import (
	"bytes"
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

// TestReportGitProvenance verifies that docs-only commits keep full analysis cache hits
func TestReportGitProvenance(t *testing.T) {
	project := newParityProject(t)
	project.git("init", "-q")
	initial, err := readReportGit(project.root)
	if err != nil || initial == nil || initial.Commit != nil || !initial.Dirty {
		t.Fatalf("unexpected provenance for unborn branch: %+v, %v", initial, err)
	}
	root := filepath.Join(project.root, "nested")
	project.write(".gitignore", ".chnq-health-status\n")
	project.write("nested/go.mod", "module example.com/provenance\n")
	project.write("nested/main.go", "package example\nfunc Value() int { return 1 }\n")
	project.git("add", ".")
	commit := func(message string) {
		t.Helper()
		project.git("-c", "commit.gpgsign=false", "commit", "-q", "-m", message,
			"-m", "Co-authored-by: Copilot <223556219+Copilot@users.noreply.github.com>")
	}
	commit("Initial source")
	scan := func() (savedFullReport, string) {
		t.Helper()
		code, _, debug := runHealthCLI(t, "--path", root, "--save-report", "--cache-debug")
		if code != 0 {
			t.Fatalf("scan failed with %d: %s", code, debug)
		}
		data, err := os.ReadFile(filepath.Join(root, ".code-health", "go-full-scan.json"))
		if err != nil {
			t.Fatal(err)
		}
		var report savedFullReport
		if err := json.Unmarshal(data, &report); err != nil {
			t.Fatal(err)
		}
		if report.Git == nil || report.Git.Commit == nil {
			t.Fatal("expected current commit provenance")
		}
		return report, debug
	}
	first, _ := scan()
	project.write("README.md", "Documentation-only change\n")
	project.git("add", "README.md")
	commit("Add documentation")
	second, debug := scan()
	if first.Git.Dirty || second.Git.Dirty || *first.Git.Commit == *second.Git.Commit ||
		!strings.Contains(debug, "exact-context-and-manifest-match") {
		t.Fatalf("expected clean provenance change and cached analysis: %+v, %+v, %s", first.Git, second.Git, debug)
	}
	project.write("nested/main.go", "package example\nfunc Value() int {\n return 2\n}\n")
	third, debug := scan()
	if !third.Git.Dirty || *third.Git.Commit != *second.Git.Commit || strings.Contains(debug, "exact-context-and-manifest-match") {
		t.Fatalf("expected dirty provenance and fresh analysis: %+v, %s", third.Git, debug)
	}
	project.write(".git/index", "invalid")
	path := filepath.Join(root, ".code-health", "go-full-scan.json")
	before, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	code, _, debug := runHealthCLI(t, "--path", root, "--save-report")
	if code != 2 || !strings.Contains(debug, "read Git report provenance") {
		t.Fatalf("scan should report invalid Git index: %d %s", code, debug)
	}
	after, err := os.ReadFile(path)
	if err != nil || !bytes.Equal(before, after) {
		t.Fatalf("Git error should preserve the last report: %v", err)
	}
	if !noReportGit(exec.ErrNotFound) {
		t.Fatal("missing Git should leave provenance unavailable")
	}
}
