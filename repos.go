package main

import (
	"encoding/json"
	"errors"
	"net/http"
	"os"
	"path/filepath"
	"runtime"
	"sort"
	"strings"
	"sync"
)

const maxRecent = 15

var recentMu sync.Mutex

func recentFile() string {
	dir, err := os.UserConfigDir()
	if err != nil {
		return ""
	}
	return filepath.Join(dir, "canopy", "recent.json")
}

func loadRecent() []string {
	var list []string
	if f := recentFile(); f != "" {
		if b, err := os.ReadFile(f); err == nil {
			_ = json.Unmarshal(b, &list)
		}
	}
	return list
}

// addRecent moves root to the front of the recent repositories list.
func addRecent(root string) {
	recentMu.Lock()
	defer recentMu.Unlock()
	f := recentFile()
	if f == "" {
		return
	}
	list := []string{root}
	for _, p := range loadRecent() {
		if !strings.EqualFold(p, root) && len(list) < maxRecent {
			list = append(list, p)
		}
	}
	b, _ := json.MarshalIndent(list, "", "  ")
	if os.MkdirAll(filepath.Dir(f), 0o755) == nil {
		_ = os.WriteFile(f, b, 0o644)
	}
}

func isRepoDir(p string) bool {
	_, err := os.Stat(filepath.Join(p, ".git"))
	return err == nil
}

// recent lists recently opened repositories that still exist.
func (s *server) recent(r *http.Request) (any, error) {
	out := []map[string]string{}
	for _, p := range loadRecent() {
		if isRepoDir(p) {
			out = append(out, map[string]string{"path": p, "name": filepath.Base(p)})
		}
	}
	return out, nil
}

type dirEntry struct {
	Name string `json:"name"`
	Path string `json:"path"`
	Repo bool   `json:"repo"`
}

// dirs lists the sub-folders of a folder, for choosing a repository in the
// browser. Hidden folders are left out.
func (s *server) dirs(r *http.Request) (any, error) {
	home, _ := os.UserHomeDir()
	p := r.URL.Query().Get("path")
	if p == "" {
		p = home
	}
	p = filepath.Clean(p)
	if runtime.GOOS == "windows" && len(p) == 2 && p[1] == ':' {
		p += `\`
	}
	entries, err := os.ReadDir(p)
	if err != nil {
		return nil, err
	}
	dirs := []dirEntry{}
	for _, e := range entries {
		name := e.Name()
		if strings.HasPrefix(name, ".") || strings.HasPrefix(name, "$") {
			continue
		}
		full := filepath.Join(p, name)
		if isHidden(full) {
			continue
		}
		if !e.IsDir() {
			if e.Type()&os.ModeSymlink == 0 {
				continue
			}
			if st, err := os.Stat(full); err != nil || !st.IsDir() {
				continue
			}
		}
		dirs = append(dirs, dirEntry{Name: name, Path: full, Repo: isRepoDir(full)})
	}
	sort.Slice(dirs, func(i, j int) bool { return strings.ToLower(dirs[i].Name) < strings.ToLower(dirs[j].Name) })
	parent := filepath.Dir(p)
	if parent == p {
		parent = ""
	}
	roots := []string{}
	if runtime.GOOS == "windows" {
		for c := 'A'; c <= 'Z'; c++ {
			d := string(c) + `:\`
			if _, err := os.Stat(d); err == nil {
				roots = append(roots, d)
			}
		}
		roots = append(roots, wslDistros()...)
	} else {
		roots = append(roots, "/")
	}
	return map[string]any{
		"path": p, "parent": parent, "home": home, "roots": roots,
		"isRepo": isRepoDir(p), "sep": string(filepath.Separator), "dirs": dirs,
	}, nil
}

// open switches canopy to another repository.
func (s *server) open(r *http.Request) (any, error) {
	var req struct {
		Path string `json:"path"`
	}
	if err := decode(r, &req); err != nil {
		return nil, err
	}
	p := strings.TrimSpace(strings.Trim(strings.TrimSpace(req.Path), `"`))
	if p == "" {
		return nil, errors.New("enter the folder of a git repository")
	}
	if strings.HasPrefix(p, "~") {
		home, _ := os.UserHomeDir()
		p = filepath.Join(home, p[1:])
	}
	repo, err := openRepo(p)
	if err != nil {
		return nil, err
	}
	s.repo.Store(repo)
	addRecent(repo.root)
	return map[string]string{"root": repo.root}, nil
}
