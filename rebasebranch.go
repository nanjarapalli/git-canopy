package main

import (
	"errors"
	"fmt"
	"net/http"
	"strconv"
	"strings"
)

// Rebasing a branch the way a code review site does: every commit is
// replayed in git's object store first (merge-tree), so nothing changes
// unless the whole rebase goes through without a conflict. The branch need
// not be checked out.

type replayResult struct {
	State    string   `json:"state"` // uptodate, clean, conflicts, merges
	Branch   string   `json:"branch"`
	Onto     string   `json:"onto"`
	Commits  int      `json:"commits"`  // commits to replay
	Behind   int      `json:"behind"`   // commits in onto missing on the branch
	Skipped  int      `json:"skipped"`  // already in onto, or empty after replay
	Merges   int      `json:"merges"`   // merge commits on the branch
	Commit   string   `json:"commit"`   // the commit that conflicts
	Subject  string   `json:"subject"`  // its subject
	Files    []string `json:"files"`    // its conflicting files
	Old      string   `json:"old"`      // branch tip before
	New      string   `json:"new"`      // branch tip after (clean only)
	Upstream string   `json:"upstream"` // e.g. origin/feature
}

// replay rebases branch onto onto in memory and returns the new tip.
func (r *Repo) replay(branch, onto string) (*replayResult, error) {
	res := &replayResult{Branch: branch, Onto: onto, Files: []string{}}
	one := func(args ...string) (string, error) {
		out, err := r.read(args...)
		return strings.TrimSpace(text(out)), err
	}
	old, err := one("rev-parse", "-q", "--verify", "refs/heads/"+branch+"^{commit}")
	if err != nil {
		return nil, fmt.Errorf("%s is not a local branch", branch)
	}
	base, err := one("rev-parse", "-q", "--verify", onto+"^{commit}")
	if err != nil {
		return nil, fmt.Errorf("unknown revision %s", onto)
	}
	res.Old = old
	res.Upstream, _ = one("for-each-ref", "--format=%(upstream:short)", "refs/heads/"+branch)
	if n, err := one("rev-list", "--count", old+".."+base, "--"); err == nil {
		res.Behind, _ = strconv.Atoi(n)
	}
	if n, err := one("rev-list", "--count", "--merges", base+".."+old, "--"); err == nil {
		res.Merges, _ = strconv.Atoi(n)
	}
	list, err := one("rev-list", "--reverse", "--no-merges", "--cherry-pick", "--right-only", base+"..."+old, "--")
	if err != nil {
		return nil, err
	}
	todo := strings.Fields(list)
	if all, err := one("rev-list", "--count", "--no-merges", base+".."+old, "--"); err == nil {
		n, _ := strconv.Atoi(all)
		res.Skipped = n - len(todo)
	}
	res.Commits = len(todo)
	switch {
	case r.isAncestor(base, old):
		res.State = "uptodate"
		return res, nil
	case res.Merges > 0:
		res.State = "merges"
		return res, nil
	}

	committer, err := one("var", "GIT_COMMITTER_IDENT")
	if err != nil {
		return nil, err
	}
	head := base
	headTree, _ := one("rev-parse", head+"^{tree}")
	for _, c := range todo {
		out, err := r.read("merge-tree", "--write-tree", "--name-only", "--no-messages", "-z", "--merge-base="+c+"^", head, c)
		var ge *GitError
		if err != nil {
			if !errors.As(err, &ge) || len(out) == 0 {
				return nil, err
			}
			parts := strings.Split(strings.TrimRight(text(out), "\x00"), "\x00")
			seen := map[string]bool{}
			for _, p := range parts[1:] {
				if p != "" && !seen[p] {
					seen[p] = true
					res.Files = append(res.Files, p)
				}
			}
			res.State = "conflicts"
			res.Commit = c
			res.Subject, _ = one("log", "-1", "--format=%s", c, "--")
			return res, nil
		}
		tree := strings.TrimSpace(strings.SplitN(text(out), "\x00", 2)[0])
		if tree == headTree { // nothing left of this commit
			res.Skipped++
			continue
		}
		obj, err := r.read("cat-file", "commit", c)
		if err != nil {
			return nil, err
		}
		head, err = r.newCommit(obj, tree, head, committer)
		if err != nil {
			return nil, err
		}
		headTree = tree
	}
	res.State = "clean"
	res.New = head
	return res, nil
}

