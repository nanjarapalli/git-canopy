package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"os"
	"path"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"
)

// Looking up the newest versions on the public registries: npm, the Go
// module proxy and PyPI. Only package names are sent, and only after the
// user agreed; private and local packages are never looked up.

var registryClient = &http.Client{Timeout: 15 * time.Second}

type latestInfo struct {
	version string
	err     string
	at      time.Time
}

var (
	latestMu    sync.Mutex
	latestCache = map[string]latestInfo{}
)

const latestTTL = time.Hour

func depsFile() string {
	if f := recentFile(); f != "" {
		return filepath.Join(filepath.Dir(f), "packages.json")
	}
	return ""
}

func depsConsent() bool {
	var s struct {
		Consent bool `json:"consent"`
	}
	if f := depsFile(); f != "" {
		if b, err := os.ReadFile(f); err == nil {
			_ = json.Unmarshal(b, &s)
		}
	}
	return s.Consent
}

// depsSettings records that the user agreed to look up versions.
func (s *server) depsSettings(r *http.Request) (any, error) {
	var req struct {
		Consent bool `json:"consent"`
	}
	if err := decode(r, &req); err != nil {
		return nil, err
	}
	f := depsFile()
	if f == "" {
		return nil, errors.New("no folder to save settings in")
	}
	b, _ := json.Marshal(map[string]bool{"consent": req.Consent})
	if err := os.MkdirAll(filepath.Dir(f), 0o755); err != nil {
		return nil, err
	}
	return nil, os.WriteFile(f, b, 0o644)
}

// depsList: the package files and their packages, without looking anything up.
func (s *server) depsList(r *http.Request) (any, error) {
	files := s.cur().findDepFiles()
	if files == nil {
		files = []depFile{}
	}
	return map[string]any{"files": files, "consent": depsConsent()}, nil
}

// depsCheck looks up the newest version of every package.
func (s *server) depsCheck(r *http.Request) (any, error) {
	if !depsConsent() {
		return nil, errors.New("looking up package versions is not turned on")
	}
	fresh := r.URL.Query().Get("fresh") == "1"
	files := s.cur().findDepFiles()
	ctx, cancel := context.WithTimeout(r.Context(), 90*time.Second)
	defer cancel()

	type job struct{ f, p int }
	jobs := make(chan job)
	var wg sync.WaitGroup
	for w := 0; w < 8; w++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for j := range jobs {
				f := &files[j.f]
				p := &f.Packages[j.p]
				p.Latest, p.Error = latest(ctx, f.Ecosystem, p.Name, p.Current, fresh)
				if p.Error == "" {
					p.Update = updateKind(p.Current, p.Latest)
				}
			}
		}()
	}
	for fi := range files {
		for pi := range files[fi].Packages {
			if files[fi].Packages[pi].Skip == "" {
				jobs <- job{fi, pi}
			}
		}
	}
	close(jobs)
	wg.Wait()

	sum := map[string]int{}
	for fi := range files {
		f := &files[fi]
		for pi := range f.Packages {
			p := &f.Packages[pi]
			p.URL = pkgURL(f.Ecosystem, p.Name)
			if p.Skip != "" {
				sum["skipped"]++
				continue
			}
			sum["checked"]++
			if p.Update == "patch" || p.Update == "minor" || p.Update == "major" {
				sum["outdated"]++
				sum[p.Update]++
				if p.Edit == "" {
					p.Command = updateCommand(f, p)
				}
			}
		}
	}
	if files == nil {
		files = []depFile{}
	}
	return map[string]any{"files": files, "summary": sum}, nil
}

func latest(ctx context.Context, eco, name, current string, fresh bool) (string, string) {
	key := eco + ":" + name + ":" + majorOf(eco, name, current)
	latestMu.Lock()
	c, ok := latestCache[key]
	latestMu.Unlock()
	if ok && !fresh && time.Since(c.at) < latestTTL {
		return c.version, c.err
	}
	v, err := lookup(ctx, eco, name, current)
	info := latestInfo{version: v, at: time.Now()}
	if err != nil {
		info.err = err.Error()
	}
	latestMu.Lock()
	latestCache[key] = info
	latestMu.Unlock()
	return info.version, info.err
}

// majorOf keys the Go cache: a module's next major is another path.
func majorOf(eco, name, current string) string {
	if eco != "go" {
		return ""
	}
	return current
}

