package main

import (
	"errors"
	"regexp"
	"strconv"
	"strings"
)

// Hunk is one "@@ ... @@" block of a unified diff. Lines keep their
// leading ' ', '+', '-' or '\' marker. The client numbers lines the same way.
type Hunk struct {
	Header string
	Lines  []string
}

// FileDiff is the diff of one file: the header lines before the first hunk
// and the hunks.
type FileDiff struct {
	Header []string
	Hunks  []Hunk
}

var hunkRe = regexp.MustCompile(`^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@`)

func hunkCounts(header string) (oldN, newN int, ok bool) {
	m := hunkRe.FindStringSubmatch(header)
	if m == nil {
		return 0, 0, false
	}
	oldN, newN = 1, 1
	if m[2] != "" {
		oldN, _ = strconv.Atoi(m[2])
	}
	if m[4] != "" {
		newN, _ = strconv.Atoi(m[4])
	}
	return oldN, newN, true
}

// parseDiff splits git diff output into files and hunks. Hunk bodies are
// read by line count, so a removed line that looks like "--- x" is not
// mistaken for a file header.
func parseDiff(text string) []FileDiff {
	lines := strings.Split(text, "\n")
	if len(lines) > 0 && lines[len(lines)-1] == "" {
		lines = lines[:len(lines)-1]
	}
	var files []FileDiff
	var cur *FileDiff
	for i := 0; i < len(lines); i++ {
		line := lines[i]
		if strings.HasPrefix(line, "diff ") || cur == nil {
			files = append(files, FileDiff{})
			cur = &files[len(files)-1]
		}
		oldN, newN, ok := hunkCounts(line)
		if !ok {
			cur.Header = append(cur.Header, line)
			continue
		}
		h := Hunk{Header: line}
		for i+1 < len(lines) {
			next := lines[i+1]
			if strings.HasPrefix(next, "\\") {
				h.Lines = append(h.Lines, next)
				i++
				continue
			}
			if oldN <= 0 && newN <= 0 {
				break
			}
			if next == "" {
				next = " " // diff.suppressBlankEmpty
			}
			switch next[0] {
			case ' ':
				oldN--
				newN--
			case '-':
				oldN--
			case '+':
				newN--
			default:
				oldN, newN = 0, 0 // malformed, stop the hunk
				continue
			}
			h.Lines = append(h.Lines, next)
			i++
		}
		cur.Hunks = append(cur.Hunks, h)
	}
	return files
}

var errNothingSelected = errors.New("no changed lines selected")

// buildPatch makes a patch with one hunk of fd, keeping only the selected
// changed lines. sel holds indices into the hunk's Lines; nil means the whole
// hunk. reverse is true when the patch will be applied with --reverse
// (unstage, discard). Apply the result with --recount.
//
// Forward: an unselected '+' is dropped and an unselected '-' becomes context.
// Reverse: an unselected '+' becomes context and an unselected '-' is dropped.
func buildPatch(fd FileDiff, hunk int, sel []int, reverse bool) (string, error) {
	if hunk < 0 || hunk >= len(fd.Hunks) {
		return "", errors.New("hunk not found, refresh the diff")
	}
	h := fd.Hunks[hunk]
	var chosen map[int]bool
	if sel != nil {
		chosen = make(map[int]bool, len(sel))
		for _, i := range sel {
			chosen[i] = true
		}
	}
	var body []string
	kept, total := 0, 0
	prevEmitted := true
	for i, line := range h.Lines {
		if line == "" {
			line = " "
		}
		switch line[0] {
		case '\\':
			if prevEmitted {
				body = append(body, line)
			}
			continue
		case ' ':
			body = append(body, line)
			prevEmitted = true
			continue
		}
		total++
		if chosen == nil || chosen[i] {
			body = append(body, line)
			kept++
			prevEmitted = true
			continue
		}
		if (line[0] == '+') == reverse {
			body = append(body, " "+line[1:])
			prevEmitted = true
		} else {
			prevEmitted = false
		}
	}
	if kept == 0 {
		return "", errNothingSelected
	}
	header := fd.Header
	if kept < total || len(fd.Hunks) > 1 {
		header = partialHeader(fd.Header, reverse)
	}
	out := append(append(append([]string{}, header...), h.Header), body...)
	return strings.Join(out, "\n") + "\n", nil
}

// partialHeader fixes a file header when only part of the file's changes is
// applied: a partial "deleted file" patch must not delete the file, and a
// partial reverse "new file" patch must not remove it.
func partialHeader(header []string, reverse bool) []string {
	var oldName, newName string
	for _, l := range header {
		if strings.HasPrefix(l, "--- a/") {
			oldName = l[len("--- a/"):]
		}
		if strings.HasPrefix(l, "+++ b/") {
			newName = l[len("+++ b/"):]
		}
	}
	out := make([]string, 0, len(header))
	for _, l := range header {
		switch {
		case !reverse && strings.HasPrefix(l, "deleted file mode "):
			continue
		case !reverse && l == "+++ /dev/null" && oldName != "":
			l = "+++ b/" + oldName
		case reverse && strings.HasPrefix(l, "new file mode "):
			continue
		case reverse && l == "--- /dev/null" && newName != "":
			l = "--- a/" + newName
		}
		out = append(out, l)
	}
	return out
}
