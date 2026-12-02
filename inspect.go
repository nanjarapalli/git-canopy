package main

import (
	"errors"
	"net/http"
	"os"
	"regexp"
	"strconv"
	"strings"
)

type fileChange2 struct {
	H       string   `json:"h"`
	P       []string `json:"p"`
	AN      string   `json:"an"`
	AE      string   `json:"ae"`
	AT      int64    `json:"at"`
	CN      string   `json:"cn"`
	CT      int64    `json:"ct"`
	S       string   `json:"s"`
	Status  string   `json:"status"` // A, M, D, R, C, T
	Path    string   `json:"path"`   // path in this commit
	OldPath string   `json:"oldPath,omitempty"`
	Add     int      `json:"add"`
	Del     int      `json:"del"`
	Binary  bool     `json:"binary,omitempty"`
}

var dateRe = regexp.MustCompile(`^\d{4}-\d{2}-\d{2}$`)

// fileLog is the history of one file, following renames, with filters:
// branch or tag (or all), author, dates, message, and code changes that
// add or remove a text (pickaxe).
func (s *server) fileLog(r *http.Request) (any, error) {
	q := r.URL.Query()
	path := q.Get("path")
	if path == "" || strings.ContainsRune(path, 0) {
		return nil, errors.New("pick a file")
	}
	repo := s.cur()
	limit := atoi(q.Get("limit"), 500, 1, 5000)
	opts := []string{"--max-count=" + strconv.Itoa(limit)}
	if q.Get("follow") != "0" {
		opts = append(opts, "--follow")
	}
	if q.Get("merges") == "1" {
		opts = append(opts, "--diff-merges=first-parent")
	} else {
		opts = append(opts, "--no-merges")
	}
	if a := strings.TrimSpace(q.Get("author")); a != "" {
		opts = append(opts, "--author="+a, "--regexp-ignore-case")
	}
	for _, k := range []string{"since", "until"} {
		if d := q.Get(k); d != "" {
			if !dateRe.MatchString(d) {
				return nil, errors.New("dates must look like 2026-01-31")
			}
			opts = append(opts, "--"+k+"="+d)
		}
	}
	if g := strings.TrimSpace(q.Get("grep")); g != "" {
		opts = append(opts, "--grep="+g, "--regexp-ignore-case")
	}
	if p := q.Get("pickaxe"); p != "" {
		if q.Get("regex") == "1" {
			opts = append(opts, "-G"+p) // lines matching a pattern changed
		} else {
			opts = append(opts, "-S"+p) // number of occurrences changed
		}
	}
	var revs []string
	switch ref := q.Get("ref"); ref {
	case "", "HEAD":
		if !repo.hasHead() {
			return map[string]any{"path": path, "commits": []fileChange2{}}, nil
		}
		revs = []string{"HEAD"}
	case "all":
		revs = []string{"--exclude=refs/stash", "--all"}
	default:
		rv, err := rev(ref)
		if err != nil {
			return nil, err
		}
		revs = []string{rv}
	}

	header := "--format=%x1e%H%x1f%P%x1f%an%x1f%ae%x1f%at%x1f%cn%x1f%ct%x1f%s"
	args := append(append([]string{"log", header, "--name-status", "-M"}, opts...), revs...)
	out, err := repo.read(append(args, "--", path)...)
	if err != nil {
		return nil, err
	}
	commits := []fileChange2{}
	index := map[string]int{}
	for _, rec := range strings.Split(text(out), "\x1e") {
		lines := strings.Split(strings.TrimSpace(rec), "\n")
		f := strings.SplitN(lines[0], "\x1f", 8)
		if len(f) < 8 {
			continue
		}
		c := fileChange2{H: f[0], P: strings.Fields(f[1]), AN: f[2], AE: f[3], CN: f[5], S: f[7], Path: path, Status: "M"}
		c.AT, _ = strconv.ParseInt(f[4], 10, 64)
		c.CT, _ = strconv.ParseInt(f[6], 10, 64)
		for _, l := range lines[1:] {
			p := strings.Split(l, "\t")
			if len(p) < 2 || p[0] == "" {
				continue
			}
			c.Status = p[0][:1]
			c.Path = p[len(p)-1]
			if len(p) == 3 {
				c.OldPath = p[1]
			}
		}
		index[c.H] = len(commits)
		commits = append(commits, c)
	}

	// lines added and removed, from a second pass
	args = append(append([]string{"log", "--format=%x1e%H", "--numstat", "-M"}, opts...), revs...)
	if out, err := repo.read(append(args, "--", path)...); err == nil {
		for _, rec := range strings.Split(text(out), "\x1e") {
			lines := strings.Split(strings.TrimSpace(rec), "\n")
			i, ok := index[strings.TrimSpace(lines[0])]
			if !ok {
				continue
			}
			for _, l := range lines[1:] {
				p := strings.SplitN(l, "\t", 3)
				if len(p) < 3 {
					continue
				}
				if p[0] == "-" {
					commits[i].Binary = true
					continue
				}
				a, _ := strconv.Atoi(p[0])
				d, _ := strconv.Atoi(p[1])
				commits[i].Add += a
				commits[i].Del += d
			}
		}
	}
	return map[string]any{"path": path, "commits": commits, "truncated": len(commits) >= limit}, nil
}

