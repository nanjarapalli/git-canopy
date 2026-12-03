package main

import (
	"encoding/json"
	"errors"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync"
)

// Commit message templates. canopy's own are shared by all repositories
// and kept next to the recent list; git's commit.template is shown too.

type msgTemplate struct {
	Name string `json:"name"`
	Text string `json:"text"`
}

var templatesMu sync.Mutex

func templatesFile() string {
	if f := recentFile(); f != "" {
		return filepath.Join(filepath.Dir(f), "templates.json")
	}
	return ""
}

func loadTemplates() []msgTemplate {
	list := []msgTemplate{}
	if f := templatesFile(); f != "" {
		if b, err := os.ReadFile(f); err == nil {
			_ = json.Unmarshal(b, &list)
		}
	}
	return list
}

// templates lists the saved templates and git's commit.template, if set.
func (s *server) templates(r *http.Request) (any, error) {
	res := map[string]any{"saved": loadTemplates()}
	repo := s.cur()
	if o, err := repo.read("config", "--path", "--get", "commit.template"); err == nil {
		p := strings.TrimSpace(text(o))
		if p != "" && !filepath.IsAbs(p) && !strings.HasPrefix(p, "/") {
			p = filepath.ToSlash(filepath.Join(repo.root, p))
		}
		if b, err := os.ReadFile(repo.hostPath(p)); err == nil {
			res["git"] = msgTemplate{Name: filepath.Base(p), Text: text(b)}
		}
	}
	return res, nil
}

// saveTemplate adds, replaces (same name) or deletes a saved template.
func (s *server) saveTemplate(r *http.Request) (any, error) {
	var req struct {
		Name   string `json:"name"`
		Text   string `json:"text"`
		Delete bool   `json:"delete"`
	}
	if err := decode(r, &req); err != nil {
		return nil, err
	}
	req.Name = strings.TrimSpace(req.Name)
	if req.Name == "" {
		return nil, errors.New("a template needs a name")
	}
	if !req.Delete && strings.TrimSpace(req.Text) == "" {
		return nil, errors.New("the template is empty")
	}
	templatesMu.Lock()
	defer templatesMu.Unlock()
	f := templatesFile()
	if f == "" {
		return nil, errors.New("no folder to save templates in")
	}
	list := []msgTemplate{}
	for _, t := range loadTemplates() {
		if t.Name != req.Name {
			list = append(list, t)
		}
	}
	if !req.Delete {
		list = append(list, msgTemplate{Name: req.Name, Text: req.Text})
	}
	b, _ := json.MarshalIndent(list, "", "  ")
	if err := os.MkdirAll(filepath.Dir(f), 0o755); err != nil {
		return nil, err
	}
	return list, os.WriteFile(f, b, 0o644)
}

// messages returns the last commit messages on HEAD, newest first, and
// whether HEAD is already on a remote (amending it then needs a force-push).
func (s *server) messages(r *http.Request) (any, error) {
	repo := s.cur()
	list := []map[string]string{}
	if !repo.hasHead() {
		return map[string]any{"messages": list}, nil
	}
	out, err := repo.read("log", "-10", "-z", "--format=%h%x1f%B", "HEAD", "--")
	if err != nil {
		return nil, err
	}
	for _, rec := range strings.Split(text(out), "\x00") {
		h, msg, ok := strings.Cut(strings.TrimLeft(rec, "\n"), "\x1f")
		if ok {
			list = append(list, map[string]string{"hash": h, "message": strings.TrimRight(msg, "\n")})
		}
	}
	pushed := false
	if o, err := repo.read("branch", "-r", "--contains", "HEAD"); err == nil {
		pushed = strings.TrimSpace(string(o)) != ""
	}
	return map[string]any{"messages": list, "pushed": pushed}, nil
}
