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
	root   string // work tree root, as this OS sees it (a \\wsl.localhost path for WSL)
	gitDir string // absolute git dir (per worktree), as this OS sees it
	run    runner // how git is run for this repository
}

// runner says where git runs: here in dir, or inside a WSL distro, which
// is how a Windows canopy works on a repository stored in WSL.
type runner struct {
	dir    string   // working directory for git on this OS
	distro string   // WSL distro; empty means git runs here
	wslDir string   // working directory inside WSL
	prefix string   // \\wsl.localhost\<distro> path prefix that maps to WSL's /
	pre    []string // extra global options, e.g. -c safe.directory=...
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
	return runGitCtx(context.Background(), runner{dir: dir}, stdin, readOnly, args...)
}

func runGitCtx(ctx context.Context, rn runner, stdin []byte, readOnly bool, args ...string) (stdout, stderr []byte, err error) {
	return runGitCtxEnv(ctx, rn, stdin, readOnly, nil, args...)
}

// runGitCtxEnv is runGitCtx with extra environment variables, which win
// over canopy's defaults (and reach WSL when they are in wslEnv's list).
func runGitCtxEnv(ctx context.Context, rn runner, stdin []byte, readOnly bool, extra []string, args ...string) (stdout, stderr []byte, err error) {
	gitArgs := append(append(append([]string{}, baseArgs...), rn.pre...), args...)
	var cmd *exec.Cmd
	if rn.distro != "" {
		cmd = exec.CommandContext(ctx, "wsl.exe", append([]string{"-d", rn.distro, "--cd", rn.wslDir, "--exec", "git"}, gitArgs...)...)
		cmd.Env = wslEnv(append(gitEnv(readOnly), extra...))
	} else {
		cmd = exec.CommandContext(ctx, gitBin, gitArgs...)
		cmd.Dir = rn.dir
		cmd.Env = append(gitEnv(readOnly), extra...)
	}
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

// openRepo finds the repository that contains dir. On Windows, a folder
// inside WSL (\\wsl.localhost\<distro>\...) is opened with WSL's own git.
func openRepo(dir string) (*Repo, error) {
	abs := dir
	if !isWSLPath(dir) {
		var err error
		if abs, err = filepath.Abs(dir); err != nil {
			return nil, err
		}
	}
	if distro, linux, prefix, ok := parseWSLPath(abs); ok {
		rn := runner{distro: distro, wslDir: linux, prefix: prefix}
		out, _, err := runGitCtx(context.Background(), rn, nil, true, "rev-parse", "--show-toplevel", "--absolute-git-dir")
		if err == nil {
			lines := strings.Split(strings.TrimSpace(string(out)), "\n")
			if len(lines) >= 2 {
				rn.wslDir = lines[0]
				return &Repo{root: rn.hostPath(lines[0]), gitDir: rn.hostPath(lines[1]), run: rn}, nil
			}
		}
		var ge *GitError
		if errors.As(err, &ge) && !strings.Contains(ge.Msg, "command not found") && !strings.Contains(ge.Msg, "No such file") {
			return nil, notRepo(abs)
		}
		// no git inside WSL: fall back to this system's git on the share
	}
	rn := runner{dir: abs}
	out, _, err := runGitCtx(context.Background(), rn, nil, true, "rev-parse", "--show-toplevel", "--absolute-git-dir")
	if err != nil {
		// Windows git refuses folders owned by another user, such as WSL
		// files, until they are marked safe. Opening one counts as that.
		if safe := safeDirectory(err); safe != "" {
			rn.pre = []string{"-c", "safe.directory=" + safe}
			out, _, err = runGitCtx(context.Background(), rn, nil, true, "rev-parse", "--show-toplevel", "--absolute-git-dir")
		}
	}
	if err != nil {
		return nil, notRepo(abs)
	}
	lines := strings.Split(strings.TrimSpace(string(out)), "\n")
	if len(lines) < 2 {
		return nil, fmt.Errorf("unexpected rev-parse output: %q", out)
	}
	rn.dir = filepath.FromSlash(lines[0])
	return &Repo{root: rn.dir, gitDir: filepath.FromSlash(lines[1]), run: rn}, nil
}

func notRepo(abs string) error {
	if st, err := os.Stat(abs); err != nil || !st.IsDir() {
		return fmt.Errorf("folder not found: %s", abs)
	}
	return fmt.Errorf("%s is not a git repository", abs)
}

// safeDirectory returns the safe.directory value git suggests in a
// "dubious ownership" error, or "".
func safeDirectory(err error) string {
	var ge *GitError
	if !errors.As(err, &ge) || !strings.Contains(ge.Msg, "dubious ownership") {
		return ""
	}
	_, rest, ok := strings.Cut(ge.Msg, "safe.directory ")
	if !ok {
		return ""
	}
	return strings.Trim(strings.TrimSpace(strings.SplitN(rest, "\n", 2)[0]), "'\"")
}

// read runs a read-only git command and returns stdout.
func (r *Repo) read(args ...string) ([]byte, error) {
	out, _, err := runGitCtx(context.Background(), r.run, nil, true, args...)
	return out, err
}

// write runs a command that changes the repository and returns stdout+stderr.
func (r *Repo) write(stdin []byte, args ...string) (string, error) {
	out, errb, err := runGitCtx(context.Background(), r.run, stdin, false, args...)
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
	out, errb, err := runGitCtx(ctx, r.run, nil, false, args...)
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

// hostPath turns a path git printed into one this OS can open.
func (r *Repo) hostPath(p string) string { return r.run.hostPath(p) }

// gitPath turns a path from the UI into one git understands.
func (r *Repo) gitPath(p string) string { return r.run.gitPath(p) }

func (rn runner) hostPath(p string) string {
	if rn.distro == "" {
		return filepath.FromSlash(p)
	}
	if strings.HasPrefix(p, "/") {
		return rn.prefix + strings.ReplaceAll(p, "/", `\`)
	}
	return p
}

func (rn runner) gitPath(p string) string {
	if rn.distro == "" {
		return p
	}
	if d, linux, _, ok := parseWSLPath(p); ok && strings.EqualFold(d, rn.distro) {
		return linux
	}
	return p
}
