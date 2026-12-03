package main

import (
	"os"
	"path/filepath"
	"testing"
)

func TestFindPackages(t *testing.T) {
	t.Setenv("GOPRIVATE", "git.corp.example/*")
	t.Setenv("GONOPROXY", "")
	s, git := testRepo(t)
	root := s.cur().root
	w := func(name, body string) {
		os.MkdirAll(filepath.Dir(filepath.Join(root, name)), 0o755)
		os.WriteFile(filepath.Join(root, name), []byte(body), 0o644)
	}
	w("web/package.json", `{"name":"web","dependencies":{"react":"^18.2.0","@corp/ui":"^1.0.0","shared":"workspace:*","lib":"file:../lib"},"devDependencies":{"vite":"~5.1.0"}}`)
	w("web/.npmrc", "@corp:registry=https://npm.corp.example/\n")
	w("web/package-lock.json", `{"packages":{"node_modules/react":{"version":"18.3.1"}}}`)
	w("lib/package.json", `{"name":"lib"}`)
	w("go.mod", "module example.com/app\n\ngo 1.22\n\nrequire (\n\tgithub.com/pkg/errors v0.9.1\n\tgolang.org/x/text v0.3.0 // indirect\n\tgit.corp.example/team/auth v1.2.0\n\texample.com/local v0.0.0\n)\n\nrequire github.com/Masterminds/semver/v3 v3.1.0\n\nreplace example.com/local => ../local\n")
	w("api/requirements.txt", "# api\nrequests==2.31.0\nflask>=2.0,<3\nnumpy\n-e .\ngit+https://example.com/x.git\n")
	w("tools/requirements-dev.txt", "--extra-index-url https://pypi.corp.example/simple\ninternal-thing==1.0\n")
	w("svc/pyproject.toml", "[project]\nname = \"svc\"\ndependencies = [\n  \"httpx>=0.27\",\n  \"pydantic[email]~=2.5\",\n]\n\n[project.optional-dependencies]\ntest = [\"pytest==8.0.0\"]\n\n[tool.poetry.dependencies]\npython = \"^3.11\"\nrich = \"^13.0\"\nmylib = { path = \"../mylib\" }\n")
	w("node_modules/x/package.json", `{"dependencies":{"y":"1"}}`) // ignored by .gitignore below
	w(".gitignore", "node_modules/\n")
	git("add", ".")

	byPath := map[string]depFile{}
	for _, f := range s.cur().findDepFiles() {
		byPath[f.Path] = f
	}
	if len(byPath) != 5 { // lib/package.json has no dependencies
		t.Fatalf("files: %v", byPath)
	}
	pk := func(file, name string) depPkg {
		for _, p := range byPath[file].Packages {
			if p.Name == name {
				return p
			}
		}
		t.Fatalf("%s: no %s in %v", file, name, byPath[file].Packages)
		return depPkg{}
	}
	check := func(p depPkg, current, skip string, dev bool) {
		t.Helper()
		if p.Current != current || p.Skip != skip || p.Dev != dev {
			t.Errorf("%s: current %q skip %q dev %v", p.Name, p.Current, p.Skip, p.Dev)
		}
	}
	check(pk("web/package.json", "react"), "18.3.1", "", false) // from the lock file
	check(pk("web/package.json", "vite"), "5.1.0", "", true)
	check(pk("web/package.json", "@corp/ui"), "1.0.0", "private", false)
	check(pk("web/package.json", "shared"), "", "local", false)
	check(pk("web/package.json", "lib"), "", "local", false)
	if byPath["web/package.json"].Tool != "npm" {
		t.Errorf("tool %s", byPath["web/package.json"].Tool)
	}
	gm := byPath["go.mod"].Packages
	if len(gm) != 4 { // the indirect one is left out
		t.Errorf("go.mod: %v", gm)
	}
	check(pk("go.mod", "github.com/pkg/errors"), "v0.9.1", "", false)
	check(pk("go.mod", "git.corp.example/team/auth"), "v1.2.0", "private", false)
	check(pk("go.mod", "example.com/local"), "v0.0.0", "local", false)
	check(pk("go.mod", "github.com/Masterminds/semver/v3"), "v3.1.0", "", false)
	check(pk("api/requirements.txt", "requests"), "2.31.0", "", false)
	check(pk("api/requirements.txt", "flask"), "2.0", "", false)
	check(pk("api/requirements.txt", "numpy"), "", "", false)
	if n := len(byPath["api/requirements.txt"].Packages); n != 3 {
		t.Errorf("requirements: %d", n)
	}
	check(pk("tools/requirements-dev.txt", "internal-thing"), "1.0", "private", false)
	check(pk("svc/pyproject.toml", "httpx"), "0.27", "", false)
	check(pk("svc/pyproject.toml", "pydantic"), "2.5", "", false)
	check(pk("svc/pyproject.toml", "pytest"), "8.0.0", "", true)
	check(pk("svc/pyproject.toml", "rich"), "13.0", "", false)
	check(pk("svc/pyproject.toml", "mylib"), "", "local", false)
}

