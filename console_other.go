//go:build !windows

package main

import "os/exec"

// Console handling is only needed on Windows; see console_windows.go.

func initConsole()             {}
func alert(string)             {}
func hideWindow(cmd *exec.Cmd) {}

// isHidden: on Unix a leading dot hides a folder, which dirs checks itself.
func isHidden(string) bool { return false }
