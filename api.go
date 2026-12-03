package main

import (
	"bytes"
	"context"
	"crypto/subtle"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

const maxDiffBytes = 4 << 20

type server struct {
	repo       atomic.Pointer[Repo] // nil until a repository is opened
	token      string
	anyHost    bool // allow any Host header (behind an editor's port forwarder)
	managed    bool // installed by an editor extension, which updates it
	addr       string
	ln         net.Listener
	upd        updater
	restarting atomic.Bool
	mux        *http.ServeMux
	mu         sync.Mutex // one write command at a time
	life       *lifetime
}

type handlerFunc func(r *http.Request) (any, error)

func newServer(repo *Repo, token, addr string) *server {
	s := &server{
		token: token,
		addr:  addr,
		mux:   http.NewServeMux(),
	}
	if repo != nil {
		s.repo.Store(repo)
		addRecent(repo.root)
	}
	s.life = &lifetime{grace: 15 * time.Second, enabled: true, stop: s.shutdown}
	static, _ := fs.Sub(webFS, "web")
	s.mux.Handle("GET /", http.FileServerFS(static))

	s.get("/api/info", s.info)
	s.get("/api/dirs", s.dirs)
	s.get("/api/recent", s.recent)
	s.post("/api/open", s.open)
	s.get("/api/refs", s.refs)
	s.get("/api/log", s.log)
	s.get("/api/commit", s.commit)
	s.get("/api/commit/diff", s.commitDiff)
	s.get("/api/status", s.status)
	s.get("/api/diff", s.diff)
	s.get("/api/wtdiff", s.worktreeDiff)
	s.get("/api/lastmessage", s.lastMessage)
	s.get("/api/messages", s.messages)
	s.get("/api/templates", s.templates)
	s.post("/api/templates", s.saveTemplate)
	s.get("/api/ai", s.aiStatus)
	s.get("/api/packages", s.depsList)
	s.get("/api/packages/check", s.depsCheck)
	s.post("/api/packages/settings", s.depsSettings)
	s.post("/api/ai/settings", s.aiSettingsSave)
	s.get("/api/ai/ollama", s.aiOllamaCheck)
	s.post("/api/ai/prompt", s.aiCommitPrompt)
	s.post("/api/ai/commit", s.aiCommitMessage)
	s.get("/api/stashes", s.stashes)
	s.get("/api/stash/diff", s.stashDiff)
	s.get("/api/tree", s.tree)
	s.get("/api/blob", s.blob)
	s.get("/api/blame", s.blame)
	s.get("/api/files", s.files)
	s.get("/api/file", s.readFile)
	s.post("/api/file", s.saveFile)
	s.post("/api/openfile", s.openInBrowser)
	s.get("/api/spec", s.spec)
	s.post("/api/spec", s.specText)
	s.get("/api/lint", s.lint)
	s.post("/api/lint", s.lintBuffer)
	s.get("/api/image", s.image)
	s.mux.HandleFunc("GET /api/events", s.events)

	s.post("/api/stage", s.stage)
	s.post("/api/unstage", s.unstage)
	s.post("/api/discard", s.discard)
	s.post("/api/apply", s.apply)
	s.post("/api/commit", s.doCommit)
	s.post("/api/checkout", s.checkout)
	s.post("/api/branch/create", s.branchCreate)
	s.post("/api/branch/delete", s.branchDelete)
	s.post("/api/tag/create", s.tagCreate)
	s.post("/api/tag/delete", s.tagDelete)
	s.post("/api/commitop", s.commitOp)
	s.post("/api/sequencer", s.sequencer)
	s.post("/api/stash", s.stash)
	s.post("/api/remote", s.remote)
	s.get("/api/cleanup", s.cleanupPreview)
	s.get("/api/branchmap", s.branchMap)
	s.get("/api/insights", s.insights)
	s.get("/api/update/check", s.updateCheck)
	s.post("/api/update/apply", s.updateApply)
	s.get("/api/filelog", s.fileLog)
	s.get("/api/contains", s.contains)
	s.get("/api/compare2", s.compareVersions)
	s.get("/api/linelog", s.lineLog)
	s.post("/api/restorefile", s.restoreFile)
	s.get("/api/remotes", s.remotes)
	s.post("/api/remotes/edit", s.remoteEdit)
	s.post("/api/clone", s.clone)
	s.post("/api/clone/drop", s.dropClone)
	s.get("/api/mergecheck", s.mergeCheck)
	s.get("/api/rebase/plan", s.rebasePlan)
	s.post("/api/rebase", s.rebase)
	s.get("/api/rebase/check", s.rebaseCheck)
	s.post("/api/rebase/branch", s.rebaseBranch)
	s.get("/api/conflict", s.conflict)
	s.post("/api/resolve", s.resolve)
	s.get("/api/range", s.rangeLog)
	s.get("/api/compare", s.compare)
	s.post("/api/worktree", s.worktreeOp)
	s.post("/api/pushref", s.pushRef)
	s.post("/api/cleanup", s.cleanup)
	return s
}

func (s *server) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	// A Host check blocks DNS-rebinding pages; the token blocks every other
	// site in the browser from calling the API.
	if !s.hostOK(r.Host) {
		http.Error(w, "unknown host", http.StatusForbidden)
		return
	}
	w.Header().Set("Cache-Control", "no-store")
	tok := r.Header.Get("X-Canopy-Token")
	if r.URL.Path == "/api/events" && tok == "" {
		tok = r.URL.Query().Get("t") // EventSource can't send headers
	}
	if strings.HasPrefix(r.URL.Path, "/api/") &&
		subtle.ConstantTimeCompare([]byte(tok), []byte(s.token)) != 1 {
		writeJSON(w, http.StatusUnauthorized, map[string]string{
			"error": "Missing or wrong access token. Open the URL printed in the terminal.",
		})
		return
	}
	s.mux.ServeHTTP(w, r)
}

