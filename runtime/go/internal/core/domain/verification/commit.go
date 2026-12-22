package verification

import (
	"fmt"
	"slices"
)

type Decision struct {
	OK, Skip bool
	Reason   *Text
}

func CheckCommitCommand(command Text) Decision {
	const subjectMax = 70
	units := command.units
	if reason := hookBypassInBothShells(units); reason != "" {
		return reject(TextOf(reason))
	}
	gitEnd := wordEnd(units, "git", 0, true)
	if gitEnd < 0 || wordEnd(units, "commit", gitEnd, true) < 0 {
		return Decision{OK: true, Skip: true}
	}
	// The hook joins every message argument as a git paragraph and looks for flags outside them.
	args := messageArgs(units)
	var message []uint16
	unreadable, flagArg := false, false
	for i, arg := range args {
		unreadable = unreadable || arg.unreadable
		// An argument that is exactly the flag may reach git as the flag: x-m "--no-verify", -m -m "--no-verify".
		flagArg = flagArg || len(arg.text) == len("--no-verify") && hasASCIIPrefix(arg.text, "--no-verify")
		if i > 0 {
			message = append(message, '\n', '\n')
		}
		message = append(message, arg.text...)
	}
	// Flag text the shell words do not reach, as inside python -c '…', is blocked too; data words and message arguments
	// are not flags.
	masked := slices.Clone(units)
	for _, word := range dataWords(units) {
		clear(masked[word.start:word.end])
	}
	// An expansion ($_, $1, a vanishing $X), a function definition or arithmetic can read a masked word again or move it
	// into flag position, so nothing is masked.
	if slices.ContainsFunc(masked, func(unit uint16) bool { return asciiIn("$`(", unit) }) {
		copy(masked, units)
	}
	if flagArg || wordEnd(withoutMessages(masked), "--no-verify", 0, false) >= 0 {
		return reject(TextOf(noVerifyReason))
	}
	if len(args) == 0 || unreadable {
		return Decision{OK: true, Skip: true}
	}
	subject := message
	if end := slices.Index(message, '\n'); end >= 0 {
		subject = message[:end]
	}
	if !conventionalSubject(subject) {
		reason := TextOf("제목이 conventional 형식이 아님: \"")
		reason.units = append(reason.units, subject...)
		reason.units = append(reason.units, '"')
		return reject(reason)
	}
	if len(subject) > subjectMax {
		return reject(TextOf(fmt.Sprintf("제목 %d자 — %d자 초과", len(subject), subjectMax)))
	}
	if !HasRequirementReference(Text{units: message}) {
		return reject(TextOf("커밋 불변식: \"REQ: <slug>\" 또는 \"REQ: none (<사유>)\" 줄이 필요"))
	}
	return Decision{OK: true}
}

func reject(reason Text) Decision { return Decision{Reason: &reason} }

// withoutMessages mirrors the hook's command.replace(MESSAGE_ARG, ' ').
func withoutMessages(units []uint16) []uint16 {
	var rest []uint16
	last := 0
	for _, arg := range messageArgs(units) {
		rest = append(append(rest, units[last:arg.start]...), ' ')
		last = arg.end
	}
	return append(rest, units[last:]...)
}

func wordEnd(units []uint16, word string, start int, requireStart bool) int {
	for i := start; i+len(word) <= len(units); i++ {
		end := i + len(word)
		if (end == len(units) || !asciiWord(units[end])) &&
			(!requireStart || i == 0 || !asciiWord(units[i-1])) &&
			hasASCIIPrefix(units[i:], word) {
			return end
		}
	}
	return -1
}

func asciiWord(unit uint16) bool {
	return asciiLowerOrDigit(unit) || unit >= 'A' && unit <= 'Z' || unit == '_'
}

func asciiLowerOrDigit(unit uint16) bool {
	return unit >= 'a' && unit <= 'z' || unit >= '0' && unit <= '9'
}

type messageArg struct {
	start, end int
	text       []uint16
	unreadable bool
}

// messageArgs mirrors the hook's global match: each "-m" tries a heredoc argument, then a quoted one.
func messageArgs(units []uint16) []messageArg {
	var args []messageArg
	for start := 0; start+2 < len(units); {
		if units[start] != '-' || units[start+1] != 'm' || !jsWhitespace(units[start+2]) {
			start++
			continue
		}
		quote := start + 3
		for quote < len(units) && jsWhitespace(units[quote]) {
			quote++
		}
		arg, ok := heredocArg(units, quote)
		if !ok {
			arg, ok = quotedArg(units, quote)
		}
		if !ok {
			start++
			continue
		}
		arg.start = start
		args = append(args, arg)
		start = arg.end
	}
	return args
}

