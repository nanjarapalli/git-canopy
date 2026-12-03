package main

import (
	"encoding/json"
	"net"
	"net/http"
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
	call(t, s, "POST", "/api/ai/settings", map[string]any{"consent": "editor"})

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
	if st := call(t, s, "GET", "/api/ai", nil); st["off"] != true || len(st["agreed"].([]any)) != 1 {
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

func TestOllama(t *testing.T) {
	cfg := t.TempDir()
	t.Setenv("XDG_CONFIG_HOME", cfg)
	t.Setenv("HOME", cfg)
	t.Setenv("AppData", cfg)
	t.Setenv("ANTHROPIC_API_KEY", "")
	t.Setenv("ANTHROPIC_AUTH_TOKEN", "")
	var got map[string]any
	fake := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/api/tags":
			w.Write([]byte(`{"models":[{"name":"llama3.2:latest"},{"name":"qwen3:8b"}]}`))
		case "/api/chat":
			json.NewDecoder(r.Body).Decode(&got)
			w.Write([]byte(`{"message":{"role":"assistant","content":"<think>hmm</think>\n` + "```" + `\nAdd the login form\n` + "```" + `"}}`))
		}
	}))
	defer fake.Close()
	t.Setenv("OLLAMA_HOST", fake.URL)
	s, _ := testRepo(t)
	os.WriteFile(filepath.Join(s.cur().root, "login.txt"), []byte("form\n"), 0o644)

	st := call(t, s, "GET", "/api/ai", nil)
	if st["use"] != "ollama" || st["ollamaModel"] != "llama3.2:latest" {
		t.Fatalf("status: %v", st)
	}
	call(t, s, "POST", "/api/ai/settings", map[string]any{"ollama": "qwen3:8b"})
	if code := post(s, "/api/ai/commit", `{}`); code == 200 {
		t.Fatal("sent without consent")
	}
	call(t, s, "POST", "/api/ai/settings", map[string]any{"consent": "ollama"})
	res := call(t, s, "POST", "/api/ai/commit", map[string]any{})
	if res["message"] != "Add the login form" || got["model"] != "qwen3:8b" || got["stream"] != false {
		t.Fatalf("message %q, request %v", res["message"], got)
	}
	// agreeing to Ollama doesn't cover Claude
	t.Setenv("ANTHROPIC_API_KEY", "x")
	call(t, s, "POST", "/api/ai/settings", map[string]any{"source": "claude"})
	if code := post(s, "/api/ai/commit", `{}`); code == 200 {
		t.Fatal("Claude used without consent")
	}
}

func TestOllamaAddress(t *testing.T) {
	for in, want := range map[string]string{
		"192.168.1.20":           "http://192.168.1.20:11434",
		"gpu-box:8080":           "http://gpu-box:8080",
		"https://ollama.lan/":    "https://ollama.lan:11434",
		"0.0.0.0":                "http://127.0.0.1:11434",
		"http://[fd00::5]:11434": "http://[fd00::5]:11434",
	} {
		if got, err := ollamaBase(in); err != nil || got != want {
			t.Errorf("%s: %q %v", in, got, err)
		}
	}
	if _, err := ollamaBase("ftp://x"); err == nil {
		t.Error("ftp accepted")
	}
	if !ollamaLocal("http://localhost:11434") || ollamaLocal("http://192.168.1.20:11434") {
		t.Error("local check")
	}
	if ollamaID("http://192.168.1.20:11434") != "ollama@192.168.1.20:11434" || ollamaID("http://127.0.0.1:11434") != "ollama" {
		t.Error("consent id")
	}
}

// A server elsewhere in the network needs its own consent.
func TestOllamaOnLAN(t *testing.T) {
	ip := lanIP()
	if ip == "" {
		t.Skip("no network address")
	}
	cfg := t.TempDir()
	t.Setenv("XDG_CONFIG_HOME", cfg)
	t.Setenv("HOME", cfg)
	t.Setenv("AppData", cfg)
	t.Setenv("ANTHROPIC_API_KEY", "")
	t.Setenv("OLLAMA_HOST", "")
	ln, err := net.Listen("tcp", net.JoinHostPort(ip, "0"))
	if err != nil {
		t.Skip(err)
	}
	fake := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/api/tags" {
			w.Write([]byte(`{"models":[{"name":"llama3.2:latest"}]}`))
		} else {
			w.Write([]byte(`{"message":{"content":"Add login"}}`))
		}
	}))
	fake.Listener = ln
	fake.Start()
	defer fake.Close()
	s, _ := testRepo(t)
	os.WriteFile(filepath.Join(s.cur().root, "login.txt"), []byte("form\n"), 0o644)

	addr := ln.Addr().String()
	if m := call(t, s, "GET", "/api/ai/ollama?host="+addr, nil); m["local"] != false || len(m["models"].([]any)) != 1 {
		t.Fatalf("check: %v", m)
	}
	call(t, s, "POST", "/api/ai/settings", map[string]any{"ollamaHost": addr, "consent": "ollama"}) // agreed for this computer only
	st := call(t, s, "GET", "/api/ai", nil)
	if st["useId"] != "ollama@"+addr || st["ollamaLocal"] != false {
		t.Fatalf("status: %v", st)
	}
	if code := post(s, "/api/ai/commit", `{}`); code == 200 {
		t.Fatal("sent to another computer without consent")
	}
	call(t, s, "POST", "/api/ai/settings", map[string]any{"consent": "ollama@" + addr})
	if res := call(t, s, "POST", "/api/ai/commit", map[string]any{}); res["message"] != "Add login" {
		t.Fatalf("message: %v", res)
	}
}

func lanIP() string {
	addrs, _ := net.InterfaceAddrs()
	for _, a := range addrs {
		if n, ok := a.(*net.IPNet); ok && !n.IP.IsLoopback() && n.IP.To4() != nil {
			return n.IP.String()
		}
	}
	return ""
}
