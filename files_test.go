package main

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestEditFiles(t *testing.T) {
	s, git := testRepo(t)
	root := git("rev-parse", "--show-toplevel")
	os.WriteFile(filepath.Join(root, "new.txt"), []byte("hi\n"), 0o644)
	os.WriteFile(filepath.Join(root, "bin.dat"), []byte("a\x00b"), 0o644)

	paths, err := s.files(nil)
	if err != nil || strings.Join(paths.([]string), " ") != "bin.dat f.txt new.txt" {
		t.Fatalf("files: %v %v", paths, err)
	}

	f := call(t, s, "GET", "/api/file?path=f.txt", nil)
	if f["content"] != "one\nTWO from main\nthree\n" {
		t.Fatalf("read: %v", f)
	}
	v := f["version"].(string)
	if b := call(t, s, "GET", "/api/file?path=bin.dat", nil); b["binary"] != true {
		t.Fatalf("binary: %v", b)
	}

	// save, then a stale save is refused
	r := call(t, s, "POST", "/api/file", map[string]any{"path": "f.txt", "content": "edited\n", "version": v})
	if r["version"] == nil {
		t.Fatalf("save: %v", r)
	}
	if b, _ := os.ReadFile(filepath.Join(root, "f.txt")); string(b) != "edited\n" {
		t.Fatalf("on disk: %q", b)
	}
	if r := call(t, s, "POST", "/api/file", map[string]any{"path": "f.txt", "content": "x", "version": v}); r["changed"] != true {
		t.Fatalf("stale save: %v", r)
	}

	// new file in a new folder; creating it twice fails
	call(t, s, "POST", "/api/file", map[string]any{"path": "a/b/c.go", "content": "package c\n", "create": true})
	if b, _ := os.ReadFile(filepath.Join(root, "a", "b", "c.go")); string(b) != "package c\n" {
		t.Fatalf("created: %q", b)
	}
	if code := post(s, "/api/file", `{"path":"a/b/c.go","content":"","create":true}`); code == 200 {
		t.Fatal("created twice")
	}

	// never outside the work tree
	os.Symlink(os.TempDir(), filepath.Join(root, "out"))
	for _, p := range []string{"../x.txt", ".git/config", "out/x.txt", "/etc/passwd"} {
		if code := post(s, "/api/file", `{"path":"`+p+`","content":"x","create":true}`); code == 200 {
			t.Fatalf("wrote %s", p)
		}
	}
}

func TestOpenInBrowserRefuses(t *testing.T) {
	s, git := testRepo(t)
	root := git("rev-parse", "--show-toplevel")
	os.WriteFile(filepath.Join(root, "run.sh"), []byte("echo hi\n"), 0o755)
	os.Symlink(filepath.Join(os.TempDir(), "x.html"), filepath.Join(root, "link.html"))
	for _, p := range []string{"run.sh", "f.txt", "../x.html", "/etc/x.html", ".git/x.html", "link.html", "missing.html"} {
		if code := post(s, "/api/openfile", `{"path":"`+p+`"}`); code == 200 {
			t.Fatalf("opened %s", p)
		}
	}
}
