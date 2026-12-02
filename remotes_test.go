package main

import "testing"

func TestDescribeRemote(t *testing.T) {
	cases := []struct{ in, platform, web string }{
		{"https://github.com/owner/repo.git", "github", "https://github.com/owner/repo"},
		{"git@github.com:owner/repo.git", "github", "https://github.com/owner/repo"},
		{"ssh://git@gitlab.example.com:2222/group/sub/repo.git", "gitlab", "https://gitlab.example.com/group/sub/repo"},
		{"git@bitbucket.org:team/repo.git", "bitbucket", "https://bitbucket.org/team/repo"},
		{"https://dev.azure.com/org/proj/_git/repo", "azure", "https://dev.azure.com/org/proj/_git/repo"},
		{"/srv/git/repo.git", "local", ""},
		{"https://git.example.org/a/b", "other", "https://git.example.org/a/b"},
	}
	for _, c := range cases {
		p, w := describeRemote(c.in)
		if p != c.platform || w != c.web {
			t.Errorf("%s: got %s %s, want %s %s", c.in, p, w, c.platform, c.web)
		}
	}
}
