package main

import (
	"os"
	"time"
)

// Set by build.sh through -ldflags "-X main.version=... -X main.buildTime=...".
var (
	version   = "dev"
	buildTime = "" // RFC 3339, UTC
)

// built returns the build time. A plain "go build" doesn't set it, so the
// executable's modification time stands in.
func built() time.Time {
	if t, err := time.Parse(time.RFC3339, buildTime); err == nil {
		return t
	}
	if exe, err := os.Executable(); err == nil {
		if st, err := os.Stat(exe); err == nil {
			return st.ModTime().UTC().Truncate(time.Second)
		}
	}
	return time.Time{}
}

// versionLine is shown by --version, at start-up and in the UI.
func versionLine() string {
	return "canopy " + version + ", built " + built().Local().Format("2006-01-02 15:04 MST")
}