// hostOK accepts local host names on any port: an editor may forward
// canopy to another local port. Other names would mean DNS rebinding.
func (s *server) hostOK(host string) bool {
	if s.anyHost {
		return true
	}
	name := host
	if h, _, err := net.SplitHostPort(host); err == nil {
		name = h
	}
	switch strings.Trim(strings.ToLower(name), "[]") {
	case "localhost", "127.0.0.1", "::1":
		return true
	}
	return false
}

func (s *server) get(path string, h handlerFunc) {
	s.mux.HandleFunc("GET "+path, func(w http.ResponseWriter, r *http.Request) { respond(w, r, s.needRepo(path, h)) })
}

func (s *server) post(path string, h handlerFunc) {
	s.mux.HandleFunc("POST "+path, func(w http.ResponseWriter, r *http.Request) {
		s.mu.Lock()
		defer s.mu.Unlock()
		respond(w, r, s.needRepo(path, h))
	})
}

// noRepoOK lists the API paths that work before a repository is open.
var noRepoOK = map[string]bool{"/api/update/check": true, "/api/update/apply": true, "/api/info": true, "/api/dirs": true, "/api/recent": true, "/api/open": true, "/api/clone": true}

func (s *server) cur() *Repo { return s.repo.Load() }

func respond(w http.ResponseWriter, r *http.Request, h handlerFunc) {
	v, err := h(r)
	if err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": err.Error()})
		return
	}
	if v == nil {
		v = map[string]bool{"ok": true}
	}
	writeJSON(w, http.StatusOK, v)
}

func writeJSON(w http.ResponseWriter, code int, v any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(code)
	_ = json.NewEncoder(w).Encode(v)
}

func decode(r *http.Request, v any) error {
	if err := json.NewDecoder(http.MaxBytesReader(nil, r.Body, 8<<20)).Decode(v); err != nil {
		return fmt.Errorf("bad request body: %v", err)
	}
	return nil
}

// rev checks a revision or ref name coming from the browser, so it can't be
// read as a git option.
func rev(s string) (string, error) {
	if s == "" || strings.HasPrefix(s, "-") || strings.ContainsAny(s, "\x00\n\r") {
		return "", fmt.Errorf("invalid revision %q", s)
	}
	return s, nil
}

func cleanPaths(paths []string) ([]string, error) {
	var out []string
	for _, p := range paths {
		if p == "" || strings.ContainsRune(p, 0) {
			return nil, errors.New("invalid path")
		}
		out = append(out, p)
	}
	if len(out) == 0 {
		return nil, errors.New("no paths given")
	}
	return out, nil
}

func text(b []byte) string { return strings.ToValidUTF8(string(b), "�") }

// ---------- repository info ----------

func (s *server) needRepo(path string, h handlerFunc) handlerFunc {
	if noRepoOK[path] {
		return h
	}
	return func(r *http.Request) (any, error) {
		if s.cur() == nil {
			return nil, errors.New("no repository is open")
		}
		return h(r)
	}
}

func (s *server) info(r *http.Request) (any, error) {
	if s.cur() == nil {
		return map[string]any{"noRepo": true, "version": version, "built": built(), "os": runtime.GOOS, "managed": s.managed}, nil
	}
	res := map[string]any{
		"root":    filepath.ToSlash(s.cur().root),
		"path":    s.cur().root, // as this OS writes it, for display
		"cached":  isCachedClone(s.cur().root),
		"name":    filepath.Base(s.cur().root),
		"version": version,
		"built":   built(),
		"managed": s.managed,
		"os":      runtime.GOOS,
	}
	if out, err := s.cur().read("symbolic-ref", "-q", "--short", "HEAD"); err == nil {
		res["branch"] = strings.TrimSpace(string(out))
	}
	if out, err := s.cur().read("rev-parse", "-q", "--verify", "HEAD^{commit}"); err == nil {
		res["head"] = strings.TrimSpace(string(out))
	}
	state := ""
	switch {
	case s.cur().exists("rebase-merge") || s.cur().exists("rebase-apply"):
		state = "rebase"
	case s.cur().exists("MERGE_HEAD"):
		state = "merge"
	case s.cur().exists("CHERRY_PICK_HEAD"):
		state = "cherry-pick"
	case s.cur().exists("REVERT_HEAD"):
		state = "revert"
	}
	res["state"] = state
	if out, err := s.cur().read("remote"); err == nil {
		res["remotes"] = strings.Fields(string(out))
	}
	return res, nil
}

type refInfo struct {
	Name     string `json:"name"`  // full name, refs/heads/main
	Short    string `json:"short"` // main
	Type     string `json:"type"`  // head, remote, tag
	Hash     string `json:"hash"`  // commit the ref points at (tags peeled)
	Upstream string `json:"upstream,omitempty"`
	Track    string `json:"track,omitempty"`
	Worktree string `json:"worktree,omitempty"` // checked out in this other worktree
	Date     int64  `json:"date,omitempty"`     // committer date of a branch tip
}

