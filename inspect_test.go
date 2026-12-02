package main

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestFileInspector(t *testing.T) {
	s, git := testRepo(t)
	root := s.cur().root
	git("mv", "f.txt", "renamed.txt")
	git("commit", "-q", "-m", "rename f")
	os.WriteFile(filepath.Join(root, "renamed.txt"), []byte("one\nTWO from main\nthree\nneedle here\n"), 0o644)
	git("commit", "-q", "-am", "add needle")

	log := call(t, s, "GET", "/api/filelog?path=renamed.txt", nil)["commits"].([]any)
	if len(log) != 4 { // add needle, rename, main change, base
		t.Fatalf("got %d changes, want 4", len(log))
	}
	ren := log[1].(map[string]any)
	if ren["status"] != "R" || ren["oldPath"] != "f.txt" {
		t.Fatalf("rename not followed: %v", ren)
	}
	if log[0].(map[string]any)["add"].(float64) != 1 {
		t.Fatalf("line counts: %v", log[0])
	}
	pick := call(t, s, "GET", "/api/filelog?path=renamed.txt&pickaxe=needle", nil)["commits"].([]any)
	if len(pick) != 1 || pick[0].(map[string]any)["s"] != "add needle" {
		t.Fatalf("pickaxe: %v", pick)
	}
	all := call(t, s, "GET", "/api/filelog?path=f.txt&ref=all&follow=0", nil)["commits"].([]any)
	if len(all) < 3 { // includes the side branch change
		t.Fatalf("all branches: %d", len(all))
	}

	h := git("rev-parse", "HEAD~2") // main change
	c := call(t, s, "GET", "/api/contains?h="+h, nil)
	if !strings.Contains(strings.Join(toStrings(c["branches"]), ","), "main") {
		t.Fatalf("contains: %v", c)
	}
	lines := call(t, s, "GET", "/api/linelog?path=renamed.txt&start=2&end=2", nil)
	_ = lines
	d := call(t, s, "GET", "/api/compare2?a="+h+"&b=WORKTREE&path=renamed.txt&pathA=f.txt", nil)
	if !strings.Contains(d["diff"].(string), "+needle here") {
		t.Fatalf("compare: %v", d["diff"])
	}
	call(t, s, "POST", "/api/restorefile", map[string]string{"h": git("rev-parse", "HEAD~1"), "path": "renamed.txt"})
	if b, _ := os.ReadFile(filepath.Join(root, "renamed.txt")); strings.Contains(string(b), "needle") {
		t.Fatal("restore did not bring back the old version")
	}
}

func toStrings(v any) []string {
	var out []string
	for _, x := range v.([]any) {
		out = append(out, x.(string))
	}
	return out
}
