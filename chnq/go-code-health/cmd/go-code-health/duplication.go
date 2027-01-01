package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
)

const (
	duplicationEngineInternal = "internal"
	duplicationEngineJSCPDRS  = "jscpd-rs"
	projectConfigFileName     = ".go-code-health.json"
)

// errMissingJSCPD reports that the selected external engine is unavailable.
func errMissingJSCPD() error {
	return errors.New("jscpd-rs duplication engine selected, but the jscpd executable was not found; run `make install-jscpd-rs`")
}

// projectconfig represents project config data
type projectConfig struct {
	DuplicationEngine       string `json:"duplication_engine"`
	BroadInterfaceThreshold int    `json:"broad_interface_threshold"`
	GotoCheck               bool   `json:"goto_check"`
	MaxFunctionLines        int    `json:"max_function_lines"`
	RecursionCheck          bool   `json:"recursion_check"`
}

// jscpdstatistic represents jscpd statistic data
type jscpdStatistic struct {
	Tokens           int     `json:"tokens"`
	DuplicatedTokens int     `json:"duplicatedTokens"`
	PercentageTokens float64 `json:"percentageTokens"`
}

// jscpdformatstatistic represents jscpd format statistic data
type jscpdFormatStatistic struct {
	Sources map[string]jscpdStatistic `json:"sources"`
	Total   jscpdStatistic            `json:"total"`
}

// jscpdclone represents the reported line ranges for both sides of a clone
type jscpdClone struct {
	First  jscpdLocation `json:"firstFile"`
	Second jscpdLocation `json:"secondFile"`
}

// jscpdlocation represents a clone's location in one source file
type jscpdLocation struct {
	Name  string `json:"name"`
	Start int    `json:"start"`
	End   int    `json:"end"`
}

// jscpdreport represents jscpd report data
type jscpdReport struct {
	Duplicates []jscpdClone `json:"duplicates"`
	Statistics struct {
		Total   *jscpdStatistic                 `json:"total"`
		Formats map[string]jscpdFormatStatistic `json:"formats"`
	} `json:"statistics"`
}

// loadduplicationengine handles load duplication engine
func loadDuplicationEngine(root string) (string, error) {
	config, err := loadProjectConfig(root)
	if err != nil {
		return "", err
	}
	if config.DuplicationEngine == "" {
		return duplicationEngineInternal, nil
	}
	return validateDuplicationEngine(config.DuplicationEngine, filepath.Join(root, ".go-code-health.json"))
}

func loadProjectConfig(root string) (projectConfig, error) {
	data, _, err := readProjectConfig(root)
	if err != nil {
		return projectConfig{}, err
	}
	return parseProjectConfig(data, filepath.Join(root, projectConfigFileName))
}

// readProjectConfig returns the raw policy bytes, or present=false when the
// project has no policy file.
func readProjectConfig(root string) ([]byte, bool, error) {
	configPath := filepath.Join(root, projectConfigFileName)
	data, err := readRootedFile(root, projectConfigFileName, true)
	if errors.Is(err, os.ErrNotExist) {
		return nil, false, nil
	}
	if err != nil {
		return nil, false, fmt.Errorf("read %s: %w", configPath, err)
	}
	return data, true, nil
}

// parseProjectConfig decodes policy bytes, applying defaults when absent.
func parseProjectConfig(data []byte, configPath string) (projectConfig, error) {
	config := projectConfig{
		BroadInterfaceThreshold: defaultBroadInterfaceThreshold,
		MaxFunctionLines:        defaultMaxFunctionLines,
	}
	if data == nil {
		return config, nil
	}
	if err := json.Unmarshal(data, &config); err != nil {
		return projectConfig{}, fmt.Errorf("parse %s: %w", configPath, err)
	}
	var fields map[string]json.RawMessage
	if err := json.Unmarshal(data, &fields); err != nil {
		return projectConfig{}, fmt.Errorf("parse %s: %w", configPath, err)
	}
	for _, key := range []string{"goto_check", "max_function_lines", "recursion_check"} {
		if string(fields[key]) == "null" {
			return projectConfig{}, fmt.Errorf("parse %s: %s must not be null", configPath, key)
		}
	}
	if config.MaxFunctionLines < 1 {
		return projectConfig{}, fmt.Errorf("parse %s: max_function_lines must be a positive integer", configPath)
	}
	if config.BroadInterfaceThreshold < 1 {
		config.BroadInterfaceThreshold = defaultBroadInterfaceThreshold
	}
	return config, nil
}

// validateduplicationengine handles validate duplication engine
func validateDuplicationEngine(engine, configPath string) (string, error) {
	switch engine {
	case duplicationEngineInternal, duplicationEngineJSCPDRS:
		return engine, nil
	default:
		return "", fmt.Errorf("invalid duplication_engine %q in %s: expected %q or %q", engine, configPath, duplicationEngineInternal, duplicationEngineJSCPDRS)
	}
}

// detectwithjscpdrs handles detect with jscpdrs
func detectWithJSCPDRS(root string, files []*sourceFile, summary *Summary) error {
	jscpdPath, err := locateJSCPD()
	if err != nil {
		return errMissingJSCPD()
	}
	reportDir, err := os.MkdirTemp("", "go-code-health-jscpd-*")
	if err != nil {
		return fmt.Errorf("create jscpd report directory: %w", err)
	}
	defer func() { _ = os.RemoveAll(reportDir) }()
	if err := os.WriteFile(filepath.Join(reportDir, "config.json"), []byte("{}"), 0o600); err != nil {
		return fmt.Errorf("create jscpd configuration: %w", err)
	}
	if err := runJSCPD(jscpdPath, root, reportDir); err != nil {
		return err
	}
	report, err := readJSCPDReport(reportDir)
	if err != nil {
		return err
	}
	applyJSCPDReport(report, files, summary)
	return nil
}