func (s *server) refs(r *http.Request) (any, error) {
	out, err := s.cur().read("for-each-ref",
		"--format=%(refname)%1f%(refname:short)%1f%(objectname)%1f%(*objectname)%1f%(upstream:short)%1f%(upstream:track)%1f%(committerdate:unix)",
		"refs/heads", "refs/remotes", "refs/tags")
	if err != nil {
		return nil, err
	}
	// branches checked out in another worktree can't be checked out here
	elsewhere := map[string]string{}
	for _, w := range s.worktreeList() {
		if w.Branch != "" && !w.Current {
			elsewhere[w.Branch] = w.Path
		}
	}
	refs := []refInfo{}
	for _, line := range strings.Split(strings.TrimSpace(string(out)), "\n") {
		f := strings.Split(line, "\x1f")
		if len(f) < 6 {
			continue
		}
		ri := refInfo{Name: f[0], Short: f[1], Hash: f[2], Upstream: f[4], Track: f[5]}
		if len(f) > 6 {
			ri.Date, _ = strconv.ParseInt(f[6], 10, 64)
		}
		if f[3] != "" {
			ri.Hash = f[3]
		}
		switch {
		case strings.HasPrefix(f[0], "refs/heads/"):
			ri.Type = "head"
			ri.Worktree = elsewhere[f[1]]
		case strings.HasPrefix(f[0], "refs/remotes/"):
			if strings.HasSuffix(f[0], "/HEAD") {
				continue
			}
			ri.Type = "remote"
		default:
			ri.Type = "tag"
		}
		refs = append(refs, ri)
	}
	return refs, nil
}

// ---------- history ----------

type logRow struct {
	H  string   `json:"h"`
	P  []string `json:"p"`
	AN string   `json:"an"`
	AE string   `json:"ae"`
	AT int64    `json:"at"`
	S  string   `json:"s"`
}

func atoi(s string, def, lo, hi int) int {
	n, err := strconv.Atoi(s)
	if err != nil {
		return def
	}
	return max(lo, min(hi, n))
}

func (s *server) log(r *http.Request) (any, error) {
	q := r.URL.Query()
	all := q.Get("all") == "1"
	path := q.Get("path")
	rows := []logRow{}
	if !all && !s.cur().hasHead() {
		return rows, nil
	}
	args := []string{"log", "--date-order", "-z",
		"--format=%H%x1f%P%x1f%an%x1f%ae%x1f%at%x1f%s",
		"--max-count=" + strconv.Itoa(atoi(q.Get("limit"), 1000, 1, 20000)),
		"--skip=" + strconv.Itoa(atoi(q.Get("skip"), 0, 0, 1<<30)),
	}
	if path != "" {
		args = append(args, "--parents") // rewrite parents so the graph stays connected
	}
	if all {
		args = append(args, "--exclude=refs/stash", "--all")
	} else {
		args = append(args, "HEAD")
	}
	if path != "" {
		args = append(args, "--", path)
	}
	out, err := s.cur().read(args...)
	if err != nil {
		if !s.cur().hasHead() {
			return rows, nil
		}
		return nil, err
	}
	for _, rec := range strings.Split(text(out), "\x00") {
		rec = strings.TrimLeft(rec, "\n")
		f := strings.SplitN(rec, "\x1f", 6)
		if len(f) < 6 {
			continue
		}
		at, _ := strconv.ParseInt(f[4], 10, 64)
		rows = append(rows, logRow{H: f[0], P: strings.Fields(f[1]), AN: f[2], AE: f[3], AT: at, S: f[5]})
	}
	return rows, nil
}

type fileChange struct {
	Path    string `json:"path"`
	OldPath string `json:"oldPath,omitempty"`
	Status  string `json:"status"`
	Add     int    `json:"add"`
	Del     int    `json:"del"`
	Binary  bool   `json:"binary,omitempty"`
}

// diffTreeArgs compares a commit with its first parent, or with the empty
// tree for a root commit.
func diffTreeArgs(h string, parents []string, extra ...string) []string {
	args := append([]string{"diff-tree", "-r", "-M", "--no-commit-id"}, extra...)
	if len(parents) == 0 {
		return append(args, "--root", h)
	}
	return append(args, parents[0], h)
}

func (s *server) commitParents(h string) ([]string, error) {
	out, err := s.cur().read("rev-list", "--parents", "-n", "1", h, "--")
	if err != nil {
		return nil, err
	}
	f := strings.Fields(string(out))
	if len(f) == 0 {
		return nil, fmt.Errorf("unknown commit %s", h)
	}
	return f[1:], nil
}

