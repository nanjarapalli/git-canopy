package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/url"
	"os"
	"regexp"
	"strings"
	"time"
)

// Ollama runs models on this computer or on another one in the network
// (https://ollama.com). canopy talks to its HTTP API at the address from
// AI settings, else OLLAMA_HOST, else 127.0.0.1:11434.

func ollamaHost(st aiSettings) string {
	if h := strings.TrimSpace(st.OllamaHost); h != "" {
		return h
	}
	if h := strings.TrimSpace(os.Getenv("OLLAMA_HOST")); h != "" {
		return h
	}
	return "127.0.0.1:11434"
}

// ollamaBase turns "host", "host:port" or a URL into http://host:port.
func ollamaBase(h string) (string, error) {
	h = strings.TrimSpace(h)
	if !strings.Contains(h, "://") {
		h = "http://" + h
	}
	u, err := url.Parse(strings.TrimRight(h, "/"))
	if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Hostname() == "" {
		return "", fmt.Errorf("not an Ollama address: %s", h)
	}
	host := u.Hostname()
	if host == "0.0.0.0" || host == "::" { // a server on all interfaces is reached here
		host = "127.0.0.1"
	}
	port := u.Port()
	if port == "" {
		port = "11434"
	}
	return u.Scheme + "://" + net.JoinHostPort(host, port), nil
}

// ollamaLocal: the server runs on this computer, so code stays here.
func ollamaLocal(base string) bool {
	u, err := url.Parse(base)
	if err != nil {
		return false
	}
	if u.Hostname() == "localhost" {
		return true
	}
	ip := net.ParseIP(u.Hostname())
	return ip != nil && ip.IsLoopback()
}

// ollamaID names the source for consent: a server elsewhere needs its own.
func ollamaID(base string) string {
	if ollamaLocal(base) {
		return "ollama"
	}
	u, _ := url.Parse(base)
	return "ollama@" + u.Host
}

// ollamaModels lists the installed models; an error when no Ollama answers.
func ollamaModels(ctx context.Context, base string) ([]string, error) {
	ctx, cancel := context.WithTimeout(ctx, 2500*time.Millisecond)
	defer cancel()
	req, _ := http.NewRequestWithContext(ctx, "GET", base+"/api/tags", nil)
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		return []string{}, fmt.Errorf("no Ollama answered at %s", strings.TrimPrefix(base, "http://"))
	}
	defer res.Body.Close()
	var out struct {
		Models []struct {
			Name string `json:"name"`
		} `json:"models"`
	}
	names := []string{}
	if res.StatusCode != 200 || json.NewDecoder(res.Body).Decode(&out) != nil {
		return names, fmt.Errorf("%s did not answer like Ollama", strings.TrimPrefix(base, "http://"))
	}
	for _, m := range out.Models {
		names = append(names, m.Name)
	}
	return names, nil
}

var thinkTags = regexp.MustCompile(`(?s)<think>.*?</think>`)

func askOllama(ctx context.Context, base, model, system, user string) (string, error) {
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
	req, _ := http.NewRequestWithContext(ctx, "POST", base+"/api/chat", bytes.NewReader(body))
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
