package verification

import (
	"slices"
	"strings"
)

const (
	noVerifyReason   = "--no-verify 금지 — 우회는 CI에서 잡힌다. 훅/검사를 고치든가 사유를 REQ에 남겨라"
	unreadableReason = "셸 확장이나 읽지 못한 구문 때문에 git commit 인자가 --no-verify인지 확인할 수 없다 — 플래그는 그대로 쓰고, 경로 확장은 -- 뒤에, 값 확장은 따옴표 안에 넘겨라"
	valueShort       = "mFcCtU"
	optionalShort    = "Su"
)

// From git 2.56's commit options: --no-ver and shorter are ambiguous with --no-verbose, so git rejects them.
var (
	noVerifyLong = []string{"no-veri", "no-verif", "no-verify"}
	valueLong    = []string{"author", "cleanup", "date", "file", "fixup", "inter-hunk-context", "message", "pathspec-from-file", "reedit-message", "reuse-message", "squash", "template", "trailer", "unified"}
	gitValue     = []string{"-C", "-c", "--git-dir", "--work-tree", "--namespace", "--super-prefix", "--config-env", "--shallow-file", "--attr-source"}
	operators    = []string{";;&", "&>>", "<<<", "<<-", ">&|", ">&!", "&>|", "&>!", ">>|", ">>!", "&&", "||", ";;", ";&", "|&", "&>", "<<", "<>", "<&", ">>", ">&", ">|", ">!", "&", "|", ";", "(", ")", "<", ">"}
)

// shellWord is a word as bash splits it: text holds the literal units before the first expansion, and multi marks a
// brace expansion that makes several words.
type shellWord struct {
	text    []uint16
	dynamic bool
	quoted  bool
	multi   bool
}

// hookBypass reads the arguments of every git commit the way git's option parser does.
func hookBypass(command []uint16) string {
	words, failed := shellWords(command)
	for i, git := range words {
		if git == nil || git.dynamic || !isGit(git.text) {
			continue
		}
		j := i + 1
		for j < len(words) && words[j] != nil && !words[j].dynamic && hasASCIIPrefix(words[j].text, "-") {
			j++
			if oneOf(gitValue, words[j-1].text) {
				j++
			}
		}
		if j >= len(words) || words[j] == nil {
			continue
		}
		sub := words[j]
		// An expansion that could become commit or a global option: read the words after it as commit arguments.
		if sub.dynamic && (prefixOf(sub.text, "commit") || hasASCIIPrefix(sub.text, "-")) && (sub.multi || commitBypass(words, j+1) != "") {
			return unreadableReason
		}
		if !sub.dynamic && equalASCII(sub.text, "commit") {
			if reason := commitBypass(words, j+1); reason != "" {
				return reason
			}
		}
	}
	// Nothing after a parse failure was read.
	bare := slices.DeleteFunc(slices.Clone(command), func(unit uint16) bool { return unit == '"' || unit == '\'' || unit == '\\' })
	if failed && containsFoldASCII(bare, "git") && containsFoldASCII(bare, "commit") {
		return unreadableReason
	}
	return ""
}

// commitBypass blocks an expansion that could become the flag: skipping it would let git commit $(echo -n) defeat the
// check, and a flag can always be written out. shortcut: an expansion that splits into more words on blanks or vanishes
// when empty (M='x -n'; git commit -m $M) is not followed, since blocking it would also block git commit -F $W/msg.txt.
func commitBypass(words []*shellWord, j int) string {
	for value := false; j < len(words) && words[j] != nil; j++ {
		text, dynamic := words[j].text, words[j].dynamic
		if words[j].multi {
			return unreadableReason
		}
		if value {
			value = false
			continue
		}
		if !dynamic && (equalASCII(text, "--") || equalASCII(text, "--end-of-options")) {
			return ""
		}
		switch {
		case hasASCIIPrefix(text, "--"):
			name := text[2:]
			if slices.Contains(name, '=') {
				continue
			}
			if dynamic && prefixOf(name, "no-verify") {
				return unreadableReason
			}
			if !dynamic && oneOf(noVerifyLong, name) {
				return noVerifyReason
			}
			// A value option takes the next word even abbreviated (--mess); git rejects a prefix shared with another option.
			value = !dynamic && slices.ContainsFunc(valueLong, func(option string) bool { return prefixOf(name, option) })
		case hasASCIIPrefix(text, "-"):
			k := 1
			for k < len(text) && text[k] != 'n' && !asciiIn(valueShort+optionalShort, text[k]) {
				k++
			}
			if k < len(text) && text[k] == 'n' {
				return noVerifyReason
			}
			if k == len(text) && dynamic {
				return unreadableReason
			}
			value = !dynamic && k == len(text)-1 && asciiIn(valueShort, text[k])
		case dynamic && len(text) == 0:
			return unreadableReason
		}
	}
	return ""
}