func (s *server) commit(r *http.Request) (any, error) {
	h, err := rev(r.URL.Query().Get("h"))
	if err != nil {
		return nil, err
	}
	out, err := s.cur().read("show", "-s", "--format=%H%x1f%P%x1f%an%x1f%ae%x1f%at%x1f%cn%x1f%ce%x1f%ct%x1f%B", h, "--")
	if err != nil {
		return nil, err
	}
	f := strings.SplitN(text(out), "\x1f", 9)
	if len(f) < 9 {
		return nil, fmt.Errorf("unexpected git show output")
	}
	at, _ := strconv.ParseInt(f[4], 10, 64)
	ct, _ := strconv.ParseInt(f[7], 10, 64)
	parents := strings.Fields(f[1])

	files := []fileChange{}
	ns, err := s.cur().read(diffTreeArgs(f[0], parents, "-z", "--name-status")...)
	if err != nil {
		return nil, err
	}
	tok := strings.Split(strings.TrimSuffix(text(ns), "\x00"), "\x00")
	for i := 0; i < len(tok); i++ {
		st := tok[i]
		if st == "" {
			continue
		}
		fc := fileChange{Status: st[:1]}
		if (st[0] == 'R' || st[0] == 'C') && i+2 < len(tok) {
			fc.OldPath, fc.Path = tok[i+1], tok[i+2]
			i += 2
		} else if i+1 < len(tok) {
			fc.Path = tok[i+1]
			i++
		}
		files = append(files, fc)
	}
	if nums, err := s.cur().read(diffTreeArgs(f[0], parents, "-z", "--numstat")...); err == nil {
		tok := strings.Split(strings.TrimSuffix(text(nums), "\x00"), "\x00")
		n := 0
		for i := 0; i < len(tok) && n < len(files); i++ {
			parts := strings.SplitN(tok[i], "\t", 3)
			if len(parts) < 3 {
				continue
			}
			if parts[2] == "" { // rename: old and new path follow
				i += 2
			}
			if parts[0] == "-" {
				files[n].Binary = true
			} else {
				files[n].Add, _ = strconv.Atoi(parts[0])
				files[n].Del, _ = strconv.Atoi(parts[1])
			}
			n++
		}
	}
	return map[string]any{
		"hash": f[0], "parents": parents,
		"author": f[2], "authorEmail": f[3], "authorDate": at,
		"committer": f[5], "committerEmail": f[6], "commitDate": ct,
		"message": strings.TrimRight(f[8], "\n"),
		"files":   files,
	}, nil
}

func diffResult(out []byte) map[string]any {
	truncated := len(out) > maxDiffBytes
	if truncated {
		out = out[:maxDiffBytes]
		if i := strings.LastIndexByte(string(out), '\n'); i > 0 {
			out = out[:i+1]
		}
	}
	return map[string]any{"diff": text(out), "truncated": truncated}
}

func (s *server) commitDiff(r *http.Request) (any, error) {
	h, err := rev(r.URL.Query().Get("h"))
	if err != nil {
		return nil, err
	}
	parents, err := s.commitParents(h)
	if err != nil {
		return nil, err
	}
	args := diffTreeArgs(h, parents, "-p", "--no-ext-diff", "--no-textconv", "--src-prefix=a/", "--dst-prefix=b/")
	if p := r.URL.Query().Get("path"); p != "" {
		args = append(args, "--", p)
		if old := r.URL.Query().Get("old"); old != "" && old != p {
			args = append(args, old) // renamed in this commit
		}
	}
	out, err := s.cur().read(args...)
	if err != nil {
		return nil, err
	}
	return diffResult(out), nil
}

// ---------- working tree ----------

type statusEntry struct {
	Path    string `json:"path"`
	OldPath string `json:"oldPath,omitempty"`
	X       string `json:"x"`
	Y       string `json:"y"`
}

func (s *server) status(r *http.Request) (any, error) {
	out, err := s.cur().read("status", "--porcelain=v1", "-z", "-uall")
	if err != nil {
		return nil, err
	}
	files := []statusEntry{}
	tok := strings.Split(text(out), "\x00")
	for i := 0; i < len(tok); i++ {
		t := tok[i]
		if len(t) < 4 {
			continue
		}
		e := statusEntry{X: t[0:1], Y: t[1:2], Path: t[3:]}
		if (e.X == "R" || e.X == "C") && i+1 < len(tok) {
			e.OldPath = tok[i+1]
			i++
		}
		files = append(files, e)
	}
	if r.URL.Query().Get("amend") == "1" {
		return s.amendStatus(files)
	}
	return files, nil
}

// amendBase is what the last commit is compared with while amending: its
// parent, or an empty tree for the first commit. "" when there is no commit.
func (r *Repo) amendBase() string {
	if !r.hasHead() {
		return ""
	}
	if _, err := r.read("rev-parse", "-q", "--verify", "HEAD^"); err == nil {
		return "HEAD^"
	}
	out, _, err := runGitCtx(context.Background(), r.run, []byte{}, true, "hash-object", "-t", "tree", "--stdin")
	if err != nil {
		return ""
	}
	return strings.TrimSpace(string(out))
}

// amendStatus shows the last commit's files as staged, together with what
// is staged on top of it, so they can be unstaged out of the commit.
func (s *server) amendStatus(files []statusEntry) ([]statusEntry, error) {
	base := s.cur().amendBase()
	if base == "" {
		return files, nil
	}
	out, err := s.cur().read("diff", "--cached", "--name-status", "-z", "-M", "--no-ext-diff", base, "--")
	if err != nil {
		return nil, err
	}
	staged := map[string]statusEntry{}
	tok := strings.Split(text(out), "\x00")
	for i := 0; i+1 < len(tok); i += 2 {
		if tok[i] == "" {
			break
		}
		e := statusEntry{X: tok[i][:1], Y: " ", Path: tok[i+1]}
		if (e.X == "R" || e.X == "C") && i+2 < len(tok) {
			e.OldPath, e.Path = tok[i+1], tok[i+2]
			i++
		}
		staged[e.Path] = e
	}
	res := []statusEntry{}
	for _, f := range files {
		if f.X == "?" || f.X == "!" || f.X == "U" || f.Y == "U" || f.X+f.Y == "AA" || f.X+f.Y == "DD" {
			res = append(res, f)
			continue
		}
		if e, ok := staged[f.Path]; ok {
			f.X, f.OldPath = e.X, e.OldPath
			delete(staged, f.Path)
		} else {
			f.X, f.OldPath = " ", ""
		}
		if f.X != " " || f.Y != " " {
			res = append(res, f)
		}
	}
	for _, e := range staged {
		res = append(res, e)
	}
	return res, nil
}

