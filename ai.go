package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/anthropics/anthropic-sdk-go/v2"
	"github.com/anthropics/anthropic-sdk-go/v2/option"
)

// AI help is off until the user agrees to send their changes, and can be
// turned off per repository. canopy never stores a key: in VS Code the
// editor's own language model is used (see vscode/extension.js), otherwise
// Claude with the key or profile the Anthropic SDK finds on this computer.

const defaultAIModel = "claude-opus-5-5"

// The diff is cut here; the UI says so when it happens.
const maxDiff = 200_000

type aiSettings struct {
	Agreed     []string `json:"agreed"`     // sources the user agreed to send changes to
	Off        []string `json:"off"`        // repositories with AI turned off
	Source     string   `json:"source"`     // "" (automatic), editor, ollama, claude
	Ollama     string   `json:"ollama"`     // Ollama model; "" = the first one
	OllamaHost string   `json:"ollamaHost"` // "" = OLLAMA_HOST or this computer
}

var aiMu sync.Mutex

func aiFile() string {
	if f := recentFile(); f != "" {
		return filepath.Join(filepath.Dir(f), "ai.json")
	}
	return ""
}

func loadAI() aiSettings {
	var s aiSettings
	if f := aiFile(); f != "" {
		if b, err := os.ReadFile(f); err == nil {
			_ = json.Unmarshal(b, &s)
		}
	}
	return s
}

func aiModel() string {
	if m := strings.TrimSpace(os.Getenv("CANOPY_AI_MODEL")); m != "" {
		return m
	}
	return defaultAIModel
}

// hasClaudeLogin: an API key or token in the environment, or a profile
// from "ant auth login". The SDK finds them itself.
func hasClaudeLogin() bool {
	if os.Getenv("ANTHROPIC_API_KEY") != "" || os.Getenv("ANTHROPIC_AUTH_TOKEN") != "" {
		return true
	}
	if dir, err := os.UserConfigDir(); err == nil {
		if _, err := os.Stat(filepath.Join(dir, "anthropic")); err == nil {
			return true
		}
	}
	if home, err := os.UserHomeDir(); err == nil {
		if _, err := os.Stat(filepath.Join(home, ".config", "anthropic")); err == nil {
			return true
		}
	}
	return false
}

// aiStatus says whether AI help can be used here and whether it is on.
// The editor's model is chosen in the page (only it can reach VS Code);
// "use" is what canopy itself would call.
func (s *server) aiStatus(r *http.Request) (any, error) {
	st := loadAI()
	base, err := ollamaBase(ollamaHost(st))
	if err != nil {
		return nil, err
	}
	models, _ := ollamaModels(r.Context(), base)
	use := useSource(st, models)
	id := use
	if use == "ollama" {
		id = ollamaID(base)
	}
	return map[string]any{
		"agreed":       st.Agreed,
		"off":          slices.Contains(st.Off, s.cur().root),
		"source":       st.Source,
		"claude":       hasClaudeLogin(),
		"model":        aiModel(),
		"ollamaModels": models,
		"ollamaModel":  pickOllama(st, models),
		"use":          use,
		"useId":        id,
		"ollamaHost":   strings.TrimPrefix(base, "http://"),
		"ollamaLocal":  ollamaLocal(base),
		"ollamaSet":    st.OllamaHost,
	}, nil
}

// useSource: the AI canopy calls itself. Automatic prefers Ollama, which
// keeps the code on this computer.
func useSource(st aiSettings, models []string) string {
	switch st.Source {
	case "ollama":
		if len(models) > 0 {
			return "ollama"
		}
	case "claude":
		if hasClaudeLogin() {
			return "claude"
		}
	case "", "editor":
		if len(models) > 0 {
			return "ollama"
		}
		if hasClaudeLogin() {
			return "claude"
		}
	}
	return ""
}

func pickOllama(st aiSettings, models []string) string {
	if slices.Contains(models, st.Ollama) {
		return st.Ollama
	}
	if len(models) > 0 {
		return models[0]
	}
	return ""
}

