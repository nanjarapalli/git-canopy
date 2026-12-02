package main

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"time"
)

const cloneTimeout = 30 * time.Minute

type remoteInfo struct {
	Name     string `json:"name"`
	URL      string `json:"url"`
	PushURL  string `json:"pushUrl,omitempty"`
	Platform string `json:"platform"`      // github, gitlab, bitbucket, azure, codeberg, local, other
	Web      string `json:"web,omitempty"` // https://host/owner/repo
}

var scpLike = regexp.MustCompile(`^(?:[\w.-]+@)?([\w.-]+):(.+)$`)

// describeRemote works out the hosting platform and web address of a
// remote URL (https, ssh, scp-like git@host:path, or a local path).
func describeRemote(raw string) (platform, web string) {
	host, p := "", ""
	switch {
	case strings.HasPrefix(raw, "file://") || strings.HasPrefix(raw, "/") || strings.HasPrefix(raw, ".") ||
		filepath.IsAbs(raw) || isWSLPath(raw):
		return "local", ""
	case strings.Contains(raw, "://"):
		u, err := url.Parse(raw)
		if err != nil {
			return "other", ""
		}
		host, p = u.Hostname(), u.Path
	default:
		m := scpLike.FindStringSubmatch(raw)
		if m == nil {
			return "local", ""
		}
		host, p = m[1], m[2]
	}
	p = strings.TrimSuffix(strings.Trim(p, "/"), ".git")
	h := strings.ToLower(host)
	switch {
	case h == "github.com" || strings.HasSuffix(h, ".github.com"):
		platform = "github"
	case strings.Contains(h, "gitlab"):
		platform = "gitlab"
	case strings.Contains(h, "bitbucket"):
		platform = "bitbucket"
	case strings.Contains(h, "dev.azure.com") || strings.Contains(h, "visualstudio.com"):
		platform = "azure"
		p = strings.TrimPrefix(p, "v3/") // ssh form: v3/org/project/repo
		if parts := strings.Split(p, "/"); len(parts) == 3 && !strings.Contains(p, "_git") {
			p = parts[0] + "/" + parts[1] + "/_git/" + parts[2]
		}
		if strings.HasPrefix(h, "ssh.") {
			host = "dev.azure.com"
		}
	case strings.Contains(h, "codeberg"):
		platform = "codeberg"
	default:
		platform = "other"
	}
	if host != "" && p != "" {
		web = "https://" + host + "/" + p
	}
	return platform, web
}

func (s *server) remotes(r *http.Request) (any, error) {
	repo := s.cur()
	out, err := repo.read("remote", "-v")
	if err != nil {
		return nil, err
	}
	list := []*remoteInfo{}
	byName := map[string]*remoteInfo{}
	for _, line := range strings.Split(strings.TrimSpace(text(out)), "\n") {
		f := strings.Fields(line)
		if len(f) < 3 {
			continue
		}
		ri := byName[f[0]]
		if ri == nil {
			ri = &remoteInfo{Name: f[0]}
			byName[f[0]] = ri
			list = append(list, ri)
		}
		if f[2] == "(push)" {
			if f[1] != ri.URL {
				ri.PushURL = f[1]
			}
		} else {
			ri.URL = f[1]
			ri.Platform, ri.Web = describeRemote(f[1])
		}
	}
	return list, nil
}