func lookup(ctx context.Context, eco, name, current string) (string, error) {
	switch eco {
	case "npm":
		var out struct {
			Version string `json:"version"`
		}
		err := registryJSON(ctx, "https://registry.npmjs.org/"+strings.Replace(url.PathEscape(name), "%40", "@", 1)+"/latest", &out)
		return out.Version, err
	case "python":
		var out struct {
			Info struct {
				Version string `json:"version"`
			} `json:"info"`
		}
		err := registryJSON(ctx, "https://pypi.org/pypi/"+url.PathEscape(pyNormalize(name))+"/json", &out)
		return out.Info.Version, err
	case "go":
		v, err := goLatest(ctx, name)
		if err != nil {
			return "", err
		}
		// a new major version lives under a new path: name/v2, name/v3, …
		base, major := goMajor(name)
		for next := major + 1; next <= major+5; next++ {
			nv, err := goLatest(ctx, base+"/v"+strconv.Itoa(next))
			if err != nil {
				break
			}
			v = nv
		}
		return v, nil
	}
	return "", fmt.Errorf("unknown package type %s", eco)
}

func goLatest(ctx context.Context, mod string) (string, error) {
	var out struct {
		Version string `json:"Version"`
	}
	err := registryJSON(ctx, "https://proxy.golang.org/"+goEscape(mod)+"/@latest", &out)
	return out.Version, err
}

var goMajorRe = regexp.MustCompile(`^(.*)/v(\d+)$`)

func goMajor(mod string) (string, int) {
	if m := goMajorRe.FindStringSubmatch(mod); m != nil {
		n, _ := strconv.Atoi(m[2])
		return m[1], n
	}
	return mod, 1
}

// goEscape: the module proxy writes capitals as !lowercase.
func goEscape(mod string) string {
	var b strings.Builder
	for _, c := range mod {
		if c >= 'A' && c <= 'Z' {
			b.WriteByte('!')
			c += 'a' - 'A'
		}
		b.WriteRune(c)
	}
	return b.String()
}

func pyNormalize(name string) string {
	return strings.ToLower(regexp.MustCompile(`[-_.]+`).ReplaceAllString(name, "-"))
}

func registryJSON(ctx context.Context, u string, v any) error {
	req, _ := http.NewRequestWithContext(ctx, "GET", u, nil)
	req.Header.Set("User-Agent", "canopy (git UI)")
	req.Header.Set("Accept", "application/json")
	res, err := registryClient.Do(req)
	if err != nil {
		return errors.New("registry not reachable")
	}
	defer res.Body.Close()
	switch {
	case res.StatusCode == 404 || res.StatusCode == 410:
		return errors.New("not found")
	case res.StatusCode != 200:
		return fmt.Errorf("registry answered %s", res.Status)
	}
	return json.NewDecoder(res.Body).Decode(v)
}

func pkgURL(eco, name string) string {
	switch eco {
	case "npm":
		return "https://www.npmjs.com/package/" + name + "?activeTab=versions"
	case "go":
		return "https://pkg.go.dev/" + name + "?tab=versions"
	case "python":
		return "https://pypi.org/project/" + pyNormalize(name) + "/#history"
	}
	return ""
}

// updateCommand: the command that updates one package, run in its folder.
func updateCommand(f *depFile, p *depPkg) string {
	dir := path.Dir(f.Path)
	cd := ""
	if dir != "." {
		cd = "cd " + shellQuote(dir) + " && "
	}
	at := shellQuote(p.Name + "@" + p.Latest)
	dev := ""
	switch f.Tool {
	case "npm":
		if p.Dev {
			dev = " -D"
		}
		return cd + "npm install" + dev + " " + at
	case "pnpm":
		if p.Dev {
			dev = " -D"
		}
		return cd + "pnpm add" + dev + " " + at
	case "yarn":
		if p.Dev {
			dev = " -D"
		}
		return cd + "yarn add" + dev + " " + at
	case "bun":
		if p.Dev {
			dev = " -d"
		}
		return cd + "bun add" + dev + " " + at
	case "go":
		base, _ := goMajor(p.Name)
		mod := p.Name
		if major := regexp.MustCompile(`^v(\d+)\.`).FindStringSubmatch(p.Latest); major != nil && major[1] != "0" && major[1] != "1" {
			mod = base + "/v" + major[1] // imports change too
		}
		return cd + "go get " + shellQuote(mod+"@"+p.Latest)
	case "poetry":
		return cd + "poetry add " + shellQuote(p.Name+"@^"+p.Latest)
	case "uv":
		return cd + "uv add " + shellQuote(p.Name+">="+p.Latest)
	default:
		if strings.HasPrefix(path.Base(f.Path), "requirements") {
			return cd + "pip install -U " + shellQuote(p.Name+"=="+p.Latest) + "  # then update " + path.Base(f.Path)
		}
		return cd + "pip install -U " + shellQuote(p.Name)
	}
}
