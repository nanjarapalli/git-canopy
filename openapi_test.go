package main

import (
	"encoding/base64"
	"encoding/json"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestSpecJSON(t *testing.T) {
	src := `openapi: 3.0.3
info: {title: Pets, version: 1.0}
x-defaults: &d
  type: string
paths:
  /pets/{id}:
    get:
      responses:
        200:
          description: ok
        "404": {description: none}
      parameters:
        - name: id
          in: path
          required: true
          schema:
            <<: *d
            format: uuid
`
	doc, kind, err := specJSON([]byte(src))
	if err != nil || kind != "OpenAPI 3.0.3" {
		t.Fatalf("%s %v", kind, err)
	}
	s := string(doc)
	// key order kept, number keys become strings, merge keys expanded
	if !strings.Contains(s, `"responses":{"200":{"description":"ok"},"404":`) ||
		!strings.Contains(s, `"schema":{"type":"string","format":"uuid"}`) ||
		!strings.Contains(s, `"required":true`) || !strings.Contains(s, `"version":1`) {
		t.Fatal(s)
	}
	var v any
	if json.Unmarshal(doc, &v) != nil {
		t.Fatal("not JSON:", s)
	}

	if _, kind, _ := specJSON([]byte("name: x\nversion: 2\n")); kind != "" {
		t.Fatal("not a spec, got", kind)
	}
	if doc, kind, _ := specJSON([]byte(`{"swagger": "2.0", "paths": {}}`)); kind != "Swagger 2.0" || string(doc) != `{"swagger":"2.0","paths":{}}` {
		t.Fatal(kind, string(doc))
	}

	// a billion laughs stops at the node limit
	bomb := "openapi: 3.0.0\na: &a [x,x,x,x,x,x,x,x,x,x]\n"
	prev := "a"
	for _, n := range []string{"b", "c", "d", "e", "f", "g", "h"} {
		bomb += n + ": &" + n + " [*" + prev + ",*" + prev + ",*" + prev + ",*" + prev + ",*" + prev + ",*" + prev + ",*" + prev + ",*" + prev + ",*" + prev + ",*" + prev + "]\n"
		prev = n
	}
	if _, _, err := specJSON([]byte(bomb)); err == nil {
		t.Fatal("alias bomb accepted")
	}
}

func TestLintText(t *testing.T) {
	for _, c := range []struct {
		path, text string
		line       int // 0: no problem
	}{
		{"a.json", "{\n  \"a\": 1,\n  \"b\": 2\n}", 0},
		{"a.json", "{\n  \"a\": 1\n  \"b\": 2\n}", 3},
		{"a.json", "{\n  \"a\": 1,\n}", 3},
		{"tsconfig.json", "{\n  // comment\n  \"a\": 1,\n}", 0},
		{"a.yaml", "a: 1\nb:\n  - x\n  - y\n", 0},
		{"a.yml", "a: 1\nb: [x, y\nc: 2\n", 2},
		{"k8s.yaml", "a: 1\n---\nb: 2\n---\nc: : d\n", 5},
		{"chart/templates/x.yaml", "a: {{ .Values.x }}\n", 0},
		{"a.txt", "{{{", 0},
	} {
		msg, line, _ := lintText(c.path, []byte(c.text))
		if (msg == "") != (c.line == 0) || line != c.line {
			t.Errorf("%s %q: %q line %d, want line %d", c.path, c.text, msg, line, c.line)
		}
	}
}

func TestImage(t *testing.T) {
	s, git := testRepo(t)
	root := git("rev-parse", "--show-toplevel")
	png := []byte("\x89PNG\r\n\x1a\nfake")
	os.WriteFile(filepath.Join(root, "a.png"), png, 0o644)
	git("add", "a.png")
	git("commit", "-q", "-m", "img")
	r := call(t, s, "GET", "/api/image?rev=HEAD&path=a.png", nil)
	if r["url"] != "data:image/png;base64,"+base64.StdEncoding.EncodeToString(png) {
		t.Fatal(r)
	}
	if r := call(t, s, "GET", "/api/image?rev=HEAD%5E&path=a.png", nil); r["missing"] != true {
		t.Fatal("old version:", r)
	}
	if _, err := s.image(httptest.NewRequest("GET", "/api/image?path=f.txt", nil)); err == nil {
		t.Fatal("served a text file")
	}
}
