//go:build windows

package main

import (
	"os"
	"os/exec"
	"syscall"
	"unsafe"
)

// The Windows build is a GUI program (-H windowsgui), so a double-click
// opens only the browser, with no console window that could be closed by
// mistake (closing it would stop canopy). Started from a terminal, it
// attaches to that terminal so its messages still show.

var hasConsole bool

func initConsole() {
	if _, err := os.Stdout.Stat(); err == nil {
		hasConsole = true // console build, or output redirected (Git Bash pipes)
		return
	}
	const attachParent = ^uintptr(0) // ATTACH_PARENT_PROCESS
	attach := syscall.NewLazyDLL("kernel32.dll").NewProc("AttachConsole")
	if r, _, _ := attach.Call(attachParent); r == 0 {
		return // double-clicked: nobody sees stdout
	}
	if f, err := os.OpenFile("CONOUT$", os.O_RDWR, 0); err == nil {
		os.Stdout, os.Stderr = f, f
		hasConsole = true
	}
}

// alert shows an error in a message box when there is no console to print to.
func alert(msg string) {
	if hasConsole {
		return
	}
	box := syscall.NewLazyDLL("user32.dll").NewProc("MessageBoxW")
	text, _ := syscall.UTF16PtrFromString(msg)
	title, _ := syscall.UTF16PtrFromString("canopy")
	const iconError = 0x10
	box.Call(0, uintptr(unsafe.Pointer(text)), uintptr(unsafe.Pointer(title)), iconError)
}

// hideWindow keeps child programs such as git.exe from opening a console
// window each time they run.
func hideWindow(cmd *exec.Cmd) {
	const createNoWindow = 0x08000000
	cmd.SysProcAttr = &syscall.SysProcAttr{HideWindow: true, CreationFlags: createNoWindow}
}

// isHidden reports whether Explorer hides this file or folder.
func isHidden(p string) bool {
	ptr, err := syscall.UTF16PtrFromString(p)
	if err != nil {
		return false
	}
	attrs, err := syscall.GetFileAttributes(ptr)
	return err == nil && attrs&syscall.FILE_ATTRIBUTE_HIDDEN != 0
}
