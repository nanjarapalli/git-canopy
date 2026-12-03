package main

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"time"
)

// Updates come from the project's GitHub releases. CANOPY_UPDATE_URL
// points somewhere else (a test server, a mirror).
const releasesAPI = "https://api.github.com/repos/nanjarapalli/gitcanopy/releases/latest"

// The last release that can't restart on the same port and key.
const lastWithoutHandover = "0.8.0"

func updateURL() string {
	if u := os.Getenv("CANOPY_UPDATE_URL"); u != "" {
		return u
	}
	return releasesAPI
}

type release struct {
	Tag    string `json:"tag_name"`
	Body   string `json:"body"`
	Page   string `json:"html_url"`
	Assets []struct {
		Name string `json:"name"`
		URL  string `json:"browser_download_url"`
		Size int64  `json:"size"`
	} `json:"assets"`
}

func (r *release) asset(name string) (string, int64) {
	for _, a := range r.Assets {
		if a.Name == name {
			return a.URL, a.Size
		}
	}
	return "", 0
}

// assetName is this program's file in a release.
func assetName() string {
	n := "git-canopy-" + runtime.GOOS + "-" + runtime.GOARCH
	if runtime.GOOS == "windows" {
		n += ".exe"
	}
	return n
}

// semver turns "v1.2.3" or "1.2.3-test" into comparable numbers.
func semver(v string) ([3]int, bool) {
	var out [3]int
	v = strings.TrimPrefix(strings.TrimSpace(v), "v")
	if i := strings.IndexAny(v, "-+"); i >= 0 {
		v = v[:i]
	}
	parts := strings.Split(v, ".")
	if len(parts) != 3 {
		return out, false
	}
	for i, p := range parts {
		n, err := strconv.Atoi(p)
		if err != nil {
			return out, false
		}
		out[i] = n
	}
	return out, true
}

func newer(latest, current string) bool {
	l, ok1 := semver(latest)
	c, ok2 := semver(current)
	if !ok1 || !ok2 {
		return false
	}
	for i := range l {
		if l[i] != c[i] {
			return l[i] > c[i]
		}
	}
	return false
}

var httpClient = &http.Client{Timeout: 60 * time.Second}

func getJSON(url string, v any) error {
	req, _ := http.NewRequest("GET", url, nil)
	req.Header.Set("Accept", "application/vnd.github+json")
	req.Header.Set("User-Agent", "canopy-updater")
	res, err := httpClient.Do(req)
	if err != nil {
		return err
	}
	defer res.Body.Close()
	if res.StatusCode != 200 {
		return fmt.Errorf("update server answered %s", res.Status)
	}
	return json.NewDecoder(io.LimitReader(res.Body, 4<<20)).Decode(v)
}

// download fetches url into file, at most limit bytes, and returns its SHA256.
func download(url, file string, limit int64) (string, error) {
	req, _ := http.NewRequest("GET", url, nil)
	req.Header.Set("User-Agent", "canopy-updater")
	client := &http.Client{Timeout: 10 * time.Minute}
	res, err := client.Do(req)
	if err != nil {
		return "", err
	}
	defer res.Body.Close()
	if res.StatusCode != 200 {
		return "", fmt.Errorf("download failed: %s", res.Status)
	}
	f, err := os.OpenFile(file, os.O_CREATE|os.O_TRUNC|os.O_WRONLY, 0o755)
	if err != nil {
		return "", err
	}
	h := sha256.New()
	n, err := io.Copy(io.MultiWriter(f, h), io.LimitReader(res.Body, limit+1))
	if cerr := f.Close(); err == nil {
		err = cerr
	}
	if err != nil {
		return "", err
	}
	if n > limit {
		return "", errors.New("download is larger than expected")
	}
	return hex.EncodeToString(h.Sum(nil)), nil
}

// checksum finds name's SHA256 in a SHA256SUMS file.
func checksum(sums, name string) string {
	for _, line := range strings.Split(sums, "\n") {
		f := strings.Fields(line)
		if len(f) == 2 && strings.TrimPrefix(f[1], "*") == name {
			return strings.ToLower(f[0])
		}
	}
	return ""
}