func TestUpdateKind(t *testing.T) {
	for _, c := range [][3]string{
		{"18.2.0", "18.3.1", "minor"}, {"18.3.1", "18.3.2", "patch"}, {"18.3.1", "19.0.0", "major"},
		{"0.9.1", "0.10.0", "major"}, {"v1.2.0", "v1.2.0", "none"}, {"", "2.0", "unpinned"},
		{"v3.1.0", "v3.3.0", "minor"}, {"2.0", "3.1.2", "major"}, {"2.5", "2.5.3", "patch"},
	} {
		if got := updateKind(c[0], c[1]); got != c[2] {
			t.Errorf("%s → %s: %s, want %s", c[0], c[1], got, c[2])
		}
	}
	if goEscape("github.com/Masterminds/semver/v3") != "github.com/!masterminds/semver/v3" {
		t.Error("goEscape")
	}
	f := &depFile{Path: "web/package.json", Tool: "pnpm"}
	if c := updateCommand(f, &depPkg{Name: "vite", Latest: "6.0.1", Dev: true}); c != "cd web && pnpm add -D vite@6.0.1" {
		t.Error(c)
	}
	g := &depFile{Path: "go.mod", Tool: "go"}
	if c := updateCommand(g, &depPkg{Name: "github.com/x/y", Latest: "v2.1.0"}); c != "go get github.com/x/y/v2@v2.1.0" {
		t.Error(c)
	}
}

func TestPnpmCatalog(t *testing.T) {
	s, git := testRepo(t)
	root := s.cur().root
	w := func(name, body string) {
		os.MkdirAll(filepath.Dir(filepath.Join(root, name)), 0o755)
		os.WriteFile(filepath.Join(root, name), []byte(body), 0o644)
	}
	w("pnpm-workspace.yaml", "packages:\n  - apps/*\n\ncatalog:\n  react: ^18.2.0\n  '@types/node': ~20.1.0 # node types\n\ncatalogs:\n  legacy:\n    react: ^17.0.2\n")
	w("pnpm-lock.yaml", "lockfileVersion: '9.0'\n\nimporters:\n\n  .:\n    devDependencies:\n      typescript:\n        specifier: ^5.0.0\n        version: 5.4.2\n\n  apps/web:\n    dependencies:\n      react:\n        specifier: 'catalog:'\n        version: 18.3.1\n      '@types/node':\n        specifier: 'catalog:'\n        version: 20.1.4(x@1.0.0)\n")
	w("package.json", `{"devDependencies":{"typescript":"^5.0.0"}}`)
	w("apps/web/package.json", `{"dependencies":{"react":"catalog:","@types/node":"catalog:default","vue":"catalog:"}}`)
	w("apps/old/package.json", `{"dependencies":{"react":"catalog:legacy"}}`)
	git("add", ".")

	pk := map[string]depPkg{}
	for _, f := range s.cur().findDepFiles() {
		if f.Tool != "pnpm" {
			t.Errorf("%s: tool %s", f.Path, f.Tool)
		}
		for _, p := range f.Packages {
			pk[f.Path+" "+p.Name] = p
		}
	}
	check := func(key, spec, current, edit, skip string) {
		t.Helper()
		p := pk[key]
		if p.Spec != spec || p.Current != current || p.Edit != edit || p.Skip != skip {
			t.Errorf("%s: spec %q current %q edit %q skip %q", key, p.Spec, p.Current, p.Edit, p.Skip)
		}
	}
	check("apps/web/package.json react", "^18.2.0", "18.3.1", "pnpm-workspace.yaml:5", "")
	check("apps/web/package.json @types/node", "~20.1.0", "20.1.4", "pnpm-workspace.yaml:6", "")
	check("apps/web/package.json vue", "catalog:", "", "", "catalog")
	check("apps/old/package.json react", "^17.0.2", "17.0.2", "pnpm-workspace.yaml:10", "")
	check("package.json typescript", "^5.0.0", "5.4.2", "", "")
}