// contains says which branches and tags contain a commit, and the first
// tag that included it.
func (s *server) contains(r *http.Request) (any, error) {
	h, err := rev(r.URL.Query().Get("h"))
	if err != nil {
		return nil, err
	}
	repo := s.cur()
	out, err := repo.read("for-each-ref", "--contains", h, "--format=%(refname)%1f%(refname:short)", "refs/heads", "refs/remotes", "refs/tags")
	if err != nil {
		return nil, err
	}
	res := map[string][]string{"branches": {}, "remotes": {}, "tags": {}}
	for _, line := range strings.Split(strings.TrimSpace(text(out)), "\n") {
		full, short, ok := strings.Cut(line, "\x1f")
		if !ok || strings.HasSuffix(full, "/HEAD") {
			continue
		}
		switch {
		case strings.HasPrefix(full, "refs/heads/"):
			res["branches"] = append(res["branches"], short)
		case strings.HasPrefix(full, "refs/remotes/"):
			res["remotes"] = append(res["remotes"], short)
		default:
			res["tags"] = append(res["tags"], short)
		}
	}
	first := ""
	if o, err := repo.read("describe", "--contains", "--tags", h); err == nil {
		first = strings.TrimSpace(string(o))
		if i := strings.IndexAny(first, "~^"); i > 0 {
			first = first[:i]
		}
	}
	return map[string]any{"branches": res["branches"], "remotes": res["remotes"], "tags": res["tags"], "firstTag": first}, nil
}

// compareVersions diffs a file between two commits, or a commit and the
// working copy (b = "WORKTREE"). pathA is the file's name in a, if renamed.
func (s *server) compareVersions(r *http.Request) (any, error) {
	q := r.URL.Query()
	a, err := rev(q.Get("a"))
	if err != nil {
		return nil, err
	}
	path := q.Get("path")
	if path == "" {
		return nil, errors.New("path is required")
	}
	args := append([]string{"diff"}, diffFlags...)
	if b := q.Get("b"); b == "WORKTREE" {
		args = append(args, a)
	} else {
		bv, err := rev(b)
		if err != nil {
			return nil, err
		}
		args = append(args, a, bv)
	}
	args = append(args, "--", path)
	if pa := q.Get("pathA"); pa != "" && pa != path {
		args = append(args, pa)
	}
	out, err := s.cur().read(args...)
	if err != nil {
		return nil, err
	}
	return diffResult(out), nil
}

type lineChange struct {
	logRow
	Diff string `json:"diff"`
}

// lineLog is the history of a range of lines (git log -L), each commit
// with the diff of just those lines.
func (s *server) lineLog(r *http.Request) (any, error) {
	q := r.URL.Query()
	path := q.Get("path")
	start := atoi(q.Get("start"), 0, 0, 1<<30)
	end := atoi(q.Get("end"), 0, 0, 1<<30)
	if path == "" || strings.ContainsAny(path, ":,\x00") || start < 1 || end < start {
		return nil, errors.New("pick lines in a file")
	}
	ref := "HEAD"
	if v := q.Get("ref"); v != "" {
		var err error
		if ref, err = rev(v); err != nil {
			return nil, err
		}
	}
	out, err := s.cur().read("log", "--max-count=200", "-L", strconv.Itoa(start)+","+strconv.Itoa(end)+":"+path,
		"--format=%x1e%H%x1f%P%x1f%an%x1f%ae%x1f%at%x1f%s", ref)
	if err != nil {
		return nil, err
	}
	list := []lineChange{}
	for _, rec := range strings.Split(text(out), "\x1e") {
		head, diff, _ := strings.Cut(rec, "\n")
		f := strings.SplitN(head, "\x1f", 6)
		if len(f) < 6 {
			continue
		}
		at, _ := strconv.ParseInt(f[4], 10, 64)
		list = append(list, lineChange{logRow{H: f[0], P: strings.Fields(f[1]), AN: f[2], AE: f[3], AT: at, S: f[5]}, strings.TrimLeft(diff, "\n")})
	}
	return list, nil
}

// restoreFile puts a file's content from a commit into the working copy.
func (s *server) restoreFile(r *http.Request) (any, error) {
	var req struct {
		H    string `json:"h"`
		Path string `json:"path"` // where it goes now
		From string `json:"from"` // its name in that commit, if renamed since
	}
	if err := decode(r, &req); err != nil {
		return nil, err
	}
	h, err := rev(req.H)
	if err != nil {
		return nil, err
	}
	repo := s.cur()
	full, err := repo.inRepo(req.Path)
	if err != nil {
		return nil, err
	}
	if req.From == "" || req.From == req.Path {
		_, err = repo.write(nil, "restore", "--source="+h, "--worktree", "--", req.Path)
		return nil, err
	}
	out, err := repo.read("cat-file", "blob", h+":"+req.From)
	if err != nil {
		return nil, err
	}
	return nil, os.WriteFile(full, out, 0o644)
}