var diffFlags = []string{"--no-ext-diff", "--no-textconv", "-M", "--src-prefix=a/", "--dst-prefix=b/"}

// fileDiff returns the diff of one file: the index against HEAD when staged,
// otherwise the work tree against the index. Untracked files are shown as new.
// While amending, staged changes are compared with the commit's parent.
func (s *server) fileDiff(path, oldPath string, staged, untracked, amend bool) ([]byte, error) {
	if untracked {
		return s.untrackedDiff(path)
	}
	args := append([]string{"diff"}, diffFlags...)
	if staged {
		args = append(args, "--cached")
		if base := s.cur().amendBase(); amend && base != "" {
			args = append(args, base)
		}
	}
	args = append(args, "--", path)
	if oldPath != "" {
		args = append(args, oldPath)
	}
	return s.cur().read(args...)
}

func (s *server) untrackedDiff(path string) ([]byte, error) {
	// Only files git reports as untracked inside the repo may be read.
	out, err := s.cur().read("ls-files", "--others", "--exclude-standard", "-z", "--", path)
	if err != nil {
		return nil, err
	}
	if strings.TrimSuffix(string(out), "\x00") != path {
		return nil, fmt.Errorf("%s is not an untracked file", path)
	}
	full := filepath.Join(s.cur().root, filepath.FromSlash(path))
	st, err := os.Lstat(full)
	if err != nil {
		return nil, err
	}
	mode := "100644"
	var data []byte
	if st.Mode()&os.ModeSymlink != 0 {
		mode = "120000"
		target, err := os.Readlink(full)
		if err != nil {
			return nil, err
		}
		data = []byte(target)
	} else {
		if runtime.GOOS != "windows" && st.Mode()&0o111 != 0 {
			mode = "100755"
		}
		if st.Size() > maxDiffBytes {
			return []byte(fmt.Sprintf("diff --git a/%[1]s b/%[1]s\nnew file mode %s\nFile is too large to show (%d bytes)\n", path, mode, st.Size())), nil
		}
		data, err = os.ReadFile(full)
		if err != nil {
			return nil, err
		}
	}
	var b strings.Builder
	fmt.Fprintf(&b, "diff --git a/%[1]s b/%[1]s\nnew file mode %s\n", path, mode)
	probe := data
	if len(probe) > 8000 {
		probe = probe[:8000]
	}
	if bytes.IndexByte(probe, 0) >= 0 { // same test git uses
		fmt.Fprintf(&b, "Binary files /dev/null and b/%s differ\n", path)
		return []byte(b.String()), nil
	}
	if len(data) == 0 {
		return []byte(b.String()), nil
	}
	content := string(data)
	noEOL := !strings.HasSuffix(content, "\n")
	lines := strings.Split(strings.TrimSuffix(content, "\n"), "\n")
	fmt.Fprintf(&b, "--- /dev/null\n+++ b/%s\n@@ -0,0 +1,%d @@\n", path, len(lines))
	for _, l := range lines {
		b.WriteString("+" + l + "\n")
	}
	if noEOL {
		b.WriteString("\\ No newline at end of file\n")
	}
	return []byte(b.String()), nil
}

func (s *server) diff(r *http.Request) (any, error) {
	q := r.URL.Query()
	path := q.Get("path")
	if path == "" {
		return nil, errors.New("path is required")
	}
	out, err := s.fileDiff(path, q.Get("old"), q.Get("staged") == "1", q.Get("untracked") == "1", q.Get("amend") == "1")
	if err != nil {
		return nil, err
	}
	return diffResult(out), nil
}

func (s *server) worktreeDiff(r *http.Request) (any, error) {
	args := append([]string{"diff"}, diffFlags...)
	if r.URL.Query().Get("staged") == "1" {
		args = append(args, "--cached")
	}
	out, err := s.cur().read(args...)
	if err != nil {
		return nil, err
	}
	return diffResult(out), nil
}

type pathsReq struct {
	Paths     []string `json:"paths"`
	Untracked []string `json:"untracked"`
	Amend     bool     `json:"amend"` // unstage takes files out of the last commit too
}

func (s *server) stage(r *http.Request) (any, error) {
	var req pathsReq
	if err := decode(r, &req); err != nil {
		return nil, err
	}
	paths, err := cleanPaths(req.Paths)
	if err != nil {
		return nil, err
	}
	_, err = s.cur().write(nil, append([]string{"add", "-A", "--"}, paths...)...)
	return nil, err
}

