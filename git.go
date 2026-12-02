package main

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"time"
)

// gitBin is the git executable; findGit may replace it with a full path.
var gitBin = "git"

// findGit looks for git on PATH and, on Windows, in the usual Git for
// Windows install folders, since a double-clicked program may not see the
// PATH entry a terminal has.
func findGit() bool {
	if p, err := exec.LookPath("git"); err == nil {
		gitBin = p
		return true
	}
	if runtime.GOOS != "windows" {
		return false
	}
	for _, env := range []string{"ProgramFiles", "ProgramW6432", "ProgramFiles(x86)", "LocalAppData"} {
		base := os.Getenv(env)
		if base == "" {
			continue
		}
		for _, rel := range []string{`Git\cmd\git.exe`, `Programs\Git\cmd\git.exe`} {
			p := filepath.Join(base, rel)
			if _, err := os.Stat(p); err == nil {
				gitBin = p
				return true
			}
		}
	}
	return false
}

// Repo is the git repository canopy serves.
type Repo struct {
	root   string // work tree root
	gitDir string // absolute git dir (per worktree)
}

// baseArgs keep git output stable no matter what the user's config says.
var baseArgs = []string{
	"-c", "core.quotepath=false",
	"-c", "color.ui=false",
	"-c", "color.diff=false",
	"-c", "diff.noprefix=false",
	"-c", "diff.mnemonicPrefix=false",
}

// gitEnv stops git from waiting on a prompt nobody can answer and keeps
// read-only commands from taking the index lock.
func gitEnv(readOnly bool) []string {
	env := append(os.Environ(),
		"GIT_TERMINAL_PROMPT=0",
		"GIT_EDITOR=true",
		"GIT_SEQUENCE_EDITOR=true",
		"GIT_MERGE_AUTOEDIT=no",
		"LC_ALL=C",
	)
	if readOnly {
		env = append(env, "GIT_OPTIONAL_LOCKS=0")
	}
	return env
}

// GitError carries git's own message so the UI can show it.
type GitError struct {
	Args []string
	Msg  string
}

func (e *GitError) Error() string { return e.Msg }

func runGit(dir string, stdin []byte, readOnly bool, args ...string) (stdout, stderr []byte, err error) {
	return runGitCtx(context.Background(), dir, stdin, readOnly, args...)
}

func runGitCtx(ctx context.Context, dir string, stdin []byte, readOnly bool, args ...string) (stdout, stderr []byte, err error) {
	cmd := exec.CommandContext(ctx, gitBin, append(append([]string{}, baseArgs...), args...)...)
	cmd.Dir = dir
	cmd.Env = gitEnv(readOnly)
	hideWindow(cmd)
	if stdin != nil {
		cmd.Stdin = bytes.NewReader(stdin)
	}
	var out, errb bytes.Buffer
	cmd.Stdout = &out
	cmd.Stderr = &errb
	err = cmd.Run()
	if err != nil {
		if ctx.Err() == context.DeadlineExceeded {
			return nil, nil, &GitError{Args: args, Msg: fmt.Sprintf("git %s took too long and was stopped. If it was waiting for a login, sign in with git in a terminal once, then try again.", args[0])}
		}
		var exitErr *exec.ExitError
		if !errors.As(err, &exitErr) {
			return nil, nil, fmt.Errorf("cannot run git: %w", err)
		}
		msg := strings.TrimSpace(errb.String())
		if msg == "" {
			msg = strings.TrimSpace(out.String())
		}
		if msg == "" {
			msg = fmt.Sprintf("git %s failed: %v", args[0], err)
		}
		return out.Bytes(), errb.Bytes(), &GitError{Args: args, Msg: msg}
	}
	return out.Bytes(), errb.Bytes(), nil
}

func openRepo(dir string) (*Repo, error) {
	abs, err := filepath.Abs(dir)
	if err != nil {
		return nil, err
	}
	out, _, err := runGit(abs, nil, true, "rev-parse", "--show-toplevel", "--absolute-git-dir")
	if err != nil {
		if st, serr := os.Stat(abs); serr != nil || !st.IsDir() {
			return nil, fmt.Errorf("folder not found: %s", abs)
		}
		return nil, fmt.Errorf("%s is not a git repository", abs)
	}
	lines := strings.Split(strings.TrimSpace(string(out)), "\n")
	if len(lines) < 2 {
		return nil, fmt.Errorf("unexpected rev-parse output: %q", out)
	}
	return &Repo{root: filepath.FromSlash(lines[0]), gitDir: filepath.FromSlash(lines[1])}, nil
}

// read runs a read-only git command and returns stdout.
func (r *Repo) read(args ...string) ([]byte, error) {
	out, _, err := runGit(r.root, nil, true, args...)
	return out, err
}

// write runs a command that changes the repository and returns stdout+stderr.
func (r *Repo) write(stdin []byte, args ...string) (string, error) {
	out, errb, err := runGit(r.root, stdin, false, args...)
	if err != nil {
		return "", err
	}
	return strings.TrimSpace(string(out) + "\n" + string(errb)), nil
}

// writeSlow is write for commands that talk to a remote; it gives up after
// the timeout so an unanswered login prompt can't block canopy.
func (r *Repo) writeSlow(timeout time.Duration, args ...string) (string, error) {
	ctx, cancel := context.WithTimeout(context.Background(), timeout)
	defer cancel()
	out, errb, err := runGitCtx(ctx, r.root, nil, false, args...)
	if err != nil {
		return "", err
	}
	return strings.TrimSpace(string(out) + "\n" + string(errb)), nil
}

func (r *Repo) hasHead() bool {
	_, err := r.read("rev-parse", "-q", "--verify", "HEAD^{commit}")
	return err == nil
}

func (r *Repo) exists(name string) bool {
	_, err := os.Stat(filepath.Join(r.gitDir, name))
	return err == nil
}
