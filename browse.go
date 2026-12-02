package main

import (
	"bytes"
	"errors"
	"net/http"
	"strconv"
	"strings"
)

// tree lists every file in a commit.
func (s *server) tree(r *http.Request) (any, error) {
	h, err := rev(r.URL.Query().Get("h"))
	if err != nil {
		return nil, err
	}
	out, err := s.cur().read("ls-tree", "-r", "-z", "--full-tree", "--name-only", h)
	if err != nil {
		return nil, err
	}
	paths := []string{}
	for _, p := range strings.Split(text(out), "\x00") {
		if p != "" {
			paths = append(paths, p)
		}
	}
	return paths, nil
}

// blob returns a file's content at a commit.
func (s *server) blob(r *http.Request) (any, error) {
	q := r.URL.Query()
	h, err := rev(q.Get("h"))
	if err != nil {
		return nil, err
	}
	path := q.Get("path")
	if path == "" || strings.ContainsRune(path, 0) {
		return nil, errors.New("path is required")
	}
	spec := h + ":" + path
	size, err := s.cur().read("cat-file", "-s", spec)
	if err != nil {
		return nil, err
	}
	n, _ := strconv.Atoi(strings.TrimSpace(string(size)))
	if n > maxDiffBytes {
		return map[string]any{"tooLarge": true, "size": n}, nil
	}
	out, err := s.cur().read("cat-file", "blob", spec)
	if err != nil {
		return nil, err
	}
	probe := out
	if len(probe) > 8000 {
		probe = probe[:8000]
	}
	if bytes.IndexByte(probe, 0) >= 0 {
		return map[string]any{"binary": true, "size": n}, nil
	}
	return map[string]any{"content": text(out), "size": n}, nil
}

type blameCommit struct {
	Author  string `json:"author"`
	Time    int64  `json:"time"`
	Summary string `json:"summary"`
}

type blameLine struct {
	C string `json:"c"` // commit hash
	T string `json:"t"` // line text
}

// blame runs git blame at a commit, or on the working tree file when h is
// empty (uncommitted lines get the all-zero hash).
func (s *server) blame(r *http.Request) (any, error) {
	q := r.URL.Query()
	path := q.Get("path")
	if path == "" || strings.ContainsRune(path, 0) {
		return nil, errors.New("path is required")
	}
	args := []string{"blame", "--porcelain"}
	if h := q.Get("h"); h != "" {
		h, err := rev(h)
		if err != nil {
			return nil, err
		}
		args = append(args, h)
	}
	out, err := s.cur().read(append(args, "--", path)...)
	if err != nil {
		return nil, err
	}
	commits := map[string]*blameCommit{}
	lines := []blameLine{}
	var cur string
	for _, l := range strings.Split(text(out), "\n") {
		if strings.HasPrefix(l, "\t") {
			lines = append(lines, blameLine{C: cur, T: l[1:]})
			continue
		}
		key, val, _ := strings.Cut(l, " ")
		if isHash(key) {
			cur = key
			if commits[cur] == nil {
				commits[cur] = &blameCommit{}
			}
			continue
		}
		c := commits[cur]
		if c == nil {
			continue
		}
		switch key {
		case "author":
			c.Author = val
		case "author-time":
			c.Time, _ = strconv.ParseInt(val, 10, 64)
		case "summary":
			c.Summary = val
		}
	}
	return map[string]any{"commits": commits, "lines": lines}, nil
}

func isHash(s string) bool {
	if len(s) != 40 && len(s) != 64 {
		return false
	}
	for _, c := range s {
		if !(c >= '0' && c <= '9' || c >= 'a' && c <= 'f') {
			return false
		}
	}
	return true
}
