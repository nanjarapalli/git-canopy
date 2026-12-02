package main

import (
	"fmt"
	"net/http"
	"os"
	"sync"
	"time"
)

// lifetime stops canopy once the last browser tab has gone. Each open page
// keeps one event stream open; a reload drops it for under a second, so the
// server waits a grace period before it exits.
type lifetime struct {
	mu      sync.Mutex
	clients int
	timer   *time.Timer
	grace   time.Duration
	enabled bool
	stop    func()
}

func (l *lifetime) join() {
	l.mu.Lock()
	defer l.mu.Unlock()
	l.clients++
	if l.timer != nil {
		l.timer.Stop()
		l.timer = nil
	}
}

func (l *lifetime) leave() {
	l.mu.Lock()
	defer l.mu.Unlock()
	l.clients--
	if l.clients > 0 || !l.enabled {
		return
	}
	l.timer = time.AfterFunc(l.grace, func() {
		l.mu.Lock()
		idle := l.clients == 0
		l.mu.Unlock()
		if idle {
			l.stop()
		}
	})
}

// events is a server-sent event stream the page keeps open while it lives.
func (s *server) events(w http.ResponseWriter, r *http.Request) {
	fl, ok := w.(http.Flusher)
	if !ok {
		http.Error(w, "streaming not supported", http.StatusInternalServerError)
		return
	}
	w.Header().Set("Content-Type", "text/event-stream")
	s.life.join()
	defer s.life.leave()
	fmt.Fprint(w, "retry: 1000\n\nevent: hello\ndata: {}\n\n")
	fl.Flush()
	ping := time.NewTicker(20 * time.Second)
	defer ping.Stop()
	for {
		select {
		case <-r.Context().Done():
			return
		case <-ping.C:
			fmt.Fprint(w, ": ping\n\n")
			fl.Flush()
		}
	}
}

// shutdown waits for a running git write to finish, then exits.
func (s *server) shutdown() {
	s.mu.Lock()
	fmt.Println("The last canopy tab was closed; stopping. (Use --keep-running to keep it serving.)")
	os.Exit(0)
}
