package main

import (
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// TestSaveFullReportLifecycle verifies creation, freshness, and partial-scan preservation
func TestSaveFullReportLifecycle(t *testing.T) {
	root := t.TempDir()
	path := filepath.Join(root, ".code-health", "go-full-scan.json")
	report := Report{AnalysisStatus: "complete", Repository: "first"}
	if err := saveRequestedReport(false, root, report); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(path); !os.IsNotExist(err) {
		t.Fatalf("report exists with persistence disabled: %v", err)
	}
	if err := saveRequestedReport(true, root, report); err != nil {
		t.Fatal(err)
	}
	ignore, err := os.ReadFile(filepath.Join(root, ".code-health", ".gitignore"))
	if err != nil || string(ignore) != "*\n" {
		t.Fatalf("missing generated ignore rule: %q, %v", ignore, err)
	}
	previous := time.Unix(100, 0)
	if err := os.Chtimes(path, previous, previous); err != nil {
		t.Fatal(err)
	}
	if err := saveFullReport(root, report); err != nil {
		t.Fatal(err)
	}
	info, err := os.Stat(path)
	if err != nil || !info.ModTime().Equal(previous) {
		t.Fatalf("unchanged report was rewritten: %v, %v", info, err)
	}
	report.Repository = "second"
	if err := saveFullReport(root, report); err != nil {
		t.Fatal(err)
	}
	report.AnalysisStatus = "partial"
	if err := saveFullReport(root, report); err != nil {
		t.Fatal(err)
	}
	data, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	var persisted Report
	if err := json.Unmarshal(data, &persisted); err != nil {
		t.Fatal(err)
	}
	if persisted.Repository != "second" || persisted.AnalysisStatus != "complete" {
		t.Fatalf("expected latest complete report, got %q (%s)", persisted.Repository, persisted.AnalysisStatus)
	}
}

// TestSaveFullReportRejectsUnmanagedPaths protects unrelated project files
func TestSaveFullReportRejectsUnmanagedPaths(t *testing.T) {
	for _, path := range []string{".code-health", ".code-health/.gitignore", ".code-health/go-full-scan.json"} {
		t.Run(path, func(t *testing.T) {
			root := t.TempDir()
			target := filepath.Join(root, path)
			if err := os.MkdirAll(filepath.Dir(target), 0o755); err != nil {
				t.Fatal(err)
			}
			if path == ".code-health/go-full-scan.json" {
				if err := os.Symlink(filepath.Join(root, "unrelated"), target); err != nil {
					t.Fatal(err)
				}
			} else if err := os.WriteFile(target, []byte("unrelated"), 0o600); err != nil {
				t.Fatal(err)
			}
			if err := saveFullReport(root, Report{AnalysisStatus: "complete"}); err == nil {
				t.Fatal("expected an error for an unmanaged path")
			}
		})
	}
}

// testsavefullreportrejectsunavailabledirectory verifies that setup errors reach the caller
func TestSaveFullReportRejectsUnavailableDirectory(t *testing.T) {
	root := filepath.Join(t.TempDir(), "missing")
	if err := saveFullReport(root, Report{AnalysisStatus: "complete"}); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("expected a missing project directory error, got %v", err)
	}
}

// testsavefullreportrejectssymlinkedignore prevents accepting an unmanaged ignore rule
func TestSaveFullReportRejectsSymlinkedIgnore(t *testing.T) {
	root := t.TempDir()
	writeFixture(t, root, "ignore", "*\n")
	dir := filepath.Join(root, ".code-health")
	if err := os.Mkdir(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(filepath.Join(root, "ignore"), filepath.Join(dir, ".gitignore")); err != nil {
		t.Fatal(err)
	}
	if err := saveFullReport(root, Report{AnalysisStatus: "complete"}); err == nil || !strings.Contains(err.Error(), "not a regular file") {
		t.Fatalf("expected the symlinked ignore file to be rejected, got %v", err)
	}
}

// testprojectmetadatareadboundaries keeps metadata reads within the project
func TestProjectMetadataReadBoundaries(t *testing.T) {
	root, outside := t.TempDir(), t.TempDir()
	writeFixture(t, root, "local.json", `{}`)
	writeFixture(t, outside, "outside.json", `{}`)
	policy := filepath.Join(root, projectConfigFileName)
	if err := os.Symlink("local.json", policy); err != nil {
		t.Fatal(err)
	}
	if config, err := loadProjectConfig(root); err != nil || config.MaxFunctionLines != defaultMaxFunctionLines {
		t.Fatalf("local policy symlink: %+v, %v", config, err)
	}
	if err := os.Remove(policy); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(filepath.Join(outside, "outside.json"), policy); err != nil {
		t.Fatal(err)
	}
	if _, _, err := readProjectConfig(root); err == nil || !strings.Contains(err.Error(), projectConfigFileName) {
		t.Fatalf("expected a policy read error for an external symlink, got %v", err)
	}
}
