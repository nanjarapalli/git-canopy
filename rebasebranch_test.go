package main

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestRebaseBranch(t *testing.T) {
	s, git := testRepo(t)
	// a second commit on ok, with a nonstandard author
	git("checkout", "-q", "ok")
	os.WriteFile(filepath.Join(s.cur().root, "h.txt"), []byte("h\n"), 0o644)
	git("add", ".")
	git("-c", "user.name=Ann", "-c", "user.email=ann@example.com", "commit", "-q", "-m", "add h\n\nbody text")
	git("checkout", "-q", "main")
	mainTip := git("rev-parse", "main")

	// a conflicting branch is reported and left alone
	c := call(t, s, "GET", "/api/rebase/check?branch=side&onto=main", nil)
	if c["state"] != "conflicts" || c["subject"] != "side change" || c["files"].([]any)[0] != "f.txt" {
		t.Fatalf("side: %v", c)
	}
	before := git("rev-parse", "side")
	if out, _, err := runGit(s.cur().root, nil, false, "rev-parse", "side"); err != nil || strings.TrimSpace(string(out)) != before {
		t.Fatal("side moved")
	}

	// a clean branch that isn't checked out is rebased without touching the work tree
	c = call(t, s, "GET", "/api/rebase/check?branch=ok&onto=main", nil)
	if c["state"] != "clean" || c["commits"].(float64) != 2 || c["behind"].(float64) != 1 {
		t.Fatalf("ok check: %v", c)
	}
	call(t, s, "POST", "/api/rebase/branch", map[string]any{"branch": "ok", "onto": "main"})
	if got := git("log", "--format=%s|%an", "main..ok"); got != "add h|Ann\nok change|T" || git("log", "-1", "--format=%b", "ok") != "body text" {
		t.Fatalf("ok after rebase:\n%s", got)
	}
	if git("merge-base", "main", "ok") != mainTip {
		t.Fatal("ok is not on top of main")
	}
	if git("rev-parse", "--abbrev-ref", "HEAD") != "main" || git("status", "--porcelain") != "" {
		t.Fatal("work tree changed")
	}
	if st := call(t, s, "GET", "/api/rebase/check?branch=ok&onto=main", nil)["state"]; st != "uptodate" {
		t.Fatalf("after: %v", st)
	}

	// the current branch moves with its work tree; local changes stay
	git("checkout", "-q", "-b", "cur", "main~1")
	os.WriteFile(filepath.Join(s.cur().root, "k.txt"), []byte("k\n"), 0o644)
	git("add", ".")
	git("commit", "-q", "-m", "add k")
	os.WriteFile(filepath.Join(s.cur().root, "k.txt"), []byte("k local\n"), 0o644)
	call(t, s, "POST", "/api/rebase/branch", map[string]any{"branch": "cur", "onto": "main"})
	if git("merge-base", "main", "cur") != mainTip || git("status", "--porcelain") != "M k.txt" {
		t.Fatalf("cur: %s", git("status", "--porcelain"))
	}
	if b, _ := os.ReadFile(filepath.Join(s.cur().root, "f.txt")); !strings.Contains(string(b), "TWO from main") {
		t.Fatal("work tree not updated")
	}
}
