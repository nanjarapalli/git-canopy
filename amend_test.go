package main

import (
	"net/http/httptest"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"testing"
)

func TestAmendStatus(t *testing.T) {
	s, git := testRepo(t)
	root := git("rev-parse", "--show-toplevel")
	write := func(name, body string) { os.WriteFile(filepath.Join(root, name), []byte(body), 0o644) }
	write("a.txt", "a\n")
	write("b.txt", "b\n")
	git("add", "a.txt", "b.txt")
	git("commit", "-q", "-m", "last")
	write("b.txt", "b changed\n")
	write("c.txt", "c\n")
	git("add", "c.txt")

	status := func() string {
		res, err := s.status(httptest.NewRequest("GET", "/api/status?amend=1", nil))
		if err != nil {
			t.Fatal(err)
		}
		var l []string
		for _, e := range res.([]statusEntry) {
			l = append(l, e.X+e.Y+" "+e.Path)
		}
		sort.Strings(l)
		return strings.Join(l, ", ")
	}
	if got := status(); got != "A  a.txt, A  c.txt, AM b.txt" {
		t.Fatalf("amend status: %s", got)
	}

	// the staged diff is against the commit's parent
	d := call(t, s, "GET", "/api/diff?path=a.txt&staged=1&amend=1", nil)
	if !strings.Contains(d["diff"].(string), "+a") {
		t.Fatalf("diff: %v", d)
	}

	// unstaging takes the file out of the last commit, the file stays
	call(t, s, "POST", "/api/unstage", map[string]any{"paths": []string{"a.txt"}, "amend": true})
	if got := status(); got != "?? a.txt, A  c.txt, AM b.txt" {
		t.Fatalf("after unstage: %s", got)
	}
	if _, err := os.Stat(filepath.Join(root, "a.txt")); err != nil {
		t.Fatal(err)
	}

	// the first commit is compared with an empty tree
	git("checkout", "-q", "--orphan", "fresh")
	git("rm", "-q", "-r", "-f", "--cached", ".")
	git("add", "c.txt")
	git("commit", "-q", "-m", "first")
	if got := status(); !strings.Contains(got, "A  c.txt") {
		t.Fatalf("first commit: %s", got)
	}
	call(t, s, "POST", "/api/unstage", map[string]any{"paths": []string{"c.txt"}, "amend": true})
	if got := status(); !strings.Contains(got, "?? c.txt") {
		t.Fatalf("first commit, after unstage: %s", got)
	}
}
