package main

import "testing"

func TestMergeAuthors(t *testing.T) {
	in := map[string]*authorStat{
		"a@work.example":   {Name: "Ada Lovelace", Email: "a@work.example", Commits: 5, First: 10, Last: 50},
		"ada@home.example": {Name: "ada  lovelace", Email: "ada@home.example", Commits: 2, First: 5, Last: 60},
		"g@example.com":    {Name: "Grace", Email: "g@example.com", Commits: 1, First: 1, Last: 1},
	}
	out := mergeAuthors(in)
	if len(out) != 2 {
		t.Fatalf("got %d authors, want 2: %+v", len(out), out)
	}
	for _, a := range out {
		if a.Commits == 7 && (a.First != 5 || a.Last != 60 || a.Email != "ada@home.example") {
			t.Fatalf("merged wrong: %+v", a)
		}
	}
}
