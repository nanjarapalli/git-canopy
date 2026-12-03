package main

import (
	"encoding/json"
	"os"
	"os/exec"
	"path"
	"regexp"
	"sort"
	"strconv"
	"strings"
)

// Package files: which projects a repository has and the packages they
// use. Reading them needs no network; deps_check.go looks up new versions.

type depPkg struct {
	Name    string `json:"name"`
	Spec    string `json:"spec"`    // as written, e.g. ^18.2.0
	Current string `json:"current"` // installed or lowest allowed version; "" = any
	Dev     bool   `json:"dev,omitempty"`
	Skip    string `json:"skip,omitempty"`    // why it isn't looked up: private, local, …
	Catalog string `json:"catalog,omitempty"` // pnpm catalog the version comes from
	Edit    string `json:"edit,omitempty"`    // where to change the version: path:line
	// filled in by the check
	Latest  string `json:"latest,omitempty"`
	Update  string `json:"update,omitempty"` // none, patch, minor, major, newer, unknown
	Command string `json:"command,omitempty"`
	URL     string `json:"url,omitempty"`
	Error   string `json:"error,omitempty"`
}

type depFile struct {
	Path      string   `json:"path"`      // e.g. web/package.json
	Ecosystem string   `json:"ecosystem"` // npm, go, python
	Tool      string   `json:"tool"`      // npm, pnpm, yarn, go, pip, poetry, uv
	Changed   int64    `json:"changed"`   // last commit touching the file (unix)
	Packages  []depPkg `json:"packages"`
	Note      string   `json:"note,omitempty"`
}

var depNames = map[string]string{"package.json": "npm", "go.mod": "go", "pyproject.toml": "python"}

// findDepFiles lists the tracked package files.
func (r *Repo) findDepFiles() []depFile {
	out, err := r.read("ls-files", "-z", "--cached", "--others", "--exclude-standard")
	if err != nil {
		return nil
	}
	tracked := map[string]bool{}
	var files []depFile
	localNpm := map[string]bool{} // names of the repository's own npm packages
	for _, p := range strings.Split(text(out), "\x00") {
		if p == "" {
			continue
		}
		tracked[p] = true
		base := path.Base(p)
		eco := depNames[base]
		if eco == "" && strings.HasPrefix(base, "requirements") && strings.HasSuffix(base, ".txt") {
			eco = "python"
		}
		if eco == "" || strings.Contains("/"+p, "/node_modules/") || strings.Contains("/"+p, "/vendor/") {
			continue
		}
		files = append(files, depFile{Path: p, Ecosystem: eco})
	}
	for i := range files {
		f := &files[i]
		data, err := r.readWorkFile(f.Path)
		if err != nil {
			continue
		}
		if f.Ecosystem == "npm" {
			var pj struct {
				Name string `json:"name"`
			}
			if json.Unmarshal(data, &pj) == nil && pj.Name != "" {
				localNpm[pj.Name] = true
			}
		}
	}
	for i := range files {
		f := &files[i]
		data, err := r.readWorkFile(f.Path)
		if err != nil {
			f.Note = err.Error()
			continue
		}
		dir := path.Dir(f.Path)
		switch {
		case f.Ecosystem == "npm":
			f.Tool = npmTool(dir, tracked)
			f.Packages, f.Note = r.parsePackageJSON(data, dir, localNpm, tracked)
		case f.Ecosystem == "go":
			f.Tool = "go"
			f.Packages = parseGoMod(data)
		case strings.HasSuffix(f.Path, ".toml"):
			f.Tool = "pip"
			if tracked[path.Join(dir, "poetry.lock")] {
				f.Tool = "poetry"
			} else if tracked[path.Join(dir, "uv.lock")] {
				f.Tool = "uv"
			}
			f.Packages, f.Note = parsePyproject(string(data))
		default:
			f.Tool = "pip"
			f.Packages, f.Note = parseRequirements(string(data))
		}
		if o, err := r.read("log", "-1", "--format=%ct", "--", f.Path); err == nil {
			f.Changed, _ = strconv.ParseInt(strings.TrimSpace(string(o)), 10, 64)
		}
	}
	// a pyproject.toml without packages (only build settings) says nothing
	kept := files[:0]
	for _, f := range files {
		if len(f.Packages) > 0 || f.Note != "" {
			kept = append(kept, f)
		}
	}
	return kept
}