// shellWords splits a command as bash does; nil ends a command. Commands inside substitutions follow the rest.
// failed reports that splitting stopped where bash would fail to parse.
func shellWords(command []uint16) ([]*shellWord, bool) {
	var inner []*shellWord
	top := &wordScan{s: command, inner: &inner}
	failed := top.scan(0, false, false) < 0
	return append(append(top.words, nil), inner...), failed
}

type heredoc struct {
	delimiter []uint16
	stripTabs bool
	expands   bool
}

type wordScan struct {
	s        []uint16
	inner    *[]*shellWord
	words    []*shellWord
	word     *shellWord
	target   string
	heredocs []heredoc
	cases    int
}

func (w *wordScan) piece() {
	if w.word == nil {
		w.word = &shellWord{}
	}
}

func (w *wordScan) literal(units ...uint16) {
	w.piece()
	if !w.word.dynamic {
		w.word.text = append(w.word.text, units...)
	}
}

func (w *wordScan) expansion() {
	w.piece()
	w.word.dynamic = true
}

func (w *wordScan) quote() {
	w.piece()
	w.word.quoted = true
}

func (w *wordScan) finish() {
	switch {
	case w.word != nil && w.target != "":
		if w.target == "<<" || w.target == "<<-" {
			w.heredocs = append(w.heredocs, heredoc{w.word.text, w.target == "<<-", !w.word.quoted})
		}
		w.target = ""
	case w.word != nil:
		// A case pattern's ')' inside $(…) does not close the substitution.
		if (len(w.words) == 0 || w.words[len(w.words)-1] == nil) && !w.word.dynamic && !w.word.quoted {
			if equalASCII(w.word.text, "case") {
				w.cases++
			} else if equalASCII(w.word.text, "esac") {
				w.cases--
			}
		}
		w.words = append(w.words, w.word)
	}
	w.word = nil
}

// scan returns the index after a nested scan's closing ')', or -1 where bash would fail to parse. body scans the
// body of an unquoted heredoc.
func (w *wordScan) scan(i int, nested, body bool) int {
	s := w.s
	if body {
		for i >= 0 && i < len(s) {
			switch s[i] {
			case '\\':
				i += 2
			case '$':
				i = w.dollar(i, true)
			case '`':
				i = w.backtick(i)
			default:
				i++
			}
		}
		return i
	}
	depth := 0
	for i < len(s) {
		c := s[i]
		switch {
		case c == ' ' || c == '\t':
			w.finish()
			i++
		case c == '\n':
			w.finish()
			w.words = append(w.words, nil)
			i = w.skipHeredocs(i + 1)
		case c == '#' && w.word == nil:
			i = indexFrom(s, '\n', i)
			if i < 0 {
				i = len(s)
			}
		case c == '\\':
			if i+1 == len(s) {
				w.quote()
				w.literal('\\')
			} else if s[i+1] != '\n' {
				w.quote()
				w.literal(s[i+1])
			}
			i += 2
		case c == '\'':
			end := indexFrom(s, '\'', i+1)
			w.quote()
			if end < 0 {
				return -1
			}
			w.literal(s[i+1 : end]...)
			i = end + 1
		case c == '"':
			w.quote()
			i = w.dquote(i + 1)
		case c == '$':
			i = w.dollar(i, false)
		case c == '`':
			i = w.backtick(i)
		case (c == '<' || c == '>') && i+1 < len(s) && s[i+1] == '(':
			i = w.substitution(s, i+2, true, false)
			w.expansion()
		case c == '(' && w.word != nil:
			// zsh glob qualifier f(N), array a=(…)
			i = w.substitution(s, i+1, true, false)
			w.expansion()
		case c == '{':
			// A brace with a comma or .. is bash's brace expansion into several words; without one it is literal (HEAD@{1}).
			if end := indexFrom(s, '}', i); end >= 0 && (slices.Contains(s[i+1:end], ',') || indexDots(s[i+1:end])) {
				w.expansion()
				w.word.multi = true
			}
			w.literal(c)
			i++
		default:
			op := operatorAt(s, i)
			if op == "" {
				w.literal(c)
				i++
				break
			}
			w.finish()
			i += len(op)
			switch {
			case strings.ContainsAny(op, "<>"):
				w.target = op
			case nested && op == ")" && depth == 0 && w.cases == 0:
				return i
			default:
				if op == "(" {
					depth++
				} else if op == ")" && depth > 0 {
					depth--
				}
				w.words = append(w.words, nil)
			}
		}
		if i < 0 {
			return -1
		}
	}
	w.finish()
	if nested {
		return -1
	}
	return i
}