func (s *server) unstage(r *http.Request) (any, error) {
	var req pathsReq
	if err := decode(r, &req); err != nil {
		return nil, err
	}
	paths, err := cleanPaths(req.Paths)
	if err != nil {
		return nil, err
	}
	if base := s.cur().amendBase(); req.Amend && base != "" {
		_, err = s.cur().write(nil, append([]string{"reset", "-q", base, "--"}, paths...)...)
	} else if s.cur().hasHead() {
		_, err = s.cur().write(nil, append([]string{"restore", "--staged", "--"}, paths...)...)
	} else {
		_, err = s.cur().write(nil, append([]string{"rm", "--cached", "-r", "-q", "--"}, paths...)...)
	}
	return nil, err
}

func (s *server) discard(r *http.Request) (any, error) {
	var req pathsReq
	if err := decode(r, &req); err != nil {
		return nil, err
	}
	if len(req.Paths) > 0 {
		paths, err := cleanPaths(req.Paths)
		if err != nil {
			return nil, err
		}
		if _, err := s.cur().write(nil, append([]string{"restore", "--worktree", "--"}, paths...)...); err != nil {
			return nil, err
		}
	}
	if len(req.Untracked) > 0 {
		paths, err := cleanPaths(req.Untracked)
		if err != nil {
			return nil, err
		}
		if _, err := s.cur().write(nil, append([]string{"clean", "-f", "-q", "--"}, paths...)...); err != nil {
			return nil, err
		}
	}
	return nil, nil
}

type applyReq struct {
	Path       string `json:"path"`
	OldPath    string `json:"oldPath"`
	Mode       string `json:"mode"` // stage, unstage, discard
	Untracked  bool   `json:"untracked"`
	Hunk       int    `json:"hunk"`
	HunkHeader string `json:"hunkHeader"`
	Lines      []int  `json:"lines"` // nil: whole hunk
	Amend      bool   `json:"amend"`
}

// apply stages, unstages or discards one hunk or some lines of it. The diff
// is computed again here, and the hunk header must still match what the
// browser showed.
func (s *server) apply(r *http.Request) (any, error) {
	var req applyReq
	if err := decode(r, &req); err != nil {
		return nil, err
	}
	if req.Path == "" {
		return nil, errors.New("path is required")
	}
	staged := req.Mode == "unstage"
	if req.Untracked && req.Mode != "stage" {
		return nil, errors.New("only staging works on parts of an untracked file")
	}
	out, err := s.fileDiff(req.Path, req.OldPath, staged, req.Untracked, req.Amend)
	if err != nil {
		return nil, err
	}
	files := parseDiff(string(out))
	if len(files) != 1 || req.Hunk < 0 || req.Hunk >= len(files[0].Hunks) ||
		files[0].Hunks[req.Hunk].Header != req.HunkHeader {
		return nil, errors.New("the file changed since the diff was shown; refresh and try again")
	}
	reverse := req.Mode != "stage"
	patch, err := buildPatch(files[0], req.Hunk, req.Lines, reverse)
	if err != nil {
		return nil, err
	}
	args := []string{"apply", "--recount", "--whitespace=nowarn"}
	switch req.Mode {
	case "stage":
		args = append(args, "--cached")
	case "unstage":
		args = append(args, "--cached", "--reverse")
	case "discard":
		args = append(args, "--reverse")
	default:
		return nil, fmt.Errorf("unknown mode %q", req.Mode)
	}
	_, err = s.cur().write([]byte(patch), append(args, "-")...)
	return nil, err
}

func (s *server) lastMessage(r *http.Request) (any, error) {
	if !s.cur().hasHead() {
		return map[string]string{"message": ""}, nil
	}
	out, err := s.cur().read("log", "-1", "--format=%B", "HEAD")
	if err != nil {
		return nil, err
	}
	return map[string]string{"message": strings.TrimRight(text(out), "\n")}, nil
}

func (s *server) doCommit(r *http.Request) (any, error) {
	var req struct {
		Message string `json:"message"`
		Amend   bool   `json:"amend"`
		Signoff bool   `json:"signoff"`
	}
	if err := decode(r, &req); err != nil {
		return nil, err
	}
	if strings.TrimSpace(req.Message) == "" {
		return nil, errors.New("the commit message is empty")
	}
	args := []string{"commit", "-F", "-", "--cleanup=strip"}
	if req.Amend {
		args = append(args, "--amend")
	}
	if req.Signoff {
		args = append(args, "--signoff")
	}
	out, err := s.cur().write([]byte(req.Message), args...)
	if err != nil {
		return nil, err
	}
	return map[string]string{"output": out}, nil
}

// ---------- branches, tags, commit operations ----------

func (s *server) checkout(r *http.Request) (any, error) {
	var req struct {
		Ref    string `json:"ref"`
		Detach bool   `json:"detach"`
		Track  string `json:"track"` // create a local branch with this name tracking Ref
	}
	if err := decode(r, &req); err != nil {
		return nil, err
	}
	ref, err := rev(req.Ref)
	if err != nil {
		return nil, err
	}
	args := []string{"checkout"}
	switch {
	case req.Track != "":
		name, err := rev(req.Track)
		if err != nil {
			return nil, err
		}
		args = append(args, "-b", name, "--track", ref)
	case req.Detach:
		args = append(args, "--detach", ref)
	default:
		args = append(args, ref)
	}
	out, err := s.cur().write(nil, append(args, "--")...)
	return map[string]string{"output": out}, err
}