func (r *Repo) readWorkFile(p string) ([]byte, error) {
	full, err := r.inRepo(p)
	if err != nil {
		return nil, err
	}
	return os.ReadFile(full)
}

func npmTool(dir string, tracked map[string]bool) string {
	for d := dir; ; d = path.Dir(d) {
		switch {
		case tracked[path.Join(d, "pnpm-lock.yaml")]:
			return "pnpm"
		case tracked[path.Join(d, "yarn.lock")]:
			return "yarn"
		case tracked[path.Join(d, "bun.lockb")], tracked[path.Join(d, "bun.lock")]:
			return "bun"
		case tracked[path.Join(d, "package-lock.json")]:
			return "npm"
		}
		if d == "." || d == "/" {
			return "npm"
		}
	}
}

// ---------- npm ----------

func (r *Repo) parsePackageJSON(data []byte, dir string, local, tracked map[string]bool) ([]depPkg, string) {
	var pj struct {
		Deps    map[string]string `json:"dependencies"`
		DevDeps map[string]string `json:"devDependencies"`
	}
	if err := json.Unmarshal(data, &pj); err != nil {
		return nil, "can't read: " + err.Error()
	}
	registry, scopes := r.npmrc(dir)
	installed := r.npmLock(dir)
	for k, v := range r.pnpmLock(dir, tracked) {
		installed[k] = v
	}
	var catalogs *pnpmCatalogs
	if strings.Contains(string(data), `"catalog:`) {
		catalogs = r.pnpmCatalogs(dir, tracked)
	}
	var pkgs []depPkg
	add := func(m map[string]string, dev bool) {
		for name, spec := range m {
			p := depPkg{Name: name, Spec: spec, Dev: dev}
			s := strings.TrimSpace(spec)
			if strings.HasPrefix(s, "catalog:") {
				// the version is in pnpm-workspace.yaml
				e, cat, ok := catalogs.resolve(s, name)
				p.Catalog = cat
				if !ok {
					p.Skip = "catalog"
					pkgs = append(pkgs, p)
					continue
				}
				s = e.Spec
				p.Spec = e.Spec
				p.Edit = catalogs.where(e)
			}
			switch {
			case local[name]:
				p.Skip = "local"
			case registry != "":
				p.Skip = "private"
			case strings.HasPrefix(name, "@") && scopes[strings.SplitN(name, "/", 2)[0]]:
				p.Skip = "private"
			case strings.HasPrefix(s, "workspace:"), strings.HasPrefix(s, "file:"), strings.HasPrefix(s, "link:"), strings.HasPrefix(s, "portal:"):
				p.Skip = "local"
			case strings.Contains(s, "://"), strings.HasPrefix(s, "git"), strings.HasPrefix(s, "github:"), strings.Contains(s, "/") && !strings.HasPrefix(s, "npm:"):
				p.Skip = "git"
			case strings.HasPrefix(s, "npm:"):
				p.Skip = "alias"
			}
			if v := installed[name]; v != "" {
				p.Current = v
			} else {
				p.Current = lowestVersion(s)
			}
			pkgs = append(pkgs, p)
		}
	}
	add(pj.Deps, false)
	add(pj.DevDeps, true)
	sortPkgs(pkgs)
	return pkgs, ""
}

// npmrc: a registry other than npm's, and scopes with their own registry,
// from .npmrc files in the project folder and above.
func (r *Repo) npmrc(dir string) (string, map[string]bool) {
	registry := ""
	scopes := map[string]bool{}
	re := regexp.MustCompile(`(?m)^\s*(@[^:\s]+):registry\s*=`)
	for d := dir; ; d = path.Dir(d) {
		if b, err := r.readWorkFile(path.Join(d, ".npmrc")); err == nil {
			for _, m := range re.FindAllStringSubmatch(string(b), -1) {
				scopes[m[1]] = true
			}
			for _, l := range strings.Split(string(b), "\n") {
				k, v, ok := strings.Cut(strings.TrimSpace(l), "=")
				if ok && strings.TrimSpace(k) == "registry" && !strings.Contains(v, "registry.npmjs.org") {
					registry = strings.TrimSpace(v)
				}
			}
		}
		if d == "." || d == "/" {
			break
		}
	}
	return registry, scopes
}

