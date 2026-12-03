package main

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"errors"
	"io"
	"math"
	"net/http"
	"os"
	"path"
	"regexp"
	"strconv"
	"strings"

	"go.yaml.in/yaml/v3"
)

// OpenAPI and Swagger files: read at any version and handed to the browser
// as JSON, in the file's own key order, for the viewer and the API changes.

const (
	maxSpecBytes = 8 << 20
	maxSpecNodes = 2_000_000 // also stops alias bombs
)

// specJSON turns YAML or JSON text into JSON. kind is "" when the text is
// not an OpenAPI or Swagger document.
func specJSON(b []byte) (json.RawMessage, string, error) {
	var root yaml.Node
	if err := yaml.Unmarshal(b, &root); err != nil {
		return nil, "", err
	}
	if root.Kind != yaml.DocumentNode || len(root.Content) == 0 || root.Content[0].Kind != yaml.MappingNode {
		return nil, "", nil
	}
	top := root.Content[0]
	kind := ""
	for i := 0; i+1 < len(top.Content); i += 2 {
		switch top.Content[i].Value {
		case "openapi":
			kind = "OpenAPI " + top.Content[i+1].Value
		case "swagger":
			kind = "Swagger " + top.Content[i+1].Value
		}
	}
	if kind == "" {
		return nil, "", nil
	}
	var buf bytes.Buffer
	budget := maxSpecNodes
	if err := writeYAMLJSON(&buf, top, &budget, 0); err != nil {
		return nil, "", err
	}
	return buf.Bytes(), kind, nil
}

func writeYAMLJSON(w *bytes.Buffer, n *yaml.Node, budget *int, depth int) error {
	if *budget--; *budget < 0 || depth > 300 {
		return errors.New("the spec is too large or too deeply nested")
	}
	switch n.Kind {
	case yaml.AliasNode:
		return writeYAMLJSON(w, n.Alias, budget, depth+1)
	case yaml.DocumentNode:
		if len(n.Content) == 0 {
			w.WriteString("null")
			return nil
		}
		return writeYAMLJSON(w, n.Content[0], budget, depth+1)
	case yaml.SequenceNode:
		w.WriteByte('[')
		for i, c := range n.Content {
			if i > 0 {
				w.WriteByte(',')
			}
			if err := writeYAMLJSON(w, c, budget, depth+1); err != nil {
				return err
			}
		}
		w.WriteByte(']')
	case yaml.MappingNode:
		w.WriteByte('{')
		first := true
		var pairs func(m *yaml.Node, d int) error
		pairs = func(m *yaml.Node, d int) error {
			for i := 0; i+1 < len(m.Content); i += 2 {
				k, v := m.Content[i], m.Content[i+1]
				if k.Tag == "!!merge" { // << : *defaults
					for v.Kind == yaml.AliasNode {
						v = v.Alias
					}
					srcs := []*yaml.Node{v}
					if v.Kind == yaml.SequenceNode {
						srcs = v.Content
					}
					for _, src := range srcs {
						for src.Kind == yaml.AliasNode {
							src = src.Alias
						}
						if src.Kind == yaml.MappingNode && d < 20 {
							if err := pairs(src, d+1); err != nil {
								return err
							}
						}
					}
					continue
				}
				if !first {
					w.WriteByte(',')
				}
				first = false
				kb, _ := json.Marshal(k.Value)
				w.Write(kb)
				w.WriteByte(':')
				if err := writeYAMLJSON(w, v, budget, depth+1); err != nil {
					return err
				}
			}
			return nil
		}
		if err := pairs(n, 0); err != nil {
			return err
		}
		w.WriteByte('}')
	case yaml.ScalarNode:
		switch n.ShortTag() {
		case "!!null":
			w.WriteString("null")
			return nil
		case "!!bool":
			var b bool
			if n.Decode(&b) == nil {
				w.WriteString(strconv.FormatBool(b))
				return nil
			}
		case "!!int", "!!float":
			var f float64
			if n.Decode(&f) == nil && !math.IsInf(f, 0) && !math.IsNaN(f) {
				b, _ := json.Marshal(f)
				w.Write(b)
				return nil
			}
		}
		b, _ := json.Marshal(n.Value)
		w.Write(b)
	}
	return nil
}

// readAt reads path at rev: "" the work tree, ":" the index, else a commit.
func (r *Repo) readAt(at, p string) (b []byte, missing bool, err error) {
	if p == "" || strings.ContainsRune(p, 0) {
		return nil, false, errors.New("path is required")
	}
	if at == "" {
		full, err := r.editPath(p)
		if err != nil {
			return nil, false, err
		}
		fi, err := os.Stat(full)
		if err != nil {
			return nil, true, nil
		}
		if fi.Size() > maxSpecBytes {
			return nil, false, errors.New("the file is too large to check")
		}
		b, err = os.ReadFile(full)
		return b, false, err
	}
	obj := ":" + p
	if at != ":" {
		if _, err := rev(at); err != nil {
			return nil, false, err
		}
		obj = at + ":" + p
	}
	size, err := r.read("cat-file", "-s", obj)
	if err != nil {
		return nil, true, nil
	}
	if n, _ := strconv.Atoi(strings.TrimSpace(string(size))); n > maxSpecBytes {
		return nil, false, errors.New("the file is too large to check")
	}
	b, err = r.read("cat-file", "blob", obj)
	return b, false, err
}