func heredocArg(units []uint16, i int) (messageArg, bool) {
	if !hasASCIIPrefix(units[i:], "\"$(cat") {
		return messageArg{}, false
	}
	i += len("\"$(cat")
	spaces := i
	for i < len(units) && jsWhitespace(units[i]) {
		i++
	}
	if i == spaces || !hasASCIIPrefix(units[i:], "<<") {
		return messageArg{}, false
	}
	i += 2
	stripTabs := i < len(units) && units[i] == '-'
	if stripTabs {
		i++
	}
	for i < len(units) && jsWhitespace(units[i]) {
		i++
	}
	var quote uint16
	if i < len(units) && (units[i] == '\'' || units[i] == '"') {
		quote = units[i]
		i++
	}
	tagStart := i
	if i == len(units) || !asciiWord(units[i]) || units[i] >= '0' && units[i] <= '9' {
		return messageArg{}, false
	}
	for i < len(units) && asciiWord(units[i]) {
		i++
	}
	tag := units[tagStart:i]
	if quote != 0 {
		if i == len(units) || units[i] != quote {
			return messageArg{}, false
		}
		i++
	}
	if i == len(units) || units[i] != '\n' {
		return messageArg{}, false
	}
	body := i + 1
	for end := body; end < len(units); end++ {
		if units[end] != '\n' {
			continue
		}
		if close, ok := heredocClose(units, end+1, tag); ok {
			text := slices.Clone(units[body:end])
			if stripTabs {
				text = stripLineTabs(text)
			}
			return messageArg{end: close, text: text}, true
		}
	}
	return messageArg{}, false
}

// stripLineTabs mirrors JavaScript's /^\t+/gm: tabs are dropped at the start and after every JS line terminator.
func stripLineTabs(text []uint16) []uint16 {
	out := text[:0]
	lineStart := true
	for _, unit := range text {
		if lineStart && unit == '\t' {
			continue
		}
		out = append(out, unit)
		lineStart = unit == '\n' || unit == '\r' || unit == 0x2028 || unit == 0x2029
	}
	return out
}

func heredocClose(units []uint16, i int, tag []uint16) (int, bool) {
	blank := func(unit uint16) bool { return unit == ' ' || unit == '\t' }
	for i < len(units) && blank(units[i]) {
		i++
	}
	if len(units)-i < len(tag) || !slices.Equal(units[i:i+len(tag)], tag) {
		return 0, false
	}
	i += len(tag)
	for i < len(units) && blank(units[i]) {
		i++
	}
	if i == len(units) || units[i] != '\n' {
		return 0, false
	}
	i++
	for i < len(units) && jsWhitespace(units[i]) {
		i++
	}
	if i+1 < len(units) && units[i] == ')' && units[i+1] == '"' {
		return i + 2, true
	}
	return 0, false
}

func quotedArg(units []uint16, quote int) (messageArg, bool) {
	if quote >= len(units) {
		return messageArg{}, false
	}
	content := units[quote+1:]
	end := -1
	switch units[quote] {
	case '\'':
		end = slices.Index(content, '\'')
	case '"':
		end = doubleQuoteEnd(content)
	}
	if end < 0 {
		return messageArg{}, false
	}
	raw := content[:end]
	// The hook performs two literal substitutions on each quoted argument.
	text := replaceEscapedUnit(slices.Clone(raw), 'n', '\n')
	text = replaceEscapedUnit(text, '"', '"')
	return messageArg{end: quote + end + 2, text: text, unreadable: units[quote] == '"' && hasASCIIPrefix(raw, "$(")}, true
}

func doubleQuoteEnd(units []uint16) int {
	for i := 0; i < len(units); i++ {
		switch units[i] {
		case '"':
			return i
		case '\\':
			i++
			if i == len(units) || jsLineTerminator(units[i]) {
				return -1
			}
		}
	}
	return -1
}

func replaceEscapedUnit(units []uint16, escaped, replacement uint16) []uint16 {
	out := units[:0]
	for i := 0; i < len(units); i++ {
		unit := units[i]
		if unit == '\\' && i+1 < len(units) && units[i+1] == escaped {
			unit = replacement
			i++
		}
		out = append(out, unit)
	}
	return out
}

func conventionalSubject(units []uint16) bool {
	// Subject extraction splits on LF, while the regex's dot stops at other JS line terminators too.
	if end := slices.IndexFunc(units, jsLineTerminator); end >= 0 {
		units = units[:end]
	}
	for _, kind := range [...]string{"feat", "fix", "refactor", "docs", "test", "chore", "perf", "ci", "style", "build"} {
		if !hasASCIIPrefix(units, kind) {
			continue
		}
		tail := units[len(kind):]
		if len(tail) > 2 && hasASCIIPrefix(tail, ": ") {
			return true
		}
		if len(tail) == 0 || tail[0] != '(' {
			return false
		}
		for end := 2; end+3 < len(tail); end++ {
			if hasASCIIPrefix(tail[end:], "): ") {
				return true
			}
		}
		return false
	}
	return false
}

func HasRequirementReference(text Text) bool {
	return hasLine(text.units, requirementLine)
}

func hasLine(units []uint16, match func([]uint16) bool) bool {
	start := 0
	for end, unit := range units {
		if jsLineTerminator(unit) {
			if match(units[start:end]) {
				return true
			}
			start = end + 1
		}
	}
	return match(units[start:])
}

func requirementLine(line []uint16) bool {
	const prefix = "REQ: "
	if len(line) <= len(prefix) || !hasASCIIPrefix(line, prefix) {
		return false
	}
	value := line[len(prefix):]
	if len(value) > len("none ()") && hasASCIIPrefix(value, "none (") && value[len(value)-1] == ')' {
		return true
	}
	if !asciiLowerOrDigit(value[0]) {
		return false
	}
	for _, unit := range value[1:] {
		if !asciiLowerOrDigit(unit) && unit != '-' {
			return false
		}
	}
	return true
}