// npmLock reads installed versions from package-lock.json, if any.
func (r *Repo) npmLock(dir string) map[string]string {
	got := map[string]string{}
	for d := dir; ; d = path.Dir(d) {
		if b, err := r.readWorkFile(path.Join(d, "package-lock.json")); err == nil {
			var lock struct {
				Packages map[string]struct {
					Version string `json:"version"`
				} `json:"packages"`
			}
			if json.Unmarshal(b, &lock) == nil {
				rel := strings.TrimPrefix(strings.TrimPrefix(dir, d), "/")
				for k, v := range lock.Packages {
					name, ok := strings.CutPrefix(k, "node_modules/")
					if rel != "" {
						if n, ok2 := strings.CutPrefix(k, rel+"/node_modules/"); ok2 {
							name, ok = n, true
						} else if _, seen := got[name]; seen {
							continue // the project's own copy wins over the hoisted one
						}
					}
					if ok && !strings.Contains(name, "/node_modules/") && v.Version != "" {
						got[name] = v.Version
					}
				}
			}
			return got
		}
		if d == "." || d == "/" {
			return got
		}
	}
}

// ---------- Go ----------

func parseGoMod(data []byte) []depPkg {
	var pkgs []depPkg
	replaced := map[string]bool{}
	private := goPrivate()
	inBlock := ""
	for _, raw := range strings.Split(string(data), "\n") {
		l := strings.TrimSpace(raw)
		comment := ""
		if i := strings.Index(l, "//"); i >= 0 {
			l, comment = strings.TrimSpace(l[:i]), l[i:]
		}
		switch {
		case l == ")":
			inBlock = ""
			continue
		case strings.HasSuffix(l, "("):
			inBlock = strings.TrimSpace(strings.TrimSuffix(l, "("))
			continue
		}
		kind := inBlock
		if kind == "" {
			f := strings.Fields(l)
			if len(f) == 0 {
				continue
			}
			kind, l = f[0], strings.TrimSpace(strings.TrimPrefix(l, f[0]))
		}
		f := strings.Fields(l)
		switch kind {
		case "replace":
			if i := slicesIndex(f, "=>"); i > 0 {
				target := f[i+1:]
				if len(target) == 1 || strings.HasPrefix(target[0], ".") || strings.HasPrefix(target[0], "/") {
					replaced[f[0]] = true // a local folder
				}
			}
		case "require":
			if len(f) < 2 || strings.Contains(comment, "indirect") {
				continue
			}
			p := depPkg{Name: f[0], Spec: f[1], Current: f[1]}
			first := strings.SplitN(f[0], "/", 2)[0]
			if !strings.Contains(first, ".") {
				p.Skip = "local"
			} else if matchGlobs(private, f[0]) {
				p.Skip = "private"
			}
			pkgs = append(pkgs, p)
		}
	}
	for i := range pkgs {
		if replaced[pkgs[i].Name] {
			pkgs[i].Skip = "local"
		}
	}
	sortPkgs(pkgs)
	return pkgs
}

func slicesIndex(f []string, s string) int {
	for i, x := range f {
		if x == s {
			return i
		}
	}
	return -1
}

// goPrivate: GOPRIVATE and GONOPROXY patterns, from the environment or go env.
func goPrivate() []string {
	v := os.Getenv("GOPRIVATE") + "," + os.Getenv("GONOPROXY")
	if strings.Trim(v, ",") == "" {
		if out, err := exec.Command("go", "env", "GOPRIVATE", "GONOPROXY").Output(); err == nil {
			v = strings.ReplaceAll(string(out), "\n", ",")
		}
	}
	var pats []string
	for _, p := range strings.Split(v, ",") {
		if p = strings.TrimSpace(p); p != "" {
			pats = append(pats, p)
		}
	}
	return pats
}

