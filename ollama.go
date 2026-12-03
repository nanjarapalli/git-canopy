package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"os"
	"regexp"
	"strings"
	"time"
)

// Ollama runs models on this computer (https://ollama.com). canopy talks to
// its HTTP API at OLLAMA_HOST, by default 127.0.0.1:11434.

func ollamaURL(path string) string {
	h := strings.TrimSpace(os.Getenv("OLLAMA_HOST"))
	if h == "" {
		h = "127.0.0.1:11434"
	}
	if !strings.Contains(h, "://") {
		h = "http://" + h
	}
	h = strings.TrimRight(h, "/")
	// a server listening on all interfaces is reached on this computer
	h = strings.Replace(h, "//0.0.0.0", "//127.0.0.1", 1)
	if !regexp.MustCompile(`:\d+$`).MatchString(h) {
		h += ":11434"
	}
	return h + path
}

// ollamaModels lists the installed models, or nothing when Ollama isn't running.
func ollamaModels(ctx context.Context) []string {
	ctx, cancel := context.WithTimeout(ctx, 1500*time.Millisecond)
	defer cancel()
	req, _ := http.NewRequestWithContext(ctx, "GET", ollamaURL("/api/tags"), nil)
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		return []string{}
	}
	defer res.Body.Close()
	var out struct {
		Models []struct {
			Name string `json:"name"`
		} `json:"models"`
	}
	names := []string{}
	if res.StatusCode == 200 && json.NewDecoder(res.Body).Decode(&out) == nil {
		for _, m := range out.Models {
			names = append(names, m.Name)
		}
	}
	return names
}

var thinkTags = regexp.MustCompile(`(?s)<think>.*?</think>`)

func askOllama(ctx context.Context, model, system, user string) (string, error) {
	if model == "" {
		return "", errors.New("Ollama has no models. Install one, e.g.: ollama pull llama3.2")
	}
	ctx, cancel := context.WithTimeout(ctx, 5*time.Minute) // local models can be slow
	defer cancel()
	body, _ := json.Marshal(map[string]any{
		"model":  model,
		"stream": false,
		"messages": []map[string]string{
			{"role": "system", "content": system},
			{"role": "user", "content": user},
		},
	})
	req, _ := http.NewRequestWithContext(ctx, "POST", ollamaURL("/api/chat"), bytes.NewReader(body))
	req.Header.Set("Content-Type", "application/json")
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		if errors.Is(err, context.DeadlineExceeded) {
			return "", errors.New("Ollama did not answer in time")
		}
		return "", fmt.Errorf("could not reach Ollama: %v", err)
	}
	defer res.Body.Close()
	var out struct {
		Message struct {
			Content string `json:"content"`
		} `json:"message"`
		Error string `json:"error"`
	}
	if err := json.NewDecoder(res.Body).Decode(&out); err != nil {
		return "", fmt.Errorf("Ollama: unexpected answer (%s)", res.Status)
	}
	if out.Error != "" {
		return "", fmt.Errorf("Ollama: %s", out.Error)
	}
	m := strings.TrimSpace(thinkTags.ReplaceAllString(out.Message.Content, ""))
	m = strings.TrimSpace(strings.Trim(m, "`"))
	if m == "" {
		return "", errors.New("Ollama returned no message")
	}
	return m, nil
}