func (w *wordScan) substitution(s []uint16, j int, nested, body bool) int {
	sub := &wordScan{s: s, inner: w.inner}
	end := sub.scan(j, nested, body)
	*w.inner = append(append(*w.inner, nil), sub.words...)
	return end
}

func (w *wordScan) backtick(j int) int {
	end := j + 1
	for end < len(w.s) && w.s[end] != '`' {
		if w.s[end] == '\\' {
			end++
		}
		end++
	}
	if end >= len(w.s) || w.substitution(w.s[j+1:end], 0, false, false) < 0 {
		return -1
	}
	w.expansion()
	return end + 1
}

func (w *wordScan) ansiC(j int) int {
	s := w.s
	w.quote()
	for j < len(s) && s[j] != '\'' {
		if s[j] != '\\' {
			w.literal(s[j])
			j++
			continue
		}
		if code, n, ok := escapeNumber(s[j+1:]); ok {
			// Shells cut the word after NUL differently, so it is unknown. A unit outside ASCII is never a flag character.
			switch {
			case code == 0:
				w.expansion()
			case code >= 0x80:
				w.literal(0xfffd)
			default:
				w.literal(uint16(code))
			}
			j += 1 + n
			continue
		}
		switch {
		case j+1 == len(s):
			j += 2
		case s[j+1] == 'c':
			w.literal(0xfffd)
			if j+2 < len(s) && s[j+2] == '\'' {
				j += 2
			} else {
				j += 3
			}
		case asciiIn("abeEfnrtv", s[j+1]):
			w.literal(0xfffd)
			j += 2
		default:
			// \\ \' \" \? are that unit. bash keeps the backslash of an unknown escape and zsh drops it; only dropping can make a flag.
			w.literal(s[j+1])
			j += 2
		}
	}
	if j < len(s) {
		return j + 1
	}
	return -1
}

// escapeNumber reads \xHH, \uHHHH, \UHHHHHHHH or \nnn (octal, wrapped to a byte) after the backslash.
func escapeNumber(t []uint16) (code, n int, ok bool) {
	digits := func(start, limit, base int) (int, int) {
		value, k := 0, start
		for ; k < len(t) && k-start < limit; k++ {
			d := digitValue(t[k])
			if d < 0 || d >= base {
				break
			}
			value = value*base + d
		}
		return value, k
	}
	if len(t) == 0 {
		return 0, 0, false
	}
	limit := 0
	switch t[0] {
	case 'x':
		limit = 2
	case 'u':
		limit = 4
	case 'U':
		limit = 8
	case '0', '1', '2', '3', '4', '5', '6', '7':
		value, k := digits(0, 3, 8)
		return value & 0xff, k, true
	default:
		return 0, 0, false
	}
	value, k := digits(1, limit, 16)
	return value, k, k > 1
}

func digitValue(unit uint16) int {
	switch {
	case unit >= '0' && unit <= '9':
		return int(unit - '0')
	case unit >= 'a' && unit <= 'f':
		return int(unit-'a') + 10
	case unit >= 'A' && unit <= 'F':
		return int(unit-'A') + 10
	}
	return -1
}

