package main

import (
	"path"
	"strconv"
	"strings"
)

// pnpm workspaces: "catalog:" versions from pnpm-workspace.yaml, and
// installed versions from pnpm-lock.yaml. Both are read line by line; only
// the few keys needed here are understood, not YAML in general.

type catalogEntry struct {
	Spec string
	Line int // 1-based line in pnpm-workspace.yaml
}

type pnpmCatalogs struct {
	Path string                             // pnpm-workspace.yaml in the repository
	Sets map[string]map[string]catalogEntry // catalog name ("default") → package → entry
}

// yamlLine splits "  key: value # comment" into indent, key and value.
func yamlLine(l string) (int, string, string, bool) {
	t := strings.TrimLeft(l, " ")
	if t == "" || strings.HasPrefix(t, "#") || strings.HasPrefix(t, "- ") {
		return 0, "", "", false
	}
	indent := len(l) - len(t)
	var key, rest string
	if t[0] == '\'' || t[0] == '"' {
		end := strings.IndexByte(t[1:], t[0])
		if end < 0 {
			return 0, "", "", false
		}
		key, rest = t[1:end+1], t[end+2:]
		if !strings.HasPrefix(rest, ":") {
			return 0, "", "", false
		}
		rest = rest[1:]
	} else {
		k, r, ok := strings.Cut(t, ":")
		if !ok || strings.ContainsAny(k, " \t") && !strings.HasPrefix(k, "@") {
			return 0, "", "", false
		}
		key, rest = k, r
	}
	val := strings.TrimSpace(rest)
	if i := strings.Index(val, " #"); i >= 0 {
		val = strings.TrimSpace(val[:i])
	}
	return indent, key, strings.Trim(val, `'"`), true
}

func parsePnpmWorkspace(s string) map[string]map[string]catalogEntry {
	sets := map[string]map[string]catalogEntry{}
	section := "" // catalog or catalogs
	name := ""    // the catalog being read
	nameAt := -1  // indent of catalog names under catalogs:
	entryAt := -1 // indent of package entries
	for i, l := range strings.Split(strings.ReplaceAll(s, "\r\n", "\n"), "\n") {
		indent, key, val, ok := yamlLine(l)
		if !ok {
			continue
		}
		if indent == 0 {
			section, name, nameAt, entryAt = "", "", -1, -1
			switch key {
			case "catalog":
				section, name = "catalog", "default"
			case "catalogs":
				section = "catalogs"
			}
			continue
		}
		switch section {
		case "catalog":
			if entryAt < 0 {
				entryAt = indent
			}
			if indent == entryAt && val != "" {
				if sets[name] == nil {
					sets[name] = map[string]catalogEntry{}
				}
				sets[name][key] = catalogEntry{val, i + 1}
			}
		case "catalogs":
			if nameAt < 0 {
				nameAt = indent
			}
			if indent == nameAt {
				name, entryAt = key, -1
				continue
			}
			if name == "" {
				continue
			}
			if entryAt < 0 {
				entryAt = indent
			}
			if indent == entryAt && val != "" {
				if sets[name] == nil {
					sets[name] = map[string]catalogEntry{}
				}
				sets[name][key] = catalogEntry{val, i + 1}
			}
		}
	}
	return sets
}

// pnpmCatalogs finds pnpm-workspace.yaml in dir or above.
func (r *Repo) pnpmCatalogs(dir string, tracked map[string]bool) *pnpmCatalogs {
	for d := dir; ; d = path.Dir(d) {
		p := path.Join(d, "pnpm-workspace.yaml")
		if tracked[p] {
			b, err := r.readWorkFile(p)
			if err != nil {
				return nil
			}
			return &pnpmCatalogs{Path: p, Sets: parsePnpmWorkspace(string(b))}
		}
		if d == "." || d == "/" {
			return nil
		}
	}
}

// pnpmLock reads the installed versions of the project in dir from the
// nearest pnpm-lock.yaml (importers → <dir> → dependencies → name → version).
func (r *Repo) pnpmLock(dir string, tracked map[string]bool) map[string]string {
	got := map[string]string{}
	for d := dir; ; d = path.Dir(d) {
		p := path.Join(d, "pnpm-lock.yaml")
		if tracked[p] {
			b, err := r.readWorkFile(p)
			if err != nil {
				return got
			}
			rel := "."
			if d != dir {
				rel = strings.TrimPrefix(strings.TrimPrefix(dir, d), "/")
				if d == "." {
					rel = dir
				}
			}
			inImporters, inMine, inDeps := false, false, false
			name := ""
			for _, l := range strings.Split(strings.ReplaceAll(string(b), "\r\n", "\n"), "\n") {
				indent, key, val, ok := yamlLine(l)
				if !ok {
					continue
				}
				switch {
				case indent == 0:
					inImporters = key == "importers"
					inMine, inDeps = false, false
				case !inImporters:
				case indent == 2:
					inMine, inDeps = key == rel, false
				case !inMine:
				case indent == 4:
					inDeps = key == "dependencies" || key == "devDependencies" || key == "optionalDependencies"
				case !inDeps:
				case indent == 6:
					name = key
				case indent == 8 && key == "version" && name != "":
					v, _, _ := strings.Cut(val, "(") // 18.3.1(react@18.3.1)
					if !strings.Contains(v, ":") {
						got[name] = v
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

// catalogSpec resolves "catalog:" or "catalog:name".
func (c *pnpmCatalogs) resolve(spec, pkg string) (catalogEntry, string, bool) {
	name := strings.TrimSpace(strings.TrimPrefix(spec, "catalog:"))
	if name == "" {
		name = "default"
	}
	if c == nil {
		return catalogEntry{}, name, false
	}
	e, ok := c.Sets[name][pkg]
	return e, name, ok
}

func (c *pnpmCatalogs) where(e catalogEntry) string {
	return c.Path + ":" + strconv.Itoa(e.Line)
}