// matchGlobs works like go's module path patterns: each pattern matches a
// path prefix, element by element.
func matchGlobs(pats []string, mod string) bool {
	elems := strings.Split(mod, "/")
	for _, pat := range pats {
		n := strings.Count(pat, "/") + 1
		if n > len(elems) {
			continue
		}
		if ok, _ := path.Match(pat, strings.Join(elems[:n], "/")); ok {
			return true
		}
	}
	return false
}

// ---------- Python ----------

var pyName = regexp.MustCompile(`^\s*([A-Za-z0-9][A-Za-z0-9._-]*)\s*(\[[^\]]*\])?\s*(.*)$`)

// parseRequirement reads "name[extra]>=1.2; marker".
func parseRequirement(s string) (depPkg, bool) {
	s, _, _ = strings.Cut(s, ";")
	s, _, _ = strings.Cut(s, " #")
	m := pyName.FindStringSubmatch(s)
	if m == nil || strings.Contains(s, "://") || strings.Contains(s, " @ ") {
		return depPkg{}, false
	}
	spec := strings.TrimSpace(m[3])
	p := depPkg{Name: m[1], Spec: spec}
	for _, part := range strings.Split(spec, ",") {
		part = strings.TrimSpace(part)
		for _, op := range []string{"==", "~=", ">="} {
			if v, ok := strings.CutPrefix(part, op); ok && p.Current == "" {
				p.Current = strings.TrimSpace(strings.TrimSuffix(v, ".*"))
			}
		}
	}
	return p, true
}

func parseRequirements(s string) ([]depPkg, string) {
	private := ""
	var pkgs []depPkg
	for _, l := range strings.Split(s, "\n") {
		l = strings.TrimSpace(l)
		if strings.HasPrefix(l, "--index-url") || strings.HasPrefix(l, "--extra-index-url") || strings.HasPrefix(l, "-i ") {
			private = "private"
		}
		if l == "" || strings.HasPrefix(l, "#") || strings.HasPrefix(l, "-") {
			continue
		}
		if p, ok := parseRequirement(l); ok {
			pkgs = append(pkgs, p)
		}
	}
	for i := range pkgs {
		pkgs[i].Skip = private
	}
	sortPkgs(pkgs)
	return pkgs, ""
}

var tomlStr = regexp.MustCompile(`"([^"]*)"|'([^']*)'`)

// parsePyproject reads [project] dependencies and optional-dependencies,
// and Poetry's dependency tables. Not a full TOML reader: enough for these.
func parsePyproject(s string) ([]depPkg, string) {
	var pkgs []depPkg
	private := ""
	table := ""
	inArray := false
	dev := false
	for _, raw := range strings.Split(s, "\n") {
		l := strings.TrimSpace(raw)
		if i := strings.Index(l, " #"); i >= 0 && !strings.Contains(l[:i], `"`) {
			l = strings.TrimSpace(l[:i])
		}
		if strings.HasPrefix(l, "[") && !inArray {
			table = strings.Trim(l, "[] ")
			if table == "tool.poetry.source" || table == "tool.uv.index" || strings.HasPrefix(table, "tool.pdm.source") {
				private = "private"
			}
			continue
		}
		if inArray {
			for _, m := range tomlStr.FindAllStringSubmatch(l, -1) {
				if p, ok := parseRequirement(m[1] + m[2]); ok {
					p.Dev = dev
					pkgs = append(pkgs, p)
				}
			}
			if strings.Contains(l, "]") {
				inArray = false
			}
			continue
		}
		key, val, ok := strings.Cut(l, "=")
		if !ok {
			continue
		}
		key, val = strings.Trim(strings.TrimSpace(key), `"'`), strings.TrimSpace(val)
		switch {
		case (table == "project" && key == "dependencies") || table == "project.optional-dependencies" || table == "dependency-groups":
			dev = table != "project"
			if strings.HasPrefix(val, "[") {
				for _, m := range tomlStr.FindAllStringSubmatch(val, -1) {
					if p, ok := parseRequirement(m[1] + m[2]); ok {
						p.Dev = dev
						pkgs = append(pkgs, p)
					}
				}
				inArray = !strings.Contains(val, "]")
			}
		case table == "tool.poetry.dependencies" || table == "tool.poetry.dev-dependencies" ||
			(strings.HasPrefix(table, "tool.poetry.group.") && strings.HasSuffix(table, ".dependencies")):
			if key == "python" {
				continue
			}
			ver := ""
			if strings.HasPrefix(val, "{") {
				if strings.Contains(val, "path") || strings.Contains(val, "git") || strings.Contains(val, "url") {
					pkgs = append(pkgs, depPkg{Name: key, Spec: val, Skip: "local", Dev: table != "tool.poetry.dependencies"})
					continue
				}
				if m := regexp.MustCompile(`version\s*=\s*["']([^"']*)`).FindStringSubmatch(val); m != nil {
					ver = m[1]
				}
			} else if m := tomlStr.FindStringSubmatch(val); m != nil {
				ver = m[1] + m[2]
			}
			pkgs = append(pkgs, depPkg{Name: key, Spec: ver, Current: lowestVersion(ver), Dev: table != "tool.poetry.dependencies"})
		}
	}
	for i := range pkgs {
		if pkgs[i].Skip == "" {
			pkgs[i].Skip = private
		}
	}
	sortPkgs(pkgs)
	return pkgs, ""
}

