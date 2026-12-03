package main

import (
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestAICommitPrompt(t *testing.T) {
	cfg := t.TempDir()
	t.Setenv("XDG_CONFIG_HOME", cfg)
	t.Setenv("HOME", cfg)
	t.Setenv("AppData", cfg)
	s, git := testRepo(t)
	git("checkout", "-q", "-b", "ABC-7-login")
	os.WriteFile(filepath.Join(s.cur().root, "login.txt"), []byte("form\n"), 0o644)

	// off until the user agrees
	if code := post(s, "/api/ai/prompt", `{}`); code == 200 {
		t.Fatal("prompt without consent")
	}
	call(t, s, "POST", "/api/ai/settings", map[string]any{"consent": true})

	// nothing staged: all changes, new files by name
	p := call(t, s, "POST", "/api/ai/prompt", map[string]any{"draft": "fix({ticket}): "})
	u := p["user"].(string)
	for _, want := range []string{"Branch: ABC-7-login", "<new_files>\nlogin.txt", "<draft>\nfix({ticket}): ", "main change"} {
		if !strings.Contains(u, want) {
			t.Fatalf("prompt lacks %q:\n%s", want, u)
		}
	}
	// staged: only the staged diff
	git("add", "login.txt")
	u = call(t, s, "POST", "/api/ai/prompt", map[string]any{})["user"].(string)
	if !strings.Contains(u, "+form") || strings.Contains(u, "<new_files>") {
		t.Fatalf("staged prompt:\n%s", u)
	}

	// off for this repository
	call(t, s, "POST", "/api/ai/settings", map[string]any{"off": true})
	if st := call(t, s, "GET", "/api/ai", nil); st["off"] != true || st["consent"] != true {
		t.Fatalf("status: %v", st)
	}
	if code := post(s, "/api/ai/prompt", `{}`); code == 200 {
		t.Fatal("prompt while off")
	}
}

func post(s *server, url, body string) int {
	req := httptest.NewRequest("POST", url, strings.NewReader(body))
	req.Host = "127.0.0.1:1"
	req.Header.Set("X-Canopy-Token", "tok")
	w := httptest.NewRecorder()
	s.ServeHTTP(w, req)
	return w.Code
}