// newCommit writes a copy of a commit with a new tree and parent. Author,
// encoding and message stay; the committer is the current user, and any
// signature is dropped because it no longer matches.
func (r *Repo) newCommit(orig []byte, tree, parent, committer string) (string, error) {
	head, msg, _ := strings.Cut(string(orig), "\n\n")
	var b strings.Builder
	fmt.Fprintf(&b, "tree %s\nparent %s\n", tree, parent)
	for _, l := range strings.Split(head, "\n") {
		if strings.HasPrefix(l, "author ") {
			b.WriteString(l + "\n")
		}
	}
	b.WriteString("committer " + committer + "\n")
	for _, l := range strings.Split(head, "\n") {
		if strings.HasPrefix(l, "encoding ") {
			b.WriteString(l + "\n")
		}
	}
	b.WriteString("\n" + msg)
	out, err := r.write([]byte(b.String()), "hash-object", "-t", "commit", "-w", "--stdin")
	if err != nil {
		return "", err
	}
	if h := strings.TrimSpace(out); isHash(h) {
		return h, nil
	}
	return "", fmt.Errorf("unexpected git output: %s", out)
}

func branchAndOnto(branch, onto string) (string, string, error) {
	b, err := rev(branch)
	if err != nil {
		return "", "", err
	}
	o, err := rev(onto)
	if err != nil {
		return "", "", err
	}
	return b, o, nil
}

// rebaseCheck says whether rebasing a branch would go through cleanly.
func (s *server) rebaseCheck(r *http.Request) (any, error) {
	b, o, err := branchAndOnto(r.URL.Query().Get("branch"), r.URL.Query().Get("onto"))
	if err != nil {
		return nil, err
	}
	return s.cur().replay(b, o)
}

// rebaseBranch rebases a branch only when no commit conflicts. A branch
// checked out here is moved with reset --keep, which keeps local changes
// or refuses; any other branch just has its ref moved.
func (s *server) rebaseBranch(r *http.Request) (any, error) {
	var req struct {
		Branch string `json:"branch"`
		Onto   string `json:"onto"`
	}
	if err := decode(r, &req); err != nil {
		return nil, err
	}
	b, o, err := branchAndOnto(req.Branch, req.Onto)
	if err != nil {
		return nil, err
	}
	repo := s.cur()
	if repo.exists("rebase-merge") || repo.exists("rebase-apply") || repo.exists("MERGE_HEAD") {
		return nil, errors.New("finish or abort the operation in progress first")
	}
	res, err := repo.replay(b, o)
	if err != nil {
		return nil, err
	}
	switch res.State {
	case "uptodate":
		return res, nil
	case "conflicts":
		return nil, fmt.Errorf("not rebased: %s conflicts in %s", short(res.Commit), strings.Join(res.Files, ", "))
	case "merges":
		return nil, errors.New("not rebased: the branch has merge commits")
	}
	for _, w := range s.worktreeList() {
		if w.Branch != b {
			continue
		}
		if !w.Current {
			return nil, fmt.Errorf("%s is checked out in %s. Open that worktree to rebase it.", b, w.Path)
		}
		if _, err := repo.write(nil, "reset", "--keep", res.New); err != nil {
			return nil, fmt.Errorf("not rebased, local changes are in the way: %v", err)
		}
		return res, nil
	}
	_, err = repo.write(nil, "update-ref", "-m", "rebase (canopy): onto "+o, "refs/heads/"+b, res.New, res.Old)
	return res, err
}

func short(h string) string {
	if len(h) > 7 {
		return h[:7]
	}
	return h
}
