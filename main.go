// Command git-canopy is a web UI for git: commit history, a branch map, and
// staging down to single lines. It serves the UI on 127.0.0.1 and
// runs the git found on PATH.
package main

import (
	"crypto/rand"
	"embed"
	"encoding/hex"
	"flag"
	"fmt"
	"mime"
	"net/http"
	"os"
	"os/exec"
	"runtime"
	"strings"
)

//go:embed web
var webFS embed.FS

func init() {
	// not in every system's MIME table (Windows registry, /etc/mime.types)
	_ = mime.AddExtensionType(".woff2", "font/woff2")
}

func main() {
	port := flag.Int("port", 0, "port to listen on (0 picks a free one)")
	noBrowser := flag.Bool("no-browser", false, "print the URL but don't open a browser")
	showVersion := flag.Bool("version", false, "print the version and exit")
	keepRunning := flag.Bool("keep-running", false, "keep serving after the last browser tab is closed")
	anyHost := flag.Bool("any-host", false, "accept any Host header (for editors that forward the port remotely)")
	managed := flag.Bool("managed", false, "installed by an editor extension, which handles updates")
	flag.Usage = func() {
		fmt.Fprintf(os.Stderr, "Usage: git canopy [flags] [path]\n\nOpens a web UI for the git repository at path (default: current directory).\n\nFlags:\n")
		flag.PrintDefaults()
	}
	initConsole()
	flag.Parse()
	cleanupOldExe()
	if *showVersion {
		fmt.Println(versionLine())
		return
	}
	if !findGit() {
		fail("git was not found. Install git (on Windows: https://git-scm.com/download/win) and try again.")
	}
	// With a path, that repository must open. Without one, the current
	// folder is used if it is a repository; otherwise (for example after a
	// double-click in Downloads) the browser asks which repository to open.
	var repo *Repo
	if flag.NArg() > 0 {
		r, err := openRepo(flag.Arg(0))
		if err != nil {
			fail(err.Error())
		}
		repo = r
	} else if r, err := openRepo("."); err == nil {
		repo = r
	}

	ln, err := listen(fmt.Sprintf("127.0.0.1:%d", *port))
	if err != nil {
		fail(err.Error())
	}
	addr := ln.Addr().String()
	token := tokenFromEnv()
	if token == "" {
		token = newToken()
	}
	url := fmt.Sprintf("http://%s/?t=%s", addr, token)

	where := "none yet; choose one in the browser"
	if repo != nil {
		where = repo.root
	}
	fmt.Printf("%s\nRepository: %s\nOpen: %s\nStops when you close the browser tab, or press Ctrl+C.\n", versionLine(), where, url)
	if !*noBrowser {
		openBrowser(url)
	}
	srv := newServer(repo, token, addr)
	srv.life.enabled = !*keepRunning
	srv.anyHost = *anyHost
	srv.managed = *managed
	srv.ln = ln
	if err := http.Serve(ln, srv); err != nil {
		if srv.restarting.Load() {
			select {} // an update is handing over to the new program
		}
		fail(err.Error())
	}
}

func fail(msg string) {
	fmt.Fprintln(os.Stderr, "canopy:", msg)
	alert(msg) // Windows, started by double-click: no console to print to
	os.Exit(1)
}

func newToken() string {
	b := make([]byte, 16)
	if _, err := rand.Read(b); err != nil {
		fail(err.Error())
	}
	return hex.EncodeToString(b)
}

func isWSL() bool {
	b, err := os.ReadFile("/proc/version")
	return err == nil && strings.Contains(strings.ToLower(string(b)), "microsoft")
}

func openBrowser(url string) {
	if !openWith(url, url) {
		fmt.Println("Could not open a browser; open the URL above yourself.")
	}
}

// openFile opens a local file with the system's default program.
func openFile(full string) bool {
	win := full
	if runtime.GOOS == "linux" && isWSL() {
		if out, err := exec.Command("wslpath", "-w", full).Output(); err == nil {
			win = strings.TrimSpace(string(out))
		}
	}
	return openWith(full, win)
}

// openWith runs the first opener that exists; WSL's explorer.exe gets the
// Windows form of the target.
func openWith(target, winTarget string) bool {
	url := target
	var candidates [][]string
	switch runtime.GOOS {
	case "windows":
		candidates = [][]string{{"rundll32", "url.dll,FileProtocolHandler", url}}
	case "darwin":
		candidates = [][]string{{"open", url}}
	default:
		if isWSL() {
			candidates = append(candidates, []string{"wslview", url}, []string{"explorer.exe", winTarget})
		}
		candidates = append(candidates, []string{"xdg-open", url})
	}
	for _, c := range candidates {
		if _, err := exec.LookPath(c[0]); err != nil {
			continue
		}
		cmd := exec.Command(c[0], c[1:]...)
		hideWindow(cmd)
		if cmd.Start() == nil {
			go cmd.Wait()
			return true
		}
	}
	return false
}
