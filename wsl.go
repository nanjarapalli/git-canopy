package main

import (
	"bytes"
	"os"
	"os/exec"
	"regexp"
	"runtime"
	"strings"
)

// Windows sees WSL files under \\wsl.localhost\<distro>\... (or the older
// \\wsl$\<distro>\...). For such folders canopy runs git inside the distro.
var wslPathRe = regexp.MustCompile(`(?i)^[\\/]{2}(wsl\.localhost|wsl\$)[\\/]([^\\/]+)([\\/].*)?$`)

func isWSLPath(p string) bool { return runtime.GOOS == "windows" && wslPathRe.MatchString(p) }

// parseWSLPath splits a WSL share path into distro, Linux path and the
// share prefix (\\wsl.localhost\<distro>).
func parseWSLPath(p string) (distro, linux, prefix string, ok bool) {
	if runtime.GOOS != "windows" {
		return "", "", "", false
	}
	m := wslPathRe.FindStringSubmatch(p)
	if m == nil {
		return "", "", "", false
	}
	linux = strings.ReplaceAll(m[3], `\`, "/")
	linux = strings.TrimRight(linux, "/")
	if linux == "" {
		linux = "/"
	}
	return m[2], linux, `\\` + m[1] + `\` + m[2], true
}

// wslEnv passes canopy's git settings across to the Linux side.
func wslEnv(env []string) []string {
	names := []string{"GIT_TERMINAL_PROMPT", "GIT_EDITOR", "GIT_SEQUENCE_EDITOR", "GIT_MERGE_AUTOEDIT", "LC_ALL", "GIT_OPTIONAL_LOCKS"}
	share := strings.Join(names, ":")
	if cur := os.Getenv("WSLENV"); cur != "" {
		share = cur + ":" + share
	}
	return append(env, "WSLENV="+share)
}

// wslDistros lists the installed WSL distros as folder roots for the
// repository picker (Windows only).
func wslDistros() []string {
	if runtime.GOOS != "windows" {
		return nil
	}
	cmd := exec.Command("wsl.exe", "-l", "-q")
	hideWindow(cmd)
	out, err := cmd.Output()
	if err != nil {
		return nil
	}
	out = bytes.ReplaceAll(out, []byte{0}, nil) // older wsl.exe prints UTF-16
	var roots []string
	for _, d := range strings.Fields(strings.TrimPrefix(string(out), "\ufeff")) {
		d = strings.TrimPrefix(d, "\xff\xfe")
		if d == "" || strings.HasPrefix(strings.ToLower(d), "docker-desktop") {
			continue
		}
		roots = append(roots, `\\wsl.localhost\`+d+`\`)
	}
	return roots
}