// spec returns path at rev as JSON when it is an OpenAPI or Swagger document.
func (s *server) spec(r *http.Request) (any, error) {
	q := r.URL.Query()
	b, missing, err := s.cur().readAt(q.Get("rev"), q.Get("path"))
	if err != nil || missing {
		return map[string]any{"missing": missing}, err
	}
	return specResult(b)
}

// specText is spec for text the editor hasn't saved yet.
func (s *server) specText(r *http.Request) (any, error) {
	var req struct {
		Text string `json:"text"`
	}
	if err := decode(r, &req); err != nil {
		return nil, err
	}
	if len(req.Text) > maxSpecBytes {
		return nil, errors.New("the spec is too large to show")
	}
	return specResult([]byte(req.Text))
}

func specResult(b []byte) (any, error) {
	doc, kind, err := specJSON(b)
	if err != nil {
		return map[string]any{"error": err.Error()}, nil
	}
	if kind == "" {
		return map[string]any{"notSpec": true}, nil
	}
	return map[string]any{"doc": doc, "kind": kind}, nil
}

// lintBuffer is lint for text the editor hasn't saved yet.
func (s *server) lintBuffer(r *http.Request) (any, error) {
	var req struct {
		Path string `json:"path"`
		Text string `json:"text"`
	}
	if err := decode(r, &req); err != nil {
		return nil, err
	}
	if len(req.Text) > maxSpecBytes {
		return map[string]any{"ok": true}, nil
	}
	if msg, line, col := lintText(req.Path, []byte(req.Text)); msg != "" {
		return map[string]any{"error": msg, "line": line, "col": col}, nil
	}
	return map[string]any{"ok": true}, nil
}

// lint checks that a YAML or JSON file at rev can be read: {ok} or the
// first problem with its line.
func (s *server) lint(r *http.Request) (any, error) {
	q := r.URL.Query()
	p := q.Get("path")
	b, missing, err := s.cur().readAt(q.Get("rev"), p)
	if err != nil || missing {
		return map[string]any{"missing": missing}, err
	}
	if msg, line, col := lintText(p, b); msg != "" {
		return map[string]any{"error": msg, "line": line, "col": col}, nil
	}
	return map[string]any{"ok": true}, nil
}

var yamlLineRE = regexp.MustCompile(`^yaml: (?:line (\d+): )?`)

// lintText returns the first syntax problem in a .json, .yaml or .yml file.
// Files that allow comments (tsconfig, VS Code settings, .jsonc) and YAML
// with template tags ({{ }}) are not checked.
func lintText(p string, b []byte) (string, int, int) {
	name := strings.ToLower(path.Base(p))
	switch ext := path.Ext(name); {
	case ext == ".json":
		if strings.HasPrefix(name, "tsconfig") || strings.HasPrefix(name, "jsconfig") || strings.Contains(p, ".vscode/") ||
			name == "devcontainer.json" || name == ".devcontainer.json" || strings.HasPrefix(name, ".eslintrc") || name == "settings.json" {
			return "", 0, 0
		}
		b = bytes.TrimPrefix(b, []byte("\ufeff"))
		if json.Valid(b) {
			return "", 0, 0
		}
		var v any
		err := json.Unmarshal(b, &v)
		var se *json.SyntaxError
		if errors.As(err, &se) {
			line, col := lineCol(b, int(se.Offset))
			return se.Error(), line, col
		}
		if err != nil {
			return err.Error(), 0, 0
		}
	case ext == ".yaml" || ext == ".yml":
		if bytes.Contains(b, []byte("{{")) {
			return "", 0, 0
		}
		dec := yaml.NewDecoder(bytes.NewReader(b))
		for {
			var n yaml.Node
			err := dec.Decode(&n)
			if err == io.EOF {
				break
			}
			if err != nil {
				msg := err.Error()
				line := 0
				if m := yamlLineRE.FindStringSubmatch(msg); m != nil {
					line, _ = strconv.Atoi(m[1])
					msg = msg[len(m[0]):]
					// the YAML reader counts lines from 0 for errors inside [ ] or { }
					if strings.HasPrefix(msg, "did not find expected") {
						line++
					}
				}
				return msg, line, 0
			}
		}
	}
	return "", 0, 0
}

func lineCol(b []byte, off int) (int, int) {
	off = min(max(off, 0), len(b))
	line := 1 + bytes.Count(b[:off], []byte("\n"))
	return line, off - bytes.LastIndexByte(b[:off], '\n')
}

// image returns a picture at rev as a data URL for an <img>: PNG, JPEG,
// GIF, WebP, BMP, ICO, AVIF or SVG (SVG in an <img> runs no scripts).
func (s *server) image(r *http.Request) (any, error) {
	q := r.URL.Query()
	p := q.Get("path")
	mime := imageType(p)
	if mime == "" {
		return nil, errors.New("not an image")
	}
	b, missing, err := s.cur().readAt(q.Get("rev"), p)
	if err != nil {
		if strings.Contains(err.Error(), "too large") {
			return map[string]any{"tooLarge": true}, nil
		}
		return nil, err
	}
	if missing {
		return map[string]any{"missing": true}, nil
	}
	return map[string]any{"url": "data:" + mime + ";base64," + base64.StdEncoding.EncodeToString(b), "size": len(b)}, nil
}

func imageType(p string) string {
	return map[string]string{
		".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif",
		".webp": "image/webp", ".bmp": "image/bmp", ".ico": "image/x-icon", ".avif": "image/avif",
		".svg": "image/svg+xml",
	}[strings.ToLower(path.Ext(p))]
}