// aiSettingsSave records consent, or turns AI off or on for this repository.
func (s *server) aiSettingsSave(r *http.Request) (any, error) {
	var req struct {
		Consent string  `json:"consent"` // a source the user agrees to
		Off     *bool   `json:"off"`
		Source  *string `json:"source"`
		Ollama  *string `json:"ollama"`
		Host    *string `json:"ollamaHost"`
	}
	if err := decode(r, &req); err != nil {
		return nil, err
	}
	aiMu.Lock()
	defer aiMu.Unlock()
	st := loadAI()
	if req.Consent != "" && !slices.Contains(st.Agreed, req.Consent) {
		if !slices.Contains([]string{"editor", "ollama", "claude"}, req.Consent) && !strings.HasPrefix(req.Consent, "ollama@") {
			return nil, fmt.Errorf("unknown AI source %q", req.Consent)
		}
		st.Agreed = append(st.Agreed, req.Consent)
	}
	if req.Source != nil {
		if !slices.Contains([]string{"", "editor", "ollama", "claude"}, *req.Source) {
			return nil, fmt.Errorf("unknown AI source %q", *req.Source)
		}
		st.Source = *req.Source
	}
	if req.Ollama != nil {
		st.Ollama = *req.Ollama
	}
	if req.Host != nil {
		if h := strings.TrimSpace(*req.Host); h != "" {
			if _, err := ollamaBase(h); err != nil {
				return nil, err
			}
		}
		st.OllamaHost = strings.TrimSpace(*req.Host)
	}
	if req.Off != nil {
		root := s.cur().root
		st.Off = slices.DeleteFunc(st.Off, func(p string) bool { return p == root })
		if *req.Off {
			st.Off = append(st.Off, root)
		}
	}
	f := aiFile()
	if f == "" {
		return nil, errors.New("no folder to save settings in")
	}
	b, _ := json.MarshalIndent(st, "", "  ")
	if err := os.MkdirAll(filepath.Dir(f), 0o755); err != nil {
		return nil, err
	}
	return st, os.WriteFile(f, b, 0o644)
}

type aiPrompt struct {
	System string `json:"system"`
	User   string `json:"user"`
	Cut    bool   `json:"cut"`   // the diff was too long and was cut
	Files  int    `json:"files"` // changed files sent
}

const commitSystem = `You write git commit messages for the change you are given.
Reply with the commit message only, no quotes or code fences.
The first line is a summary in the imperative mood, at most 72 characters.
Add a blank line and a short body only when the reason for the change is not obvious from the summary; explain why, not what.
Match the language and style of the recent messages (for example a "fix:" prefix or ticket numbers).
If a draft or template is given, keep its structure, fill in its parts, and leave out lines that start with #.`

// commitPrompt builds the request for a commit message: the staged diff
// (or, with nothing staged, every change, as the commit button would stage
// them), the branch, recent messages and the user's draft.
func (s *server) commitPrompt(r *http.Request) (*aiPrompt, error) {
	var req struct {
		Draft string `json:"draft"`
		Amend bool   `json:"amend"`
	}
	if err := decode(r, &req); err != nil {
		return nil, err
	}
	repo := s.cur()
	if slices.Contains(loadAI().Off, repo.root) {
		return nil, errors.New("AI is turned off for this repository")
	}
	base := []string{"--cached"}
	if req.Amend && repo.hasHead() {
		if _, err := repo.read("rev-parse", "-q", "--verify", "HEAD^"); err == nil {
			base = []string{"--cached", "HEAD^"}
		}
	}
	diffArgs := func(extra ...string) []string {
		return append(append(append([]string{"diff", "--no-color", "--no-ext-diff"}, extra...), base...), "--")
	}
	stat, err := repo.read(diffArgs("--stat=120")...)
	if err != nil {
		return nil, err
	}
	var untracked []string
	if strings.TrimSpace(string(stat)) == "" && !req.Amend { // nothing staged: all changes
		base = []string{}
		if repo.hasHead() {
			base = []string{"HEAD"}
		}
		stat, _ = repo.read(diffArgs("--stat=120")...)
		if o, err := repo.read("ls-files", "--others", "--exclude-standard"); err == nil {
			untracked = strings.Fields(text(o))
		}
	}
	if strings.TrimSpace(string(stat)) == "" && len(untracked) == 0 {
		return nil, errors.New("there are no changes to describe")
	}
	diff, err := repo.read(diffArgs("-U3")...)
	if err != nil {
		return nil, err
	}
	p := &aiPrompt{System: commitSystem}
	d := text(diff)
	if len(d) > maxDiff {
		d = d[:maxDiff] + "\n[diff cut here: too long]"
		p.Cut = true
	}
	p.Files = strings.Count(d, "diff --git ") + len(untracked)

	var b strings.Builder
	branch := ""
	if o, err := repo.read("symbolic-ref", "-q", "--short", "HEAD"); err == nil {
		branch = strings.TrimSpace(string(o))
	}
	if branch != "" {
		fmt.Fprintf(&b, "Branch: %s\n\n", branch)
	}
	if repo.hasHead() {
		if o, err := repo.read("log", "-10", "--format=%s", "HEAD", "--"); err == nil {
			fmt.Fprintf(&b, "<recent_messages>\n%s</recent_messages>\n\n", text(o))
		}
	}
	if strings.TrimSpace(req.Draft) != "" {
		fmt.Fprintf(&b, "<draft>\n%s\n</draft>\n\n", req.Draft)
	}
	if req.Amend {
		b.WriteString("This replaces the last commit; describe the whole change below.\n\n")
	}
	fmt.Fprintf(&b, "<changed_files>\n%s</changed_files>\n\n", text(stat))
	if len(untracked) > 0 {
		fmt.Fprintf(&b, "<new_files>\n%s\n</new_files>\n\n", strings.Join(untracked, "\n"))
	}
	fmt.Fprintf(&b, "<diff>\n%s\n%s</diff>\n", d, newFileText(repo, untracked, maxDiff-len(d)))
	p.User = b.String()
	return p, nil
}