func (s *server) branchCreate(r *http.Request) (any, error) {
	var req struct {
		Name     string `json:"name"`
		At       string `json:"at"`
		Checkout bool   `json:"checkout"`
	}
	if err := decode(r, &req); err != nil {
		return nil, err
	}
	name, err := rev(req.Name)
	if err != nil {
		return nil, err
	}
	at := "HEAD"
	if req.At != "" {
		if at, err = rev(req.At); err != nil {
			return nil, err
		}
	}
	if req.Checkout {
		_, err = s.cur().write(nil, "checkout", "-b", name, at, "--")
	} else {
		_, err = s.cur().write(nil, "branch", name, at)
	}
	return nil, err
}

func (s *server) branchDelete(r *http.Request) (any, error) {
	var req struct {
		Name   string `json:"name"`
		Force  bool   `json:"force"`
		Remote bool   `json:"remote"`
	}
	if err := decode(r, &req); err != nil {
		return nil, err
	}
	name, err := rev(req.Name)
	if err != nil {
		return nil, err
	}
	if req.Remote { // origin/feature -> git push origin --delete feature
		remote, branch, ok := strings.Cut(name, "/")
		if !ok {
			return nil, fmt.Errorf("not a remote branch: %s", name)
		}
		out, err := s.cur().write(nil, "push", remote, "--delete", branch)
		return map[string]string{"output": out}, err
	}
	flag := "-d"
	if req.Force {
		flag = "-D"
	}
	_, err = s.cur().write(nil, "branch", flag, name)
	return nil, err
}

func (s *server) tagCreate(r *http.Request) (any, error) {
	var req struct {
		Name    string `json:"name"`
		At      string `json:"at"`
		Message string `json:"message"`
	}
	if err := decode(r, &req); err != nil {
		return nil, err
	}
	name, err := rev(req.Name)
	if err != nil {
		return nil, err
	}
	at, err := rev(req.At)
	if err != nil {
		return nil, err
	}
	if strings.TrimSpace(req.Message) != "" {
		_, err = s.cur().write([]byte(req.Message), "tag", "-a", "-F", "-", name, at)
	} else {
		_, err = s.cur().write(nil, "tag", name, at)
	}
	return nil, err
}

func (s *server) tagDelete(r *http.Request) (any, error) {
	var req struct {
		Name string `json:"name"`
	}
	if err := decode(r, &req); err != nil {
		return nil, err
	}
	name, err := rev(req.Name)
	if err != nil {
		return nil, err
	}
	_, err = s.cur().write(nil, "tag", "-d", name)
	return nil, err
}

// commitOp runs an operation on a commit or ref picked in the history.
func (s *server) commitOp(r *http.Request) (any, error) {
	var req struct {
		Op   string `json:"op"`
		Rev  string `json:"rev"`
		Mode string `json:"mode"`
		Flag string `json:"flag"` // merge: --no-ff, --ff-only or --squash
	}
	if err := decode(r, &req); err != nil {
		return nil, err
	}
	target, err := rev(req.Rev)
	if err != nil {
		return nil, err
	}
	var args []string
	switch req.Op {
	case "cherry-pick":
		args = []string{"cherry-pick", target}
	case "revert":
		args = []string{"revert", "--no-edit", target}
	case "merge":
		args = []string{"merge", "--no-edit"}
		switch req.Flag {
		case "":
		case "--no-ff", "--ff-only", "--squash":
			args = append(args, req.Flag)
		default:
			return nil, fmt.Errorf("unknown merge option %q", req.Flag)
		}
		args = append(args, target)
	case "rebase":
		args = []string{"rebase", target}
	case "reset":
		mode := map[string]string{"soft": "--soft", "mixed": "--mixed", "hard": "--hard"}[req.Mode]
		if mode == "" {
			return nil, fmt.Errorf("unknown reset mode %q", req.Mode)
		}
		args = []string{"reset", mode, target, "--"}
	default:
		return nil, fmt.Errorf("unknown operation %q", req.Op)
	}
	out, err := s.cur().write(nil, args...)
	return map[string]string{"output": out}, err
}

func (s *server) sequencer(r *http.Request) (any, error) {
	var req struct {
		Op     string `json:"op"`     // merge, rebase, cherry-pick, revert
		Action string `json:"action"` // continue, abort, skip
	}
	if err := decode(r, &req); err != nil {
		return nil, err
	}
	switch req.Op {
	case "merge", "rebase", "cherry-pick", "revert":
	default:
		return nil, fmt.Errorf("unknown operation %q", req.Op)
	}
	switch req.Action {
	case "continue", "abort", "skip":
	default:
		return nil, fmt.Errorf("unknown action %q", req.Action)
	}
	if req.Op == "merge" && req.Action == "continue" {
		out, err := s.cur().write(nil, "commit", "--no-edit")
		return map[string]string{"output": out}, err
	}
	out, err := s.cur().write(nil, req.Op, "--"+req.Action)
	return map[string]string{"output": out}, err
}

// ---------- stash ----------

func (s *server) stashes(r *http.Request) (any, error) {
	out, err := s.cur().read("stash", "list", "--format=%gd%x1f%H%x1f%at%x1f%gs")
	if err != nil {
		return nil, err
	}
	list := []map[string]any{}
	for _, line := range strings.Split(strings.TrimSpace(text(out)), "\n") {
		f := strings.SplitN(line, "\x1f", 4)
		if len(f) < 4 {
			continue
		}
		at, _ := strconv.ParseInt(f[2], 10, 64)
		list = append(list, map[string]any{"ref": f[0], "hash": f[1], "date": at, "message": f[3]})
	}
	return list, nil
}

