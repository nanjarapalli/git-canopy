package main

import (
	"net/http"
	"path"
	"sort"
	"strconv"
	"strings"
	"time"
)

type bucket struct {
	T int64 `json:"t"` // start of the week or month, unix seconds (UTC)
	N int   `json:"n"`
}

type authorStat struct {
	Name    string `json:"name"`
	Email   string `json:"email"`
	Commits int    `json:"commits"`
	First   int64  `json:"first"`
	Last    int64  `json:"last"`
}

type hotspot struct {
	Path    string `json:"path"`
	Commits int    `json:"commits"`
	Authors int    `json:"authors"`
	Last    int64  `json:"last"`
}

type fileType struct {
	Ext   string `json:"ext"`
	Files int    `json:"files"`
	Bytes int64  `json:"bytes"`
}

const hotspotCommits = 3000

// insights collects repository metrics: activity over time, contributors,
// a weekday-by-hour heatmap, the most changed files and file types.
func (s *server) insights(r *http.Request) (any, error) {
	repo := s.cur()
	q := r.URL.Query()
	revs := []string{"--exclude=refs/stash", "--all"}
	if q.Get("scope") == "head" {
		revs = []string{"HEAD"}
	}
	var since []string
	if days := atoi(q.Get("days"), 0, 0, 36500); days > 0 {
		since = []string{"--since=" + strconv.Itoa(days) + ".days.ago"}
	}
	empty := map[string]any{"summary": map[string]any{"commits": 0}}
	if !repo.hasHead() {
		return empty, nil
	}

	// Pass 1: every commit's time and author. %ad with a format is in the
	// author's own time zone, which is what the heatmap needs.
	args := append([]string{"log", "--format=%at%x1f%aN%x1f%aE%x1f%ad%x1f%P", "--date=format:%u %H"}, since...)
	out, err := repo.read(append(append(args, revs...), "--")...)
	if err != nil {
		return nil, err
	}
	var times []int64
	heat := [7][24]int{}
	byEmail := map[string]*authorStat{}
	days := map[string]bool{}
	merges := 0
	for _, line := range strings.Split(strings.TrimSpace(text(out)), "\n") {
		f := strings.Split(line, "\x1f")
		if len(f) < 5 {
			continue
		}
		at, _ := strconv.ParseInt(f[0], 10, 64)
		times = append(times, at)
		if len(strings.Fields(f[4])) > 1 {
			merges++
		}
		if wh := strings.Fields(f[3]); len(wh) == 2 {
			wd, _ := strconv.Atoi(wh[0]) // 1 = Monday
			hr, _ := strconv.Atoi(wh[1])
			if wd >= 1 && wd <= 7 && hr >= 0 && hr < 24 {
				heat[wd-1][hr]++
			}
		}
		days[time.Unix(at, 0).UTC().Format("2006-01-02")] = true
		key := strings.ToLower(f[2])
		a := byEmail[key]
		if a == nil {
			a = &authorStat{Name: f[1], Email: f[2], First: at, Last: at}
			byEmail[key] = a
		}
		a.Commits++
		if at < a.First {
			a.First = at
		}
		if at > a.Last {
			a.Last = at
			a.Name, a.Email = f[1], f[2] // the most recent spelling and address
		}
	}
	if len(times) == 0 {
		return empty, nil
	}

	authors := mergeAuthors(byEmail)
	sort.Slice(authors, func(i, j int) bool {
		if authors[i].Commits != authors[j].Commits {
			return authors[i].Commits > authors[j].Commits
		}
		return authors[i].Name < authors[j].Name
	})

	first, last := times[0], times[0]
	for _, t := range times {
		first, last = min(first, t), max(last, t)
	}
	unit, buckets := activity(times, first, last)

	return map[string]any{
		"summary": map[string]any{
			"commits": len(times), "merges": merges, "authors": len(authors),
			"first": first, "last": last, "activeDays": len(days),
			"branches": countRefs(repo, "refs/heads"), "tags": countRefs(repo, "refs/tags"),
			"size": repoSize(repo),
		},
		"unit": unit, "activity": buckets, "heatmap": heat,
		"authors":  authors[:min(len(authors), 25)],
		"hotspots": hotspots(repo, revs, since),
		"files":    fileTypes(repo),
	}, nil
}

// activity counts commits per week, or per month when the history is
// longer than three years, with empty buckets filled in.
func activity(times []int64, first, last int64) (string, []bucket) {
	unit := "week"
	if last-first > 3*365*86400 {
		unit = "month"
	}
	start := func(t int64) time.Time {
		d := time.Unix(t, 0).UTC()
		if unit == "month" {
			return time.Date(d.Year(), d.Month(), 1, 0, 0, 0, 0, time.UTC)
		}
		d = time.Date(d.Year(), d.Month(), d.Day(), 0, 0, 0, 0, time.UTC)
		return d.AddDate(0, 0, -((int(d.Weekday()) + 6) % 7)) // back to Monday
	}
	next := func(t time.Time) time.Time {
		if unit == "month" {
			return t.AddDate(0, 1, 0)
		}
		return t.AddDate(0, 0, 7)
	}
	counts := map[int64]int{}
	for _, t := range times {
		counts[start(t).Unix()]++
	}
	var out []bucket
	for t := start(first); !t.After(start(last)); t = next(t) {
		out = append(out, bucket{T: t.Unix(), N: counts[t.Unix()]})
	}
	return unit, out
}

