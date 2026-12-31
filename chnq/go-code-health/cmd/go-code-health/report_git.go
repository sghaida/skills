package main

import (
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"strings"
)

// reportgit describes the local checkout when a complete report is saved
type reportGit struct {
	Commit *string `json:"commit"`
	Dirty  bool    `json:"dirty"`
}

// readreportgit reads local provenance without fetching or updating the index
func readReportGit(root string) (*reportGit, error) {
	cmd := exec.CommandContext(context.Background(), "git", "-C", root, "--no-optional-locks",
		"-c", "core.fsmonitor=false", "status", "--porcelain=v2", "--branch",
		"--no-ahead-behind", "--untracked-files=normal", "--ignore-submodules=none")
	cmd.Env = append(os.Environ(), "LC_ALL=C")
	output, err := cmd.Output()
	if err != nil {
		if noReportGit(err) {
			return nil, nil
		}
		var exit *exec.ExitError
		if errors.As(err, &exit) {
			return nil, fmt.Errorf("read Git report provenance: %w: %s", err, strings.TrimSpace(string(exit.Stderr)))
		}
		return nil, fmt.Errorf("read Git report provenance: %w", err)
	}
	return parseReportGit(string(output)), nil
}

// noreportgit recognizes environments where no checkout provenance is available
func noReportGit(err error) bool {
	if errors.Is(err, exec.ErrNotFound) {
		return true
	}
	var exit *exec.ExitError
	return errors.As(err, &exit) && strings.HasPrefix(string(exit.Stderr), "fatal: not a git repository")
}

// parsereportgit reads the commit header and whether porcelain status lists changes
func parseReportGit(status string) *reportGit {
	const commitHeader = "# branch.oid "
	git := &reportGit{}
	for line := range strings.SplitSeq(status, "\n") {
		if commit, ok := strings.CutPrefix(line, commitHeader); ok && commit != "(initial)" {
			git.Commit = &commit
		}
		if line != "" && !strings.HasPrefix(line, "# ") {
			git.Dirty = true
		}
	}
	return git
}