func (s *server) stashDiff(r *http.Request) (any, error) {
	ref, err := rev(r.URL.Query().Get("ref"))
	if err != nil {
		return nil, err
	}
	out, err := s.cur().read("stash", "show", "-p", "--include-untracked", "--no-ext-diff", "--src-prefix=a/", "--dst-prefix=b/", ref)
	if err != nil {
		// git before 2.32 has no --include-untracked for show
		out, err = s.cur().read("stash", "show", "-p", "--no-ext-diff", "--src-prefix=a/", "--dst-prefix=b/", ref)
		if err != nil {
			return nil, err
		}
	}
	return diffResult(out), nil
}

func (s *server) stash(r *http.Request) (any, error) {
	var req struct {
		Action           string `json:"action"` // push, apply, pop, drop
		Ref              string `json:"ref"`
		Message          string `json:"message"`
		IncludeUntracked bool   `json:"includeUntracked"`
		KeepIndex        bool   `json:"keepIndex"`
	}
	if err := decode(r, &req); err != nil {
		return nil, err
	}
	var args []string
	switch req.Action {
	case "push":
		args = []string{"stash", "push"}
		if req.IncludeUntracked {
			args = append(args, "--include-untracked")
		}
		if req.KeepIndex {
			args = append(args, "--keep-index")
		}
		if m := strings.TrimSpace(req.Message); m != "" {
			args = append(args, "-m", m)
		}
	case "apply", "pop", "drop":
		ref, err := rev(req.Ref)
		if err != nil {
			return nil, err
		}
		args = []string{"stash", req.Action}
		if req.Action != "drop" {
			args = append(args, "--index")
		}
		args = append(args, ref)
	default:
		return nil, fmt.Errorf("unknown stash action %q", req.Action)
	}
	out, err := s.cur().write(nil, args...)
	if err != nil && req.Action != "push" && req.Action != "drop" && strings.Contains(err.Error(), "index") {
		// --index fails when the stashed index can't be restored; fall back
		out, err = s.cur().write(nil, append(args[:2:2], args[3:]...)...)
	}
	return map[string]string{"output": out}, err
}

// ---------- remotes ----------

const remoteTimeout = 5 * time.Minute

// remote runs fetch, pull or push with the options chosen in the UI.
func (s *server) remote(r *http.Request) (any, error) {
	var req struct {
		Op        string `json:"op"`        // fetch, pull, push
		Remote    string `json:"remote"`    // fetch: one remote; empty means all
		Prune     bool   `json:"prune"`     // fetch -p
		PruneTags bool   `json:"pruneTags"` // fetch -P
		Tags      bool   `json:"tags"`      // fetch --tags
		Mode      string `json:"mode"`      // pull: "", rebase, ff-only, merge
		Autostash bool   `json:"autostash"` // pull --autostash
		To        string `json:"to"`        // push: branch on Remote; empty pushes as git would
		Track     bool   `json:"track"`     // push -u
		Force     bool   `json:"force"`     // push --force-with-lease
	}
	if err := decode(r, &req); err != nil {
		return nil, err
	}
	repo := s.cur()
	out, _ := repo.read("remote")
	remotes := strings.Fields(string(out))
	if len(remotes) == 0 {
		return nil, errors.New("this repository has no remote")
	}
	var args []string
	switch req.Op {
	case "fetch":
		args = []string{"fetch"}
		if req.Remote == "" {
			args = append(args, "--all")
		} else if !slices.Contains(remotes, req.Remote) {
			return nil, fmt.Errorf("unknown remote %q", req.Remote)
		}
		if req.Prune || req.PruneTags {
			args = append(args, "--prune")
		}
		if req.PruneTags {
			args = append(args, "--prune-tags")
		}
		if req.Tags {
			args = append(args, "--tags")
		}
		if req.Remote != "" {
			args = append(args, req.Remote)
		}
	case "pull":
		args = []string{"pull"}
		switch req.Mode {
		case "":
		case "rebase":
			args = append(args, "--rebase")
		case "ff-only":
			args = append(args, "--ff-only")
		case "merge":
			args = append(args, "--no-rebase")
		default:
			return nil, fmt.Errorf("unknown pull mode %q", req.Mode)
		}
		if req.Autostash {
			args = append(args, "--autostash")
		}
	case "push":
		args = []string{"push"}
		if req.To != "" {
			if !slices.Contains(remotes, req.Remote) {
				return nil, fmt.Errorf("unknown remote %q", req.Remote)
			}
			if _, err := repo.read("check-ref-format", "refs/heads/"+req.To); err != nil || strings.HasPrefix(req.To, "-") {
				return nil, fmt.Errorf("%q is not a valid branch name", req.To)
			}
			if req.Track {
				args = append(args, "-u")
			}
			if req.Force {
				args = append(args, "--force-with-lease")
			}
			args = append(args, req.Remote, "HEAD:refs/heads/"+req.To)
		} else if _, err := repo.read("rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}"); err != nil {
			remote := remotes[0]
			if slices.Contains(remotes, "origin") {
				remote = "origin"
			}
			args = []string{"push", "-u", remote, "HEAD"}
		}
	default:
		return nil, fmt.Errorf("unknown remote operation %q", req.Op)
	}
	res, err := repo.writeSlow(remoteTimeout, args...)
	return map[string]string{"output": res, "command": "git " + strings.Join(args, " ")}, err
}