type updater struct {
	mu      sync.Mutex
	checked time.Time
	latest  *release
	err     error
}

// managed means an editor extension installed this program; the
// extension updates it, not canopy itself.
func (s *server) updateCheck(r *http.Request) (any, error) {
	u := &s.upd
	u.mu.Lock()
	defer u.mu.Unlock()
	if r.URL.Query().Get("force") == "1" || time.Since(u.checked) > 6*time.Hour {
		var rel release
		u.err = getJSON(updateURL(), &rel)
		u.latest, u.checked = &rel, time.Now()
		if u.err != nil {
			u.latest = nil
		}
	}
	res := map[string]any{"current": version, "managed": s.managed, "asset": assetName()}
	if u.err != nil {
		res["error"] = "Can't reach the update server: " + u.err.Error()
		return res, nil
	}
	rel := u.latest
	res["latest"] = strings.TrimPrefix(rel.Tag, "v")
	res["notes"] = rel.Body
	res["page"] = rel.Page
	res["newer"] = newer(rel.Tag, version)
	if _, ok := semver(version); !ok {
		res["newer"] = false
		res["reason"] = "This is a development build; it doesn't update itself."
	}
	url, _ := rel.asset(assetName())
	switch {
	case s.managed:
		res["canUpdate"] = false
		res["reason"] = "Updated by the editor extension."
	case installedWith() != "":
		res["canUpdate"] = false
		res["reason"] = "Update it with " + installedWith() + "."
	case url == "":
		res["canUpdate"] = false
		res["reason"] = "The release has no program for " + runtime.GOOS + "/" + runtime.GOARCH + "."
	default:
		if err := writable(); err != nil {
			res["canUpdate"] = false
			res["reason"] = err.Error()
		} else {
			res["canUpdate"] = true
		}
	}
	return res, nil
}

// installedWith returns the update command when a package manager
// installed this program, so canopy leaves updates to it.
func installedWith() string {
	exe, err := os.Executable()
	if err != nil {
		return ""
	}
	if resolved, err := filepath.EvalSymlinks(exe); err == nil {
		exe = resolved
	}
	return packageManager(exe)
}