func (w *wordScan) dollar(j int, quoted bool) int {
	s := w.s
	var c uint16 // NUL matches no case below, like a missing unit.
	if j+1 < len(s) {
		c = s[j+1]
	}
	switch {
	case c == '\'' && !quoted:
		return w.ansiC(j + 2)
	case c == '"' && !quoted:
		w.quote()
		return w.dquote(j + 2)
	case c == '(':
		end := w.substitution(s, j+2, true, false)
		w.expansion()
		return end
	case c == '{':
		// Substitutions inside ${…} run too.
		w.expansion()
		k := j + 2
		for k >= 0 && k < len(s) && s[k] != '}' {
			switch {
			case s[k] == '\\':
				k += 2
			case s[k] == '\'' && !quoted:
				if end := indexFrom(s, '\'', k+1); end >= 0 {
					k = end + 1
				} else {
					k = -1
				}
			case s[k] == '"':
				k = w.dquote(k + 1)
			case s[k] == '$':
				k = w.dollar(k, quoted)
			case s[k] == '`':
				k = w.backtick(k)
			default:
				k++
			}
		}
		if k >= 0 && k < len(s) {
			return k + 1
		}
		return -1
	case c == '_' || c >= 'A' && c <= 'Z' || c >= 'a' && c <= 'z':
		end := j + 2
		for end < len(s) && asciiWord(s[end]) {
			end++
		}
		w.expansion()
		return end
	case c >= '0' && c <= '9' || c != 0 && asciiIn("@*#?$!~=^+-", c):
		// ~ = ^ + are zsh expansion flags ($~N).
		w.expansion()
		return j + 2
	}
	w.literal('$')
	return j + 1
}

func (w *wordScan) dquote(j int) int {
	s := w.s
	for j < len(s) && s[j] != '"' {
		switch c := s[j]; {
		case c == '\\' && j+1 < len(s) && asciiIn("$`\"\\\n", s[j+1]):
			if s[j+1] != '\n' {
				w.literal(s[j+1])
			}
			j += 2
		case c == '$':
			j = w.dollar(j, true)
		case c == '`':
			j = w.backtick(j)
		default:
			w.literal(c)
			j++
		}
		if j < 0 {
			return -1
		}
	}
	if j < len(s) {
		return j + 1
	}
	return -1
}

// skipHeredocs treats an unterminated heredoc as a parse failure. Substitutions run in the body of an unquoted delimiter.
func (w *wordScan) skipHeredocs(j int) int {
	s := w.s
	docs := w.heredocs
	w.heredocs = nil
	for _, doc := range docs {
		start := j
		for {
			if j >= len(s) {
				return -1
			}
			end := indexFrom(s, '\n', j)
			if end < 0 {
				end = len(s)
			}
			line, bodyEnd := s[j:end], j
			j = min(end+1, len(s))
			for doc.stripTabs && len(line) > 0 && line[0] == '\t' {
				line = line[1:]
			}
			if !slices.Equal(line, doc.delimiter) {
				continue
			}
			if doc.expands && w.substitution(s[start:bodyEnd], 0, false, true) < 0 {
				return -1
			}
			break
		}
	}
	return j
}

func operatorAt(units []uint16, i int) string {
	for _, op := range operators {
		if hasASCIIPrefix(units[i:], op) {
			return op
		}
	}
	return ""
}

func indexFrom(units []uint16, unit uint16, from int) int {
	if i := slices.Index(units[from:], unit); i >= 0 {
		return from + i
	}
	return -1
}

func indexDots(units []uint16) bool {
	for i := 0; i+1 < len(units); i++ {
		if units[i] == '.' && units[i+1] == '.' {
			return true
		}
	}
	return false
}

// isGit matches git, =git (zsh) and a path ending in /git, ignoring ASCII case for case-insensitive file systems.
func isGit(units []uint16) bool {
	n := len(units)
	return n >= 3 && equalFoldASCII(units[n-3:], "git") && (n == 3 || units[n-4] == '/' || n == 4 && units[0] == '=')
}

// prefixOf reports whether units is a prefix of word.
func prefixOf(units []uint16, word string) bool {
	return len(units) <= len(word) && equalASCII(units, word[:len(units)])
}

func equalFoldASCII(units []uint16, lower string) bool {
	if len(units) != len(lower) {
		return false
	}
	for i, unit := range units {
		if unit >= 'A' && unit <= 'Z' {
			unit += 'a' - 'A'
		}
		if unit != uint16(lower[i]) {
			return false
		}
	}
	return true
}

func containsFoldASCII(units []uint16, lower string) bool {
	for i := 0; i+len(lower) <= len(units); i++ {
		if equalFoldASCII(units[i:i+len(lower)], lower) {
			return true
		}
	}
	return false
}

func oneOf(options []string, units []uint16) bool {
	return slices.ContainsFunc(options, func(option string) bool { return equalASCII(units, option) })
}

func asciiIn(set string, unit uint16) bool {
	return unit < 0x80 && strings.IndexByte(set, byte(unit)) >= 0
}
