package main

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
)

const reportIgnore = "*\n"

// savedfullreport adds checkout provenance without changing the analysis cache or stdout
type savedFullReport struct {
	Report
	Git *reportGit `json:"git,omitempty"`
}

// saverequestedreport persists evidence only when the caller opts in
func saveRequestedReport(requested bool, root string, report Report) error {
	if !requested {
		return nil
	}
	return saveFullReport(root, report)
}

// savefullreport publishes the complete project evidence before presentation filters
func saveFullReport(root string, report Report) error {
	if report.AnalysisStatus != "complete" {
		fmt.Fprintln(os.Stderr, "Full report not updated: analysis is incomplete")
		return nil
	}
	dir := filepath.Join(root, ".code-health")
	if err := prepareReportDirectory(dir); err != nil {
		return err
	}
	git, err := readReportGit(root)
	if err != nil {
		return err
	}
	data, err := json.MarshalIndent(savedFullReport{Report: report, Git: git}, "", "  ")
	if err != nil {
		return err
	}
	return updateReportFile(filepath.Join(dir, "go-full-scan.json"), append(data, '\n'))
}

// preparereportdirectory reserves a local directory without editing repository ignore rules
func prepareReportDirectory(dir string) error {
	if err := os.Mkdir(dir, 0o700); err != nil && !errors.Is(err, os.ErrExist) {
		return err
	}
	info, err := os.Lstat(dir)
	if err != nil {
		return err
	}
	if !info.IsDir() {
		return fmt.Errorf("report directory is not a directory: %s", dir)
	}
	path := filepath.Join(dir, ".gitignore")
	data, err := readReportFile(path)
	if errors.Is(err, os.ErrNotExist) {
		return atomicWriteFile(path, []byte(reportIgnore))
	}
	if err != nil {
		return err
	}
	if string(data) != reportIgnore {
		return fmt.Errorf("report ignore file is not managed by code health: %s", path)
	}
	return nil
}

// readreportfile prevents report persistence from following symlinks or special files
func readReportFile(path string) ([]byte, error) {
	return readRootedFile(filepath.Dir(path), filepath.Base(path), false)
}

// readrootedfile restricts reads to regular files beneath an opened directory
func readRootedFile(dir, name string, allowSymlink bool) ([]byte, error) {
	root, err := os.OpenRoot(dir)
	if err != nil {
		return nil, err
	}
	defer func() { _ = root.Close() }()
	stat := root.Lstat
	if allowSymlink {
		stat = root.Stat
	}
	info, err := stat(name)
	if err != nil {
		return nil, err
	}
	if !info.Mode().IsRegular() {
		return nil, fmt.Errorf("path is not a regular file: %s", filepath.Join(dir, name))
	}
	file, err := root.Open(name)
	if err != nil {
		return nil, err
	}
	defer func() { _ = file.Close() }()
	current, err := file.Stat()
	if err != nil {
		return nil, err
	}
	if !os.SameFile(info, current) {
		return nil, fmt.Errorf("file changed while opening: %s", filepath.Join(dir, name))
	}
	return io.ReadAll(file)
}

// updatereportfile preserves an identical report and replaces stale contents atomically
func updateReportFile(path string, data []byte) error {
	previous, err := readReportFile(path)
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		return err
	}
	if bytes.Equal(previous, data) {
		return nil
	}
	return atomicWriteFile(path, data)
}