// hotspots lists the files changed in the most commits among the latest
// commits, with how many people changed them and when they last changed.
// Line counts are left out: they need a diff per commit, which takes
// seconds on large repositories.
func hotspots(repo *Repo, revs, since []string) []hotspot {
	args := append([]string{"log", "--no-merges", "--no-renames", "--name-only", "--format=%x00%at%x1f%ae",
		"--max-count=" + strconv.Itoa(hotspotCommits)}, since...)
	out, err := repo.read(append(append(args, revs...), "--")...)
	if err != nil {
		return []hotspot{}
	}
	byPath := map[string]*hotspot{}
	people := map[string]map[string]bool{}
	var at int64
	var email string
	for _, line := range strings.Split(text(out), "\n") {
		if strings.HasPrefix(line, "\x00") {
			t, e, _ := strings.Cut(line[1:], "\x1f")
			at, _ = strconv.ParseInt(t, 10, 64)
			email = strings.ToLower(e)
			continue
		}
		if line == "" {
			continue
		}
		h := byPath[line]
		if h == nil {
			h = &hotspot{Path: line}
			byPath[line] = h
			people[line] = map[string]bool{}
		}
		h.Commits++
		h.Last = max(h.Last, at)
		people[line][email] = true
	}
	list := make([]hotspot, 0, len(byPath))
	for p, h := range byPath {
		h.Authors = len(people[p])
		list = append(list, *h)
	}
	sort.Slice(list, func(i, j int) bool {
		if list[i].Commits != list[j].Commits {
			return list[i].Commits > list[j].Commits
		}
		return list[i].Path < list[j].Path
	})
	return list[:min(len(list), 15)]
}

// fileTypes groups the files at HEAD by extension.
func fileTypes(repo *Repo) map[string]any {
	out, err := repo.read("ls-tree", "-r", "-l", "-z", "HEAD")
	if err != nil {
		return map[string]any{"types": []fileType{}, "files": 0, "bytes": 0}
	}
	byExt := map[string]*fileType{}
	files, total := 0, int64(0)
	for _, rec := range strings.Split(text(out), "\x00") {
		meta, p, ok := strings.Cut(rec, "\t")
		f := strings.Fields(meta)
		if !ok || len(f) < 4 || f[1] != "blob" {
			continue
		}
		size, _ := strconv.ParseInt(f[3], 10, 64)
		ext := strings.ToLower(path.Ext(p))
		if ext == "" {
			ext = path.Base(p)
			if len(ext) > 16 || !strings.Contains("Makefile Dockerfile LICENSE README Containerfile Jenkinsfile", ext) {
				ext = "(no extension)"
			}
		}
		t := byExt[ext]
		if t == nil {
			t = &fileType{Ext: ext}
			byExt[ext] = t
		}
		t.Files++
		t.Bytes += size
		files++
		total += size
	}
	list := make([]fileType, 0, len(byExt))
	for _, t := range byExt {
		list = append(list, *t)
	}
	sort.Slice(list, func(i, j int) bool { return list[i].Bytes > list[j].Bytes })
	if len(list) > 10 { // fold the long tail into one row
		other := fileType{Ext: "other"}
		for _, t := range list[9:] {
			other.Files += t.Files
			other.Bytes += t.Bytes
		}
		list = append(list[:9], other)
	}
	return map[string]any{"types": list, "files": files, "bytes": total}
}

func countRefs(repo *Repo, prefix string) int {
	out, err := repo.read("for-each-ref", "--format=x", prefix)
	if err != nil {
		return 0
	}
	return strings.Count(string(out), "x")
}

// mergeAuthors joins entries that share an email or a name: one person
// often commits with several addresses, or spells their name two ways.
func mergeAuthors(byEmail map[string]*authorStat) []authorStat {
	parent := map[string]string{}
	var find func(string) string
	find = func(x string) string {
		if parent[x] == "" || parent[x] == x {
			parent[x] = x
			return x
		}
		parent[x] = find(parent[x])
		return parent[x]
	}
	byName := map[string]string{}
	for email, a := range byEmail {
		find(email)
		name := strings.ToLower(strings.Join(strings.Fields(a.Name), " "))
		if other, ok := byName[name]; ok && name != "" {
			parent[find(email)] = find(other)
		} else {
			byName[name] = email
		}
	}
	groups := map[string]*authorStat{}
	for email, a := range byEmail {
		root := find(email)
		g := groups[root]
		if g == nil {
			c := *a
			groups[root] = &c
			continue
		}
		if a.Last > g.Last {
			g.Name, g.Email = a.Name, a.Email
		}
		g.Commits += a.Commits
		g.First = min(g.First, a.First)
		g.Last = max(g.Last, a.Last)
	}
	out := make([]authorStat, 0, len(groups))
	for _, g := range groups {
		out = append(out, *g)
	}
	return out
}
