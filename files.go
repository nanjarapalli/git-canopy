package main

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"sort"
	"strings"
)

// The editor: list, read and save files in the work tree.

const maxEditBytes = 2 << 20

// files lists the work tree's files: tracked ones and new ones git doesn't ignore.
func (s *server) files(r *http.Request) (any, error) {
	out, err := s.cur().read("ls-files", "-z", "--cached", "--others", "--exclude-standard")
	if err != nil {
		return nil, err
	}
	seen := map[string]bool{}
	paths := []string{}
	for _, p := range strings.Split(text(out), "\x00") {
		if p != "" && !seen[p] {
			seen[p] = true
			paths = append(paths, p)
		}
	}
	sort.Strings(paths)
	return paths, nil
}

// editPath is inRepo for the editor: it also refuses the .git folder and
// anything reached through a symbolic link.
func (r *Repo) editPath(p string) (string, error) {
	if strings.HasPrefix(p, "/") || strings.HasPrefix(p, `\`) || filepath.IsAbs(p) || filepath.VolumeName(p) != "" {
		return "", fmt.Errorf("path outside the repository: %s", p)
	}
	full, err := r.inRepo(p)
	if err != nil {
		return "", err
	}
	for _, part := range strings.Split(filepath.ToSlash(p), "/") {
		if strings.EqualFold(part, ".git") {
			return "", errors.New("files in .git can't be edited")
		}
	}
	root, err := filepath.EvalSymlinks(r.root)
	if err != nil {
		return "", err
	}
	// the nearest folder that exists must be inside the repository
	dir := filepath.Dir(full)
	for {
		if _, err := os.Lstat(dir); err == nil {
			break
		}
		dir = filepath.Dir(dir)
	}
	real, err := filepath.EvalSymlinks(dir)
	if err != nil {
		return "", err
	}
	if rel, err := filepath.Rel(root, real); err != nil || rel == ".." || strings.HasPrefix(rel, ".."+string(filepath.Separator)) {
		return "", fmt.Errorf("path outside the repository: %s", p)
	}
	if st, err := os.Lstat(full); err == nil && st.Mode()&os.ModeSymlink != 0 {
		return "", errors.New("this is a symbolic link; open the file it points to")
	}
	return full, nil
}

func fileVersion(b []byte) string {
	h := sha256.Sum256(b)
	return hex.EncodeToString(h[:12])
}

// readFile returns a work tree file for the editor.
func (s *server) readFile(r *http.Request) (any, error) {
	full, err := s.cur().editPath(r.URL.Query().Get("path"))
	if err != nil {
		return nil, err
	}
	st, err := os.Stat(full)
	if err != nil {
		if os.IsNotExist(err) {
			return map[string]any{"missing": true}, nil
		}
		return nil, err
	}
	if st.IsDir() {
		return nil, errors.New("this is a folder")
	}
	if st.Size() > maxEditBytes {
		return map[string]any{"tooLarge": true, "size": st.Size()}, nil
	}
	b, err := os.ReadFile(full)
	if err != nil {
		return nil, err
	}
	probe := b
	if len(probe) > 8000 {
		probe = probe[:8000]
	}
	if bytes.IndexByte(probe, 0) >= 0 {
		return map[string]any{"binary": true, "size": len(b)}, nil
	}
	return map[string]any{"content": text(b), "version": fileVersion(b), "size": len(b)}, nil
}

// saveFile writes a file. Version is what the editor loaded: if the file
// changed on disk since, nothing is written unless force is set.
func (s *server) saveFile(r *http.Request) (any, error) {
	var req struct {
		Path    string `json:"path"`
		Content string `json:"content"`
		Version string `json:"version"`
		Create  bool   `json:"create"`
		Force   bool   `json:"force"`
	}
	if err := decode(r, &req); err != nil {
		return nil, err
	}
	full, err := s.cur().editPath(req.Path)
	if err != nil {
		return nil, err
	}
	mode := os.FileMode(0o644)
	old, err := os.ReadFile(full)
	switch {
	case err == nil && req.Create:
		return nil, fmt.Errorf("%s already exists", req.Path)
	case err == nil:
		if st, err := os.Stat(full); err == nil {
			mode = st.Mode().Perm()
		}
		if !req.Force && req.Version != "" && fileVersion(old) != req.Version {
			return map[string]any{"changed": true}, nil
		}
	case os.IsNotExist(err):
		if !req.Create && !req.Force {
			return map[string]any{"changed": true, "missing": true}, nil
		}
		if err := os.MkdirAll(filepath.Dir(full), 0o755); err != nil {
			return nil, err
		}
	default:
		return nil, err
	}
	// write next to the file, then rename: a failed save never leaves half a file
	tmp, err := os.CreateTemp(filepath.Dir(full), ".canopy-*")
	if err != nil {
		return nil, err
	}
	_, werr := tmp.WriteString(req.Content)
	cerr := tmp.Close()
	if werr == nil {
		werr = cerr
	}
	if werr == nil {
		werr = os.Chmod(tmp.Name(), mode)
	}
	if werr == nil {
		werr = os.Rename(tmp.Name(), full)
	}
	if werr != nil {
		os.Remove(tmp.Name())
		return nil, werr
	}
	return map[string]any{"version": fileVersion([]byte(req.Content))}, nil
}

// openInBrowser opens an HTML file of the work tree in the default browser,
// from disk, so the page loads its own styles and images. Only .html and
// .htm: the system opener would run other kinds of files.
func (s *server) openInBrowser(r *http.Request) (any, error) {
	var req struct {
		Path string `json:"path"`
	}
	if err := decode(r, &req); err != nil {
		return nil, err
	}
	if !isHTML(req.Path) {
		return nil, errors.New("only .html and .htm files open in the browser")
	}
	full, err := s.cur().editPath(req.Path)
	if err != nil {
		return nil, err
	}
	if fi, err := os.Lstat(full); err != nil || !fi.Mode().IsRegular() {
		return nil, fmt.Errorf("%s is not a file in the work tree", req.Path)
	}
	if !openFile(full) {
		return nil, errors.New("could not open a browser")
	}
	return nil, nil
}

func isHTML(p string) bool {
	ext := strings.ToLower(filepath.Ext(p))
	return ext == ".html" || ext == ".htm"
}
