package main

import "testing"

func TestNewer(t *testing.T) {
	cases := []struct {
		latest, current string
		want            bool
	}{
		{"v0.9.0", "0.8.0", true},
		{"v0.8.0", "0.8.0", false},
		{"v0.8.1", "0.8.0", true},
		{"v1.0.0", "0.10.3", true},
		{"v0.7.9", "0.8.0", false},
		{"v0.9.0", "dev", false},
	}
	for _, c := range cases {
		if got := newer(c.latest, c.current); got != c.want {
			t.Errorf("newer(%s, %s) = %v", c.latest, c.current, got)
		}
	}
	sums := "abc123  git-canopy-linux-amd64\nDEF456 *git-canopy-windows-amd64.exe\n"
	if checksum(sums, "git-canopy-windows-amd64.exe") != "def456" || checksum(sums, "nope") != "" {
		t.Error("checksum lookup")
	}
}

func TestPackageManager(t *testing.T) {
	for exe, want := range map[string]string{
		"/opt/homebrew/Cellar/git-canopy/0.9.8/bin/git-canopy":                                                                            "brew upgrade git-canopy",
		"/home/linuxbrew/.linuxbrew/Cellar/git-canopy/0.9.8/bin/git-canopy":                                                               "brew upgrade git-canopy",
		`C:\Users\me\scoop\apps\git-canopy\0.9.8\git-canopy.exe`:                                                                          "scoop update git-canopy",
		`C:\Users\me\AppData\Local\Microsoft\WinGet\Packages\nanjarapalli.gitcanopy_Microsoft.Winget.Source_8wekyb3d8bbwe\git-canopy.exe`: "winget upgrade nanjarapalli.gitcanopy",
		"/home/me/bin/git-canopy": "",
	} {
		if got := packageManager(exe); got != want {
			t.Errorf("%s: %q", exe, got)
		}
	}
}
