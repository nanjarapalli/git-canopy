package main

import (
	"os"
	"path/filepath"
	"testing"
)

func TestTemplatesAndMessages(t *testing.T) {
	cfg := t.TempDir()
	t.Setenv("XDG_CONFIG_HOME", cfg)
	t.Setenv("HOME", cfg)
	t.Setenv("AppData", cfg)
	s, git := testRepo(t)

	call(t, s, "POST", "/api/templates", map[string]any{"name": "Fix", "text": "fix({ticket}): "})
	call(t, s, "POST", "/api/templates", map[string]any{"name": "Feat", "text": "feat: "})
	call(t, s, "POST", "/api/templates", map[string]any{"name": "Fix", "text": "fix: {ticket} "}) // replaces
	call(t, s, "POST", "/api/templates", map[string]any{"name": "Feat", "delete": true})
	os.WriteFile(filepath.Join(s.cur().root, ".gitmessage"), []byte("# why?\n"), 0o644)
	git("config", "commit.template", ".gitmessage")
	got := call(t, s, "GET", "/api/templates", nil)
	saved := got["saved"].([]any)
	if len(saved) != 1 || saved[0].(map[string]any)["text"] != "fix: {ticket} " {
		t.Fatalf("saved: %v", saved)
	}
	if g := got["git"].(map[string]any); g["name"] != ".gitmessage" || g["text"] != "# why?\n" {
		t.Fatalf("git template: %v", g)
	}

	m := call(t, s, "GET", "/api/messages", nil)
	msgs := m["messages"].([]any)
	if len(msgs) != 2 || msgs[0].(map[string]any)["message"] != "main change" || m["pushed"] != false {
		t.Fatalf("messages: %v", m)
	}
}