// ---------- versions ----------

var firstVersion = regexp.MustCompile(`v?(\d+(?:\.\d+){0,2})`)

// lowestVersion: the version a range starts at: ^1.2.3, ~1.2, >=1.2 → 1.2.x.
func lowestVersion(spec string) string {
	s := strings.TrimSpace(spec)
	if s == "" || s == "*" || s == "latest" || strings.HasPrefix(s, "<") {
		return ""
	}
	s = strings.SplitN(s, "||", 2)[0]
	if m := firstVersion.FindStringSubmatch(s); m != nil {
		return m[1]
	}
	return ""
}

// parseVersion: major, minor, patch and whether it is a pre-release.
func parseVersion(v string) ([3]int, bool, bool) {
	var n [3]int
	v = strings.TrimPrefix(strings.TrimSpace(v), "v")
	v = strings.TrimSuffix(v, "+incompatible")
	pre := strings.ContainsAny(v, "-+") || regexp.MustCompile(`\d(a|b|rc|dev)\d*`).MatchString(v)
	core := v
	if i := strings.IndexAny(v, "-+"); i >= 0 {
		core = v[:i]
	}
	parts := strings.Split(core, ".")
	if len(parts) == 0 || parts[0] == "" {
		return n, pre, false
	}
	for i := 0; i < 3 && i < len(parts); i++ {
		d := regexp.MustCompile(`^\d+`).FindString(parts[i])
		if d == "" {
			return n, pre, false
		}
		n[i], _ = strconv.Atoi(d)
	}
	return n, pre, true
}

// updateKind compares the current version with the latest.
func updateKind(current, latest string) string {
	if latest == "" {
		return "unknown"
	}
	if current == "" {
		return "unpinned"
	}
	c, _, ok1 := parseVersion(current)
	l, _, ok2 := parseVersion(latest)
	if !ok1 || !ok2 {
		if strings.TrimPrefix(current, "v") == strings.TrimPrefix(latest, "v") {
			return "none"
		}
		return "unknown"
	}
	switch {
	case l[0] > c[0]:
		return "major"
	case l[0] < c[0]:
		return "none"
	case l[1] > c[1]:
		if c[0] == 0 {
			return "major" // 0.x: a minor step may break things
		}
		return "minor"
	case l[1] < c[1]:
		return "none"
	case l[2] > c[2]:
		return "patch"
	}
	return "none"
}

// sortPkgs: dependencies first, then dev ones, each by name.
func sortPkgs(p []depPkg) {
	sort.SliceStable(p, func(i, j int) bool {
		if p[i].Dev != p[j].Dev {
			return !p[i].Dev
		}
		return strings.ToLower(p[i].Name) < strings.ToLower(p[j].Name)
	})
}

func shellQuote(s string) string {
	if regexp.MustCompile(`^[A-Za-z0-9@._/:=^~<>-]+$`).MatchString(s) && !strings.ContainsAny(s, "<>") {
		return s
	}
	return "'" + strings.ReplaceAll(s, "'", `'\''`) + "'"
}