func packageManager(exe string) string {
	p := strings.ToLower(strings.ReplaceAll(exe, `\`, "/"))
	switch {
	case strings.Contains(p, "/cellar/git-canopy/"):
		return "brew upgrade git-canopy"
	case strings.Contains(p, "/scoop/apps/git-canopy/"):
		return "scoop update git-canopy"
	case strings.Contains(p, "/winget/packages/nanjarapalli.gitcanopy"):
		return "winget upgrade nanjarapalli.gitcanopy"
	}
	return ""
}

func writable() error {
	exe, err := os.Executable()
	if err != nil {
		return err
	}
	f, err := os.CreateTemp(filepath.Dir(exe), ".canopy-write-test-*")
	if err != nil {
		return fmt.Errorf("canopy can't write to %s; download the new version yourself", filepath.Dir(exe))
	}
	name := f.Name()
	f.Close()
	return os.Remove(name)
}

// updateApply downloads the newer program, checks its SHA256 against the
// release's SHA256SUMS, puts it in place of this one and restarts on the
// same address and key, so the page simply reloads.
func (s *server) updateApply(r *http.Request) (any, error) {
	if s.managed {
		return nil, errors.New("the editor extension updates canopy")
	}
	if cmd := installedWith(); cmd != "" {
		return nil, errors.New("update canopy with " + cmd)
	}
	u := &s.upd
	u.mu.Lock()
	rel := u.latest
	u.mu.Unlock()
	if rel == nil {
		return nil, errors.New("check for updates first")
	}
	if !newer(rel.Tag, version) {
		return nil, errors.New("you already have the newest version")
	}
	url, size := rel.asset(assetName())
	sumsURL, _ := rel.asset("SHA256SUMS")
	if url == "" || sumsURL == "" {
		return nil, errors.New("the release is missing this program or its checksums")
	}
	exe, err := os.Executable()
	if err != nil {
		return nil, err
	}
	if resolved, err := filepath.EvalSymlinks(exe); err == nil {
		exe = resolved
	}
	dir := filepath.Dir(exe)
	sumsFile := filepath.Join(dir, ".canopy-SHA256SUMS")
	defer os.Remove(sumsFile)
	if _, err := download(sumsURL, sumsFile, 1<<20); err != nil {
		return nil, err
	}
	sums, _ := os.ReadFile(sumsFile)
	want := checksum(string(sums), assetName())
	if want == "" {
		return nil, errors.New("no checksum for this program in the release")
	}
	limit := size
	if limit <= 0 || limit > 300<<20 {
		limit = 300 << 20
	}
	tmp := filepath.Join(dir, ".canopy-update.tmp")
	got, err := download(url, tmp, limit)
	if err != nil {
		os.Remove(tmp)
		return nil, err
	}
	if got != want {
		os.Remove(tmp)
		return nil, errors.New("the download doesn't match its checksum; nothing was changed")
	}
	// A running program can't be overwritten on Windows, but it can be
	// renamed; the old copy is removed at the next start.
	old := exe + ".old"
	os.Remove(old)
	if err := os.Rename(exe, old); err != nil {
		os.Remove(tmp)
		return nil, err
	}
	if err := os.Rename(tmp, exe); err != nil {
		os.Rename(old, exe) // put it back
		os.Remove(tmp)
		return nil, err
	}
	if runtime.GOOS != "windows" {
		os.Remove(old)
	}
	// Releases up to 0.8.0 can't take over the port and key, so they are
	// not restarted: canopy stops and the user opens it again.
	handover := newer(rel.Tag, lastWithoutHandover)
	go func() {
		time.Sleep(400 * time.Millisecond) // let this answer reach the page
		if handover {
			s.restart(exe)
		}
		s.mu.Lock()
		os.Exit(0)
	}()
	return map[string]any{"version": strings.TrimPrefix(rel.Tag, "v"), "restart": handover}, nil
}

// restart starts the new program on the same port with the same key, then
// exits. The page keeps polling and reloads when the new version answers.
func (s *server) restart(exe string) {
	s.mu.Lock() // wait for a running git command
	_, port, _ := net.SplitHostPort(s.addr)
	args := []string{"--no-browser", "--port", port}
	if !s.life.enabled {
		args = append(args, "--keep-running")
	}
	if s.anyHost {
		args = append(args, "--any-host")
	}
	if repo := s.cur(); repo != nil {
		args = append(args, repo.root)
	}
	cmd := exec.Command(exe, args...)
	cmd.Env = append(os.Environ(), "CANOPY_TOKEN="+s.token, "CANOPY_RESTART=1")
	cmd.Stdout, cmd.Stderr = os.Stdout, os.Stderr
	hideWindow(cmd)
	s.restarting.Store(true)
	if err := cmd.Start(); err != nil {
		fmt.Fprintln(os.Stderr, "canopy: restart failed:", err)
		s.restarting.Store(false)
		s.mu.Unlock()
		return
	}
	if s.ln != nil {
		s.ln.Close() // the new program takes the port over (it retries)
	}
	os.Exit(0)
}

// cleanupOldExe removes the copy left behind by an update on Windows.
func cleanupOldExe() {
	if exe, err := os.Executable(); err == nil {
		os.Remove(exe + ".old")
	}
}

// listen binds the address; after an update the old program may still
// hold the port for a moment, so a restart retries for a few seconds.
func listen(addr string) (net.Listener, error) {
	deadline := time.Now().Add(8 * time.Second)
	for {
		ln, err := net.Listen("tcp", addr)
		if err == nil || os.Getenv("CANOPY_RESTART") != "1" || time.Now().After(deadline) {
			return ln, err
		}
		time.Sleep(150 * time.Millisecond)
	}
}

// tokenFromEnv keeps the key across a restart, so the open page stays valid.
func tokenFromEnv() string {
	t := os.Getenv("CANOPY_TOKEN")
	os.Unsetenv("CANOPY_TOKEN")
	if len(t) == 32 {
		if _, err := hex.DecodeString(t); err == nil {
			return t
		}
	}
	return ""
}
