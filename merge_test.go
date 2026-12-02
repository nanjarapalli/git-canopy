package main

import (
	"bytes"
	"encoding/json"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

// testRepo makes a repository with main and a branch "side" that both
// change line 2 of f.txt, plus a branch "ok" that changes another file.
func testRepo(t *testing.T) (*server, func(args ...string) string) {
	t.Helper()
	if _, err := exec.LookPath("git"); err != nil {
		t.Skip("git not installed")
	}
	dir := t.TempDir()
	git := func(args ...string) string {
		t.Helper()
		out, _, err := runGit(dir, nil, false, args...)
		if err != nil {
			t.Fatalf("git %v: %v", args, err)
		}
		return strings.TrimSpace(string(out))
	}
	write := func(name, body string) { os.WriteFile(filepath.Join(dir, name), []byte(body), 0o644) }
	git("init", "-q", "-b", "main")
	git("config", "user.email", "t@example.com")
	git("config", "user.name", "T")
	write("f.txt", "one\ntwo\nthree\n")
	git("add", ".")
	git("commit", "-q", "-m", "base")
	git("checkout", "-q", "-b", "side")
	write("f.txt", "one\nTWO from side\nthree\n")
	git("commit", "-q", "-am", "side change")
	git("checkout", "-q", "-b", "ok", "main")
	write("g.txt", "new\n")
	git("add", ".")
	git("commit", "-q", "-m", "ok change")
	git("checkout", "-q", "main")
	write("f.txt", "one\nTWO from main\nthree\n")
	git("commit", "-q", "-am", "main change")
	repo, err := openRepo(dir)
	if err != nil {
		t.Fatal(err)
	}
	s := newServer(repo, "tok", "127.0.0.1:1")
	return s, git
}

func call(t *testing.T, s *server, method, url string, body any) map[string]any {
	t.Helper()
	var rd *bytes.Reader
	if body != nil {
		b, _ := json.Marshal(body)
		rd = bytes.NewReader(b)
	} else {
		rd = bytes.NewReader(nil)
	}
	req := httptest.NewRequest(method, url, rd)
	req.Host = "127.0.0.1:1"
	req.Header.Set("X-Canopy-Token", "tok")
	w := httptest.NewRecorder()
	s.ServeHTTP(w, req)
	var out map[string]any
	json.Unmarshal(w.Body.Bytes(), &out)
	if w.Code != 200 {
		t.Fatalf("%s %s: %d %v", method, url, w.Code, out)
	}
	return out
}

func TestMergeCheck(t *testing.T) {
	s, _ := testRepo(t)
	if st := call(t, s, "GET", "/api/mergecheck?target=side", nil)["state"]; st != "conflicts" {
		t.Fatalf("side: %v", st)
	}
	if st := call(t, s, "GET", "/api/mergecheck?target=ok", nil)["state"]; st != "clean" {
		t.Fatalf("ok: %v", st)
	}
}

func TestInteractiveRebase(t *testing.T) {
	s, git := testRepo(t)
	git("checkout", "-q", "ok")
	for _, m := range []string{"two", "three", "four"} {
		os.WriteFile(filepath.Join(s.cur().root, m+".txt"), []byte(m), 0o644)
		git("add", ".")
		git("commit", "-q", "-m", "add "+m)
	}
	plan := call(t, s, "GET", "/api/rebase/plan?onto=main", nil)["commits"].([]any)
	if len(plan) != 4 {
		t.Fatalf("plan has %d commits", len(plan))
	}
	h := func(i int) string { return plan[i].(map[string]any)["h"].(string) }
	call(t, s, "POST", "/api/rebase", map[string]any{"onto": "main", "todo": []map[string]string{
		{"action": "reword", "hash": h(0), "message": "Renamed first"},
		{"action": "squash", "hash": h(1)},
		{"action": "drop", "hash": h(2)},
		{"action": "pick", "hash": h(3)},
	}})
	got := git("log", "--format=%s", "main..HEAD")
	if !strings.HasPrefix(got, "add four\nRenamed first") {
		t.Fatalf("log after rebase:\n%s", got)
	}
	if _, err := os.Stat(filepath.Join(s.cur().root, "three.txt")); err == nil {
		t.Fatal("dropped commit still applied")
	}
}

func TestResolveConflict(t *testing.T) {
	s, git := testRepo(t)
	runGit(s.cur().root, nil, false, "merge", "side") // stops with a conflict
	c := call(t, s, "GET", "/api/conflict?path=f.txt", nil)
	if !strings.Contains(c["working"].(string), "<<<<<<<") || c["theirs"] == nil {
		t.Fatalf("conflict data: %v", c)
	}
	content := "one\nTWO from both\nthree\n"
	call(t, s, "POST", "/api/resolve", map[string]any{"path": "f.txt", "content": content})
	if st := git("status", "--porcelain"); st != "M  f.txt" {
		t.Fatalf("status: %q", st)
	}
	if _, err := s.cur().inRepo("../outside"); err == nil {
		t.Fatal("path outside the repository was accepted")
	}
}

func TestHostCheck(t *testing.T) {
	s := &server{}
	for _, h := range []string{"127.0.0.1:5000", "localhost:61234", "[::1]:80", "LOCALHOST:1"} {
		if !s.hostOK(h) {
			t.Errorf("%s refused", h)
		}
	}
	for _, h := range []string{"evil.example:5000", "127.0.0.1.evil.example:80"} {
		if s.hostOK(h) {
			t.Errorf("%s accepted", h)
		}
	}
	s.anyHost = true
	if !s.hostOK("abc-5000.app.example.dev") {
		t.Error("any-host refused a forwarded host")
	}
}