// remoteEdit adds, removes, renames a remote or changes its URL.
func (s *server) remoteEdit(r *http.Request) (any, error) {
	var req struct {
		Action  string `json:"action"`
		Name    string `json:"name"`
		NewName string `json:"newName"`
		URL     string `json:"url"`
	}
	if err := decode(r, &req); err != nil {
		return nil, err
	}
	name, err := rev(req.Name)
	if err != nil {
		return nil, err
	}
	checkURL := func() error {
		if strings.TrimSpace(req.URL) == "" || strings.HasPrefix(req.URL, "-") {
			return errors.New("enter the remote's URL")
		}
		return nil
	}
	var args []string
	switch req.Action {
	case "add":
		if err := checkURL(); err != nil {
			return nil, err
		}
		args = []string{"remote", "add", "--", name, strings.TrimSpace(req.URL)}
	case "remove":
		args = []string{"remote", "remove", name}
	case "rename":
		nn, err := rev(req.NewName)
		if err != nil {
			return nil, err
		}
		args = []string{"remote", "rename", name, nn}
	case "seturl":
		if err := checkURL(); err != nil {
			return nil, err
		}
		args = []string{"remote", "set-url", "--", name, strings.TrimSpace(req.URL)}
	default:
		return nil, fmt.Errorf("unknown action %q", req.Action)
	}
	_, err = s.cur().write(nil, args...)
	return nil, err
}

// cloneDir is where repositories opened from a URL are kept.
func cloneDir() string {
	base, err := os.UserCacheDir()
	if err != nil {
		base = os.TempDir()
	}
	return filepath.Join(base, "canopy", "clones")
}

var unsafeName = regexp.MustCompile(`[^A-Za-z0-9._-]+`)

// clone opens a repository from a URL: it is cloned (files fetched on
// demand) into canopy's cache, or fetched again if already there.
func (s *server) clone(r *http.Request) (any, error) {
	var req struct {
		URL string `json:"url"`
	}
	if err := decode(r, &req); err != nil {
		return nil, err
	}
	raw := strings.TrimSpace(req.URL)
	if raw == "" || strings.HasPrefix(raw, "-") || strings.ContainsAny(raw, "\x00\n\r ") {
		return nil, errors.New("enter a repository URL, e.g. https://github.com/owner/repo")
	}
	platform, web := describeRemote(raw)
	if platform == "local" {
		return nil, errors.New("that is a folder, not a URL; open it from the folder list")
	}
	key := strings.TrimPrefix(web, "https://")
	if key == "" {
		key = raw
	}
	// cache/<host>/<owner>/<repo>, so the folder (and the name shown) is the repo's own
	parts := []string{cloneDir()}
	for _, seg := range strings.Split(key, "/") {
		if seg = unsafeName.ReplaceAllString(seg, "_"); seg != "" && seg != "." && seg != ".." {
			parts = append(parts, seg)
		}
	}
	dest := filepath.Join(parts...)
	ctx, cancel := context.WithTimeout(context.Background(), cloneTimeout)
	defer cancel()
	if _, err := os.Stat(filepath.Join(dest, ".git")); err == nil {
		if _, _, err := runGitCtx(ctx, runner{dir: dest}, nil, false, "fetch", "--all", "--prune", "--tags", "--quiet"); err != nil {
			return nil, err
		}
	} else {
		if err := os.MkdirAll(filepath.Dir(dest), 0o755); err != nil {
			return nil, err
		}
		// a pasted URL must not run commands (ext::) or read local files
		safe := runner{dir: filepath.Dir(dest), pre: []string{"-c", "protocol.ext.allow=never", "-c", "protocol.file.allow=never"}}
		_, _, err := runGitCtx(ctx, safe, nil, false, "clone", "--quiet", "--filter=blob:none", "--", raw, dest)
		if err != nil {
			_ = os.RemoveAll(dest)
			return nil, err
		}
	}
	repo, err := openRepo(dest)
	if err != nil {
		return nil, err
	}
	s.repo.Store(repo)
	addRecent(repo.root)
	return map[string]string{"root": repo.root}, nil
}

// dropClone deletes the cached copy that is open now and leaves canopy
// without a repository.
func (s *server) dropClone(r *http.Request) (any, error) {
	root := s.cur().root
	if !isCachedClone(root) {
		return nil, errors.New("this repository is not a cached copy")
	}
	s.repo.Store(nil)
	return nil, os.RemoveAll(root)
}

func isCachedClone(root string) bool {
	rel, err := filepath.Rel(cloneDir(), root)
	return err == nil && !strings.HasPrefix(rel, "..") && rel != "."
}