// runjscpd handles run jscpd
func runJSCPD(path, root, reportDir string) error {
	if !filepath.IsAbs(path) {
		return fmt.Errorf("jscpd executable path must be absolute: %s", path)
	}
	input, err := filepath.Abs(root)
	if err != nil {
		return fmt.Errorf("resolve jscpd input: %w", err)
	}
	var stderr bytes.Buffer
	const ignoredPaths = ".github/**,.git/**,**/.build/**,**/vendor/**,**/node_modules/**"
	// The installed detector is resolved from trusted search locations; scan paths are separate arguments, never shell input.
	// nosemgrep: go.lang.security.audit.dangerous-exec-command.dangerous-exec-command, go_subproc_rule-subproc
	cmd := exec.CommandContext(context.Background(), path, "--config", filepath.Join(reportDir, "config.json"),
		"--format", "go", "--ignore", ignoredPaths, "--noSymlinks", "--reporters", "json", "--output", reportDir, input)
	cmd.Dir = reportDir
	cmd.Stderr = &stderr
	cmd.Stdout = io.Discard
	if err := cmd.Run(); err != nil {
		message := strings.TrimSpace(stderr.String())
		if message != "" {
			return fmt.Errorf("run jscpd-rs: %w: %s", err, message)
		}
		return fmt.Errorf("run jscpd-rs: %w", err)
	}
	return nil
}

// readjscpdreport handles read jscpdreport
func readJSCPDReport(reportDir string) (jscpdReport, error) {
	data, err := readRootedFile(reportDir, "jscpd-report.json", false)
	if err != nil {
		return jscpdReport{}, fmt.Errorf("read jscpd-rs JSON report: %w", err)
	}
	var report jscpdReport
	if err := json.Unmarshal(data, &report); err != nil {
		return jscpdReport{}, fmt.Errorf("parse jscpd-rs JSON report: %w", err)
	}
	for _, clone := range report.Duplicates {
		for _, location := range [2]jscpdLocation{clone.First, clone.Second} {
			if location.Start < 1 || location.End < location.Start {
				return jscpdReport{}, fmt.Errorf(
					"invalid jscpd-rs clone range in %q: %d to %d; duplication statistics are unavailable",
					location.Name, location.Start, location.End,
				)
			}
		}
	}
	total := report.Statistics.Total
	if total == nil || total.Tokens < 0 || total.DuplicatedTokens < 0 ||
		total.DuplicatedTokens > total.Tokens || total.PercentageTokens < 0 || total.PercentageTokens > 100 {
		return jscpdReport{}, errors.New("invalid jscpd-rs total duplication statistics")
	}
	return report, nil
}

// applyjscpdreport handles apply jscpdreport
func applyJSCPDReport(report jscpdReport, files []*sourceFile, summary *Summary) {
	summary.DuplicateTokens = report.Statistics.Total.DuplicatedTokens
	summary.FunctionTokens = report.Statistics.Total.Tokens
	summary.DuplicationPercent = round1(report.Statistics.Total.PercentageTokens)
	for _, format := range report.Statistics.Formats {
		for path, stat := range format.Sources {
			applySourceStatistic(path, stat, files)
		}
	}
}

// applysourcestatistic handles apply source statistic
func applySourceStatistic(path string, stat jscpdStatistic, files []*sourceFile) {
	for _, file := range files {
		if !sameSourcePath(path, file.path) {
			continue
		}
		percent := round1(stat.PercentageTokens)
		file.externalDuplicationPercent = &percent
		file.externalDuplicateTokens = stat.DuplicatedTokens
		file.externalTotalTokens = stat.Tokens
	}
}

// locatejscpd handles locate jscpd
func locateJSCPD() (string, error) {
	if path, err := exec.LookPath("jscpd"); err == nil {
		return path, nil
	}
	home, err := os.UserHomeDir()
	if err != nil {
		return "", err
	}
	candidates := []string{
		filepath.Join(home, ".local", "bin", "jscpd"),
		filepath.Join(home, ".local", "node_modules", ".bin", "jscpd"),
	}
	platformPaths, _ := filepath.Glob(filepath.Join(home, ".local", "node_modules", "jscpd-rs-*", "bin", "jscpd"))
	candidates = append(candidates, platformPaths...)
	if path := findExecutableCandidate(candidates); path != "" {
		return path, nil
	}
	return "", exec.ErrNotFound
}

// findexecutablecandidate handles find executable candidate
func findExecutableCandidate(candidates []string) string {
	for _, candidate := range candidates {
		if path, err := exec.LookPath(candidate); err == nil && filepath.IsAbs(path) {
			return path
		}
	}
	return ""
}

// samesourcepath handles same source path
func sameSourcePath(reported, relative string) bool {
	reported = filepath.ToSlash(filepath.Clean(reported))
	relative = filepath.ToSlash(filepath.Clean(relative))
	return reported == relative || strings.HasSuffix(reported, "/"+relative)
}
