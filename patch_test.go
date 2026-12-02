package main

import (
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

const sampleDiff = `diff --git a/f.txt b/f.txt
index 1111111..2222222 100644
--- a/f.txt
+++ b/f.txt
@@ -1,4 +1,4 @@
 one
-two
+TWO
+two and a half
 three
-four
@@ -10,2 +10,3 @@ ctx
 ten
 eleven
+twelve
`

func TestParseDiff(t *testing.T) {
	files := parseDiff(sampleDiff)
	if len(files) != 1 {
		t.Fatalf("files = %d", len(files))
	}
	f := files[0]
	if len(f.Header) != 4 || len(f.Hunks) != 2 {
		t.Fatalf("header=%d hunks=%d", len(f.Header), len(f.Hunks))
	}
	if got := len(f.Hunks[0].Lines); got != 6 {
		t.Fatalf("hunk 0 lines = %d", got)
	}
}

func TestParseDiffRemovedLineLooksLikeHeader(t *testing.T) {
	d := "diff --git a/x b/x\n--- a/x\n+++ b/x\n@@ -1,2 +1,1 @@\n--- not a header\n keep\n"
	f := parseDiff(d)
	if len(f) != 1 || len(f[0].Hunks[0].Lines) != 2 {
		t.Fatalf("parsed %+v", f)
	}
}

func TestBuildPatchForwardSelection(t *testing.T) {
	f := parseDiff(sampleDiff)[0]
	// select only "+TWO" (index 2)
	p, err := buildPatch(f, 0, []int{2}, false)
	if err != nil {
		t.Fatal(err)
	}
	want := " one\n two\n+TWO\n three\n four\n"
	if !strings.HasSuffix(p, want) {
		t.Fatalf("patch:\n%s", p)
	}
}

func TestBuildPatchReverseSelection(t *testing.T) {
	f := parseDiff(sampleDiff)[0]
	// unstage only "-four" (index 5): "+" lines stay as context, other "-" dropped
	p, err := buildPatch(f, 0, []int{5}, true)
	if err != nil {
		t.Fatal(err)
	}
	want := " one\n TWO\n two and a half\n three\n-four\n"
	if !strings.HasSuffix(p, want) {
		t.Fatalf("patch:\n%s", p)
	}
}

func TestBuildPatchNothingSelected(t *testing.T) {
	f := parseDiff(sampleDiff)[0]
	if _, err := buildPatch(f, 0, []int{0}, false); err != errNothingSelected {
		t.Fatalf("err = %v", err)
	}
}

// TestApplyInRealRepo stages and unstages single lines through git apply.
func TestApplyInRealRepo(t *testing.T) {
	if _, err := exec.LookPath("git"); err != nil {
		t.Skip("git not installed")
	}
	dir := t.TempDir()
	git := func(stdin string, args ...string) string {
		t.Helper()
		var in []byte
		if stdin != "" {
			in = []byte(stdin)
		}
		out, _, err := runGit(dir, in, false, args...)
		if err != nil {
			t.Fatalf("git %v: %v", args, err)
		}
		return string(out)
	}
	git("", "init", "-q")
	git("", "config", "user.email", "t@example.com")
	git("", "config", "user.name", "T")
	file := filepath.Join(dir, "f.txt")
	os.WriteFile(file, []byte("a\nb\nc\nd\n"), 0o644)
	git("", "add", "f.txt")
	git("", "commit", "-q", "-m", "init")
	os.WriteFile(file, []byte("a\nB\nc\nD\n"), 0o644)

	diff := git("", append([]string{"diff"}, append(diffFlags, "--", "f.txt")...)...)
	fd := parseDiff(diff)[0]
	// stage only the b -> B change: lines are -b(1) +B(2)
	var sel []int
	for i, l := range fd.Hunks[0].Lines {
		if l == "-b" || l == "+B" {
			sel = append(sel, i)
		}
	}
	patch, err := buildPatch(fd, 0, sel, false)
	if err != nil {
		t.Fatal(err)
	}
	git(patch, "apply", "--cached", "--recount", "-")
	staged := git("", "diff", "--cached")
	if !strings.Contains(staged, "+B") || strings.Contains(staged, "+D") {
		t.Fatalf("staged diff:\n%s", staged)
	}

	// unstage it again with a reverse patch of the staged diff
	sdiff := git("", append([]string{"diff", "--cached"}, append(diffFlags, "--", "f.txt")...)...)
	sfd := parseDiff(sdiff)[0]
	patch, err = buildPatch(sfd, 0, nil, true)
	if err != nil {
		t.Fatal(err)
	}
	git(patch, "apply", "--cached", "--reverse", "--recount", "-")
	if s := git("", "diff", "--cached"); s != "" {
		t.Fatalf("index not clean:\n%s", s)
	}
}