// newFileText shows small new text files the way a diff would, within room.
func newFileText(repo *Repo, files []string, room int) string {
	var b strings.Builder
	for _, f := range files {
		full, err := repo.inRepo(f)
		if err != nil {
			continue
		}
		data, err := os.ReadFile(full)
		if err != nil || len(data) > 20_000 || strings.ContainsRune(string(data), 0) || b.Len()+len(data) > room {
			continue
		}
		fmt.Fprintf(&b, "new file %s\n%s\n", f, text(data))
	}
	return b.String()
}

// aiOllamaCheck lists the models at an address, for AI settings.
func (s *server) aiOllamaCheck(r *http.Request) (any, error) {
	h := r.URL.Query().Get("host")
	if strings.TrimSpace(h) == "" {
		h = ollamaHost(aiSettings{})
	}
	base, err := ollamaBase(h)
	if err != nil {
		return nil, err
	}
	models, err := ollamaModels(r.Context(), base)
	if err != nil {
		return nil, err
	}
	return map[string]any{"models": models, "host": strings.TrimPrefix(base, "http://"), "local": ollamaLocal(base)}, nil
}

// aiCommitPrompt returns the prompt, for the editor's language model.
func (s *server) aiCommitPrompt(r *http.Request) (any, error) {
	if !slices.Contains(loadAI().Agreed, "editor") {
		return nil, errors.New("AI help is not turned on")
	}
	return s.commitPrompt(r)
}

// aiCommitMessage asks Claude for a commit message.
func (s *server) aiCommitMessage(r *http.Request) (any, error) {
	st := loadAI()
	base, err := ollamaBase(ollamaHost(st))
	if err != nil {
		return nil, err
	}
	models, _ := ollamaModels(r.Context(), base)
	use := useSource(st, models)
	id := use
	if use == "ollama" {
		id = ollamaID(base)
	}
	if use != "" && !slices.Contains(st.Agreed, id) {
		return nil, errors.New("AI help is not turned on")
	}
	p, err := s.commitPrompt(r)
	if err != nil {
		return nil, err
	}
	var text string
	switch use {
	case "ollama":
		text, err = askOllama(r.Context(), base, pickOllama(st, models), p.System, p.User)
	case "claude":
		text, err = askClaude(r.Context(), p.System, p.User)
	default:
		err = errors.New("no AI is available: start Ollama, or sign in to Claude")
	}
	if err != nil {
		return nil, err
	}
	return map[string]any{"message": text, "cut": p.Cut}, nil
}

// supportsDefaultFallback: models whose refusals the API can re-serve
// on another model ("fallbacks": "default").
func supportsDefaultFallback(m string) bool {
	return slices.Contains([]string{"claude-opus-5-5", "claude-opus-5", "claude-sonnet-5-5", "claude-fable-5-1", "claude-fable-5-2"}, m)
}

func askClaude(ctx context.Context, system, user string) (string, error) {
	ctx, cancel := context.WithTimeout(ctx, 2*time.Minute)
	defer cancel()
	client := anthropic.NewClient(option.WithMaxRetries(2))
	model := aiModel()
	params := anthropic.BetaMessageNewParams{
		Model:        anthropic.Model(model),
		MaxTokens:    16000,
		System:       []anthropic.BetaTextBlockParam{{Text: system}},
		Messages:     []anthropic.BetaMessageParam{anthropic.NewBetaUserMessage(anthropic.NewBetaTextBlock(user))},
		OutputConfig: anthropic.BetaOutputConfigParam{Effort: anthropic.BetaOutputConfigEffortLow},
	}
	if supportsDefaultFallback(model) {
		params.Betas = []anthropic.AnthropicBeta{anthropic.AnthropicBetaServerSideFallback2026_07_01}
		params.Fallbacks = anthropic.BetaFallbacksParamOfDefault()
	}
	msg, err := client.Beta.Messages.New(ctx, params)
	if err != nil {
		var apiErr *anthropic.Error
		if errors.As(err, &apiErr) {
			switch apiErr.StatusCode {
			case 401, 403:
				return "", errors.New("Claude did not accept the login. Check ANTHROPIC_API_KEY or run: ant auth login")
			case 429:
				return "", errors.New("Claude is busy or the limit is reached. Try again in a moment.")
			}
			return "", fmt.Errorf("Claude: %s", apiErr.Error())
		}
		if errors.Is(err, context.DeadlineExceeded) {
			return "", errors.New("Claude did not answer in time")
		}
		return "", fmt.Errorf("could not reach Claude: %v", err)
	}
	if msg.StopReason == anthropic.BetaStopReasonRefusal {
		return "", errors.New("Claude declined to describe this change")
	}
	var out strings.Builder
	for _, block := range msg.Content {
		if t, ok := block.AsAny().(anthropic.BetaTextBlock); ok {
			out.WriteString(t.Text)
		}
	}
	m := strings.TrimSpace(out.String())
	if m == "" {
		return "", errors.New("Claude returned no message")
	}
	return m, nil
}
