package verification

import (
	"slices"
	"strings"
)

const (
	noVerifyReason   = "--no-verify 금지 — 우회는 CI에서 잡힌다. 훅/검사를 고치든가 사유를 REQ에 남겨라"
	unreadableReason = "셸 확장이나 읽지 못한 구문 때문에 git commit 인자가 --no-verify인지 확인할 수 없다 — 플래그는 그대로 쓰고, 경로 확장은 -- 뒤에, 값 확장은 따옴표 안에 넘겨라"
	hooksPathReason  = "core.hooksPath를 바꿔 git hook을 끄는 커밋 금지 — 우회는 CI에서 잡힌다. 훅/검사를 고치든가 사유를 REQ에 남겨라"
	valueShort       = "mFcCtU"
	optionalShort    = "Su"
	// maxNesting bounds shell syntax and strings read again. Deeper is unreadable: Node would overflow its stack, and a
	// hook that ends with exit 1 lets the commit through.
	maxNesting = 100
)

// From git 2.56's commit options: --no-ver and shorter are ambiguous with --no-verbose, so git rejects them.
var (
	noVerifyLong = []string{"no-veri", "no-verif", "no-verify"}
	valueLong    = []string{"author", "cleanup", "date", "file", "fixup", "inter-hunk-context", "message", "pathspec-from-file", "reedit-message", "reuse-message", "squash", "template", "trailer", "unified"}
	gitValue     = []string{"-C", "-c", "--git-dir", "--work-tree", "--namespace", "--super-prefix", "--config-env", "--shallow-file", "--attr-source"}
	shells       = []string{"bash", "sh", "zsh", "dash", "ksh", "mksh", "ash"}
	// envLong lists GNU env's long options, which take abbreviations as git's do; the first four take the next word.
	envLong = []string{"argv0", "chdir", "split-string", "unset", "block-signal", "debug", "default-signal", "help", "ignore-environment", "ignore-signal", "list-signal-handling", "null", "version"}
	// A command that runs only these has no program that reads echo and grep arguments or git commit message values as code.
	dataCommands = []string{"cd", "echo", "grep", "git"}
	operators    = []string{"&>>!", "&>>|", ">>&!", ">>&|", ";;&", "&>>", ">>&", "<<<", "<<-", ">&|", ">&!", "&>|", "&>!", ">>|", ">>!", "&&", "||", ";;", ";&", "|&", "&>", "<<", "<>", "<&", ">>", ">&", ">|", ">!", "&", "|", ";", "(", ")", "<", ">"}
)

// shellWord is a word as bash splits it: text holds the literal units before the first expansion, and multi marks a
// brace expansion that makes several words. template holds the decoded units with each expansion as written, and
// opaque marks a word template cannot represent.
type shellWord struct {
	text     []uint16
	dynamic  bool
	quoted   bool
	multi    bool
	template []uint16
	opaque   bool
	// code marks a $( or ` that came in as literal units; dollar marks a literal $ as the last unit.
	code, dollar bool
	// stdin holds what a heredoc or <<< gives this command's first word to read, as nestedCommands returns it.
	stdin [][]uint16
	// start and end are the word's units in the scanned string.
	start, end int
}

// commandRead is what hookBypass found in one command string; opaque marks an expansion in command position.
type commandRead struct {
	reason  string
	opaque  bool
	hooks   bool
	commits bool
}

// hookBypassInBothShells reads the command as zsh and as bash, which read >! differently: zsh takes the next word as
// the file name, bash takes > with the file name !. A sure bypass in either shell wins, then an unreadable read.
func hookBypassInBothShells(command []uint16) string {
	zsh := hookBypass(command, map[string]*commandRead{}, new(int), false).reason
	if zsh != "" && zsh != unreadableReason {
		return zsh
	}
	bash := hookBypass(command, map[string]*commandRead{}, new(int), true).reason
	if bash != "" && bash != unreadableReason || zsh == "" {
		return bash
	}
	return zsh
}

// hookBypass reads the arguments of every git commit the way git's option parser does. memo reads each nested command
// string once, so eval eval … does not take exponential time; nesting counts the constructs being read. bash reads
// redirections ending in ! as bash does.
func hookBypass(command []uint16, memo map[string]*commandRead, nesting *int, bash bool) *commandRead {
	key := unitsKey(command)
	if result, ok := memo[key]; ok {
		return result
	}
	result := &commandRead{}
	memo[key] = result
	result.reason = readCommands(command, memo, nesting, bash, result)
	return result
}

func readCommands(command []uint16, memo map[string]*commandRead, nesting *int, bash bool, result *commandRead) string {
	words, _, unknown := shellWords(command, nesting, bash)
	commits, hooks, xargs := false, false, false
	for i, word := range words {
		if word == nil {
			xargs = false
			continue
		}
		// An assignment (X=$(…)) is not a command, and the word after it is still in command position.
		head := i == 0 || words[i-1] == nil || assignment(words[i-1].text) || !words[i-1].dynamic && reservedPrefix(words[i-1].text)
		if word.dynamic && head && !assignment(word.text) {
			result.opaque = true
		}
		var texts [][]uint16
		if !word.dynamic {
			name := word.text
			for k := len(name) - 1; k >= 0; k-- {
				if name[k] == '/' {
					name = name[k+1:]
					break
				}
			}
			hooks = hooks || configEnv(word.text)
			xargs = xargs || equalASCII(name, "xargs")
			// Strings that bash -c, eval and alias read again are commands too. An expansion in their command position
			// runs code nobody can read.
			texts = nestedCommands(words, i, name, head)
		}
		// A literal $(…) or `…` in an assigned value runs when arithmetic (a[$(…)]) or PS4 reads the value again.
		// shortcut: a value put in outside an assignment word, as read or printf -v do, is not read.
		if word.code && assigns(word.text) {
			if word.multi || word.opaque {
				texts = append(texts, nil)
			} else {
				texts = append(texts, word.template)
			}
		} else if word.code && slices.Contains(word.template, '[') && !word.multi && !word.opaque && *nesting < maxNesting {
			// Arithmetic runs the subscript of a value printf -v put in too. A literal that is no assignment is often a
			// regular expression, so it blocks only when reading it finds a sure bypass.
			// shortcut: values put in by read and heredoc are not read.
			*nesting++
			reason := hookBypass(word.template, memo, nesting, bash).reason
			*nesting--
			if reason != "" && reason != unreadableReason {
				return reason
			}
		}
		for _, text := range texts {
			nested := &commandRead{opaque: true}
			if text != nil && *nesting < maxNesting {
				*nesting++
				nested = hookBypass(text, memo, nesting, bash)
				*nesting--
			}
			if nested.reason != "" {
				return nested.reason
			}
			unknown = unknown || nested.opaque
			// A core.hooksPath change or a commit inside counts together with the outer command.
			hooks = hooks || nested.hooks
			commits = commits || nested.commits
		}
		// An expanded command name could be git; it is read only when a literal commit follows.
		git := !word.dynamic && isGit(word.text)
		if !git && !word.dynamic {
			continue
		}
		j, unknownKey := i+1, false
		var keys [][]uint16
		// A long option whose value alone is an expansion (--git-dir="$X") has a known name and is skipped.
		for j < len(words) && words[j] != nil && (!words[j].dynamic || longWithValue(words[j].text)) && hasASCIIPrefix(words[j].text, "-") {
			option := words[j].text
			var value *shellWord
			if j+1 < len(words) {
				value = words[j+1]
			}
			switch {
			case hasASCIIPrefix(option, "--config-env="):
				if words[j].dynamic && !slices.Contains(option[len("--config-env="):], '=') {
					unknownKey = true
				}
				keys = append(keys, configKey(option[len("--config-env="):]))
			case (equalASCII(option, "-c") || equalASCII(option, "--config-env")) && value != nil:
				if value.dynamic && !slices.Contains(value.text, '=') || value.multi {
					unknownKey = true
				}
				keys = append(keys, configKey(value.text))
			}
			j++
			if oneOf(gitValue, option) {
				j++
			}
		}
		if j >= len(words) || words[j] == nil {
			continue
		}
		sub := words[j]
		if git && !sub.dynamic && equalASCII(sub.text, "config") && slices.ContainsFunc(words[j+1:commandEnd(words, j)], func(w *shellWord) bool {
			return !w.dynamic && containsFoldASCII(w.text, "hookspath")
		}) {
			hooks = true
		}
		if git && !sub.dynamic && slices.ContainsFunc(keys, func(key []uint16) bool {
			return len(key) == len("alias.")+len(sub.text) && equalFoldASCII(key[:len("alias.")], "alias.") && equalFoldUnits(key[len("alias."):], sub.text)
		}) {
			return unreadableReason
		}
		// An expansion that could become commit or a global option: read the words after it as commit arguments.
		if git && sub.dynamic && (prefixOf(sub.text, "commit") || hasASCIIPrefix(sub.text, "-")) && (sub.multi || commitBypass(words, j+1, nil) != "") {
			return unreadableReason
		}
		if sub.dynamic || !equalASCII(sub.text, "commit") {
			continue
		}
		commits = true
		// xargs appends the values it reads to the arguments.
		if unknownKey || xargs {
			return unreadableReason
		}
		if slices.ContainsFunc(keys, func(key []uint16) bool { return equalFoldASCII(key, "core.hookspath") }) {
			return hooksPathReason
		}
		if reason := commitBypass(words, j+1, nil); reason != "" {
			if git {
				return reason
			}
			return unreadableReason
		}
	}
	result.hooks, result.commits = hooks, commits
	if hooks && commits {
		return hooksPathReason
	}
	// Nothing after a parse failure, nor a nested command of unknown value, was read.
	bare := slices.DeleteFunc(slices.Clone(command), func(unit uint16) bool { return unit == '"' || unit == '\'' || unit == '\\' })
	if unknown && containsFoldASCII(bare, "git") && containsFoldASCII(bare, "commit") {
		return unreadableReason
	}
	return ""
}

// nestedCommands returns the strings a shell reads again as commands when words[i] is bash -c, eval, alias, source,
// trap or env -S; nil stands for one it cannot represent, such as a shell reading commands from stdin. A shell reads the template: an
// expansion kept as written is read again as one.
// shortcut: a shell reads ; or && in an argument expansion's value as commands, but this sees one word (eval "cargo $c").
// Treating it as unknown blocked 2 of 1,237 real commands. Widen once assignments in the same command are followed.
func nestedCommands(words []*shellWord, i int, name []uint16, head bool) [][]uint16 {
	command := words[i].text
	reread := head && (oneOf([]string{"eval", "alias", "source", ".", "trap"}, command) || equalASCII(name, "env"))
	if !reread && !oneOf(shells, name) {
		return nil
	}
	rest := words[i+1 : commandEnd(words, i)]
	text := func(w *shellWord) []uint16 {
		if w.multi || w.opaque {
			return nil
		}
		return append([]uint16{}, w.template...)
	}
	generated := func(k int) bool {
		return k < len(rest) && rest[k].dynamic && hasASCIIPrefix(rest[k].template, "<(")
	}
	switch {
	case equalASCII(command, "eval"):
		if len(rest) == 0 {
			return nil
		}
		joined := []uint16{}
		for k, w := range rest {
			if text(w) == nil {
				return [][]uint16{nil}
			}
			if k > 0 {
				joined = append(joined, ' ')
			}
			joined = append(joined, w.template...)
		}
		return [][]uint16{joined}
	case equalASCII(command, "trap"):
		k := 0
		if len(rest) > 0 && !rest[0].dynamic && equalASCII(rest[0].text, "--") {
			k = 1
		}
		if k >= len(rest) || !rest[k].dynamic && (equalASCII(rest[k].text, "-l") || equalASCII(rest[k].text, "-p")) {
			return nil
		}
		return [][]uint16{text(rest[k])}
	case equalASCII(name, "env"):
		// env -S splits its string and runs it. Unlike a shell it splits at \_, which is turned into a blank before the
		// string is read; no other escape makes a flag. An unknown option may be -S, so its string is unknown.
		split := func(t []uint16) []uint16 {
			if t == nil {
				return nil
			}
			out := make([]uint16, 0, len(t))
			for k := 0; k < len(t); k++ {
				if t[k] == '\\' && k+1 < len(t) && t[k+1] == '_' {
					out = append(out, ' ')
					k++
				} else {
					out = append(out, t[k])
				}
			}
			return out
		}
		for k := 0; k < len(rest) && !rest[k].dynamic && hasASCIIPrefix(rest[k].text, "-") && !equalASCII(rest[k].text, "--"); k++ {
			option, next := rest[k].text, []uint16{}
			if k+1 < len(rest) {
				next = text(rest[k+1])
			}
			if hasASCIIPrefix(option, "--") {
				long, joined := option[2:], false
				if e := slices.Index(long, '='); e >= 0 {
					long, joined = long[:e], true
				}
				var names []string
				for _, n := range envLong {
					if len(long) <= len(n) && equalASCII(long, n[:len(long)]) {
						names = append(names, n)
					}
				}
				if len(long) == 0 || len(names) == 0 {
					return [][]uint16{nil}
				}
				if len(long) <= len("split-string") && equalASCII(long, "split-string"[:len(long)]) {
					if !joined {
						return [][]uint16{split(next)}
					}
					t := text(rest[k])
					if t == nil {
						return [][]uint16{nil}
					}
					return [][]uint16{split(t[slices.Index(t, '=')+1:])}
				}
				if !joined && !slices.ContainsFunc(names, func(n string) bool { return slices.Index(envLong, n) >= 4 }) {
					k++
				}
				continue
			}
			for c := 1; c < len(option); c++ {
				if asciiIn("i0v", option[c]) {
					continue
				}
				if option[c] == 'S' {
					if c+1 >= len(option) {
						return [][]uint16{split(next)}
					}
					t := text(rest[k])
					if t == nil {
						return [][]uint16{nil}
					}
					return [][]uint16{split(t[c+1:])}
				}
				if !asciiIn("uCPaLU", option[c]) {
					return [][]uint16{nil}
				}
				if c == len(option)-1 {
					k++
				}
				break
			}
		}
		return nil
	case equalASCII(command, "alias"):
		var texts [][]uint16
		for _, w := range rest {
			t := text(w)
			if t == nil {
				texts = append(texts, nil)
			} else if k := slices.Index(t, '='); k >= 0 {
				texts = append(texts, t[k+1:])
			}
		}
		return texts
	}
	shell := oneOf(shells, name)
	k, str, stdin := 0, false, false
	for ; shell && k < len(rest) && !rest[k].dynamic && len(rest[k].text) > 0 && (rest[k].text[0] == '-' || rest[k].text[0] == '+'); k++ {
		option := rest[k].text
		if equalASCII(option, "--") || equalASCII(option, "-") {
			k++
			break
		}
		if equalASCII(option, "--version") || equalASCII(option, "--help") {
			return nil
		}
		if len(option) == 2 && (option[1] == 'o' || option[1] == 'O') || oneOf([]string{"--rcfile", "--init-file", "--emulate"}, option) {
			k++
		} else if !hasASCIIPrefix(option, "--") {
			str = str || slices.Contains(option, 'c')
			stdin = stdin || slices.Contains(option, 's')
		}
	}
	if str {
		if k >= len(rest) {
			return nil
		}
		return [][]uint16{text(rest[k])}
	}
	if !head {
		return nil
	}
	// The shell or source reads commands from stdin or <(…) instead of a script file. The units of a heredoc or <<< are
	// read again even with a script file, which may read stdin; what comes through a pipe is unknown. Without -s an
	// expanded script position may be -c, so the next word is read too. shortcut: a script file's contents are not read.
	first := i
	for first > 0 && words[first-1] != nil {
		first--
	}
	var texts [][]uint16
	if generated(k) {
		texts = append(texts, nil)
	}
	if shell && !stdin && k < len(rest) && rest[k].dynamic && !generated(k) && k+1 < len(rest) {
		texts = append(texts, text(rest[k+1]))
	}
	switch {
	case words[first].stdin != nil:
		texts = append(texts, words[first].stdin...)
	case stdin || k >= len(rest) || !rest[k].dynamic && oneOf([]string{"/dev/stdin", "/dev/fd/0", "/proc/self/fd/0"}, rest[k].text):
		texts = append(texts, nil)
	}
	return texts
}

// reservedPrefix matches a word after which the next word is still in command position.
func reservedPrefix(text []uint16) bool {
	for _, word := range []string{"do", "then", "else", "elif", "if", "while", "until", "time", "!", "{", "exec", "command", "builtin", "env", "sudo", "nohup", "nice"} {
		if equalASCII(text, word) {
			return true
		}
	}
	return false
}

// assignment matches the literal start of NAME=….
func assignment(text []uint16) bool {
	k := 0
	for k < len(text) && (text[k] == '_' || text[k] >= 'A' && text[k] <= 'Z' || text[k] >= 'a' && text[k] <= 'z' || k > 0 && text[k] >= '0' && text[k] <= '9') {
		k++
	}
	return k > 0 && k < len(text) && text[k] == '='
}

// longWithValue reports a long option written with its value, --name=…, whose name is literal.
func longWithValue(text []uint16) bool {
	return hasASCIIPrefix(text, "--") && slices.Index(text[2:], '=') > 0
}

// assigns reports an assignment word: a name, an optional [subscript] and an optional +, then =.
func assigns(text []uint16) bool {
	k := 0
	for k < len(text) && (text[k] == '_' || text[k] >= 'A' && text[k] <= 'Z' || text[k] >= 'a' && text[k] <= 'z' || k > 0 && text[k] >= '0' && text[k] <= '9') {
		k++
	}
	if k == 0 {
		return false
	}
	if k < len(text) && text[k] == '[' {
		end := slices.Index(text[k:], ']')
		if end < 0 {
			return false
		}
		k += end + 1
	}
	if k < len(text) && text[k] == '+' {
		k++
	}
	return k < len(text) && text[k] == '='
}

// configEnv matches the GIT_CONFIG_* assignments git reads like -c, which can set core.hooksPath.
func configEnv(text []uint16) bool {
	if !hasASCIIPrefix(text, "GIT_CONFIG_") {
		return false
	}
	rest := text[len("GIT_CONFIG_"):]
	if hasASCIIPrefix(rest, "PARAMETERS=") || hasASCIIPrefix(rest, "COUNT=") {
		return true
	}
	if !hasASCIIPrefix(rest, "KEY_") {
		return false
	}
	k := len("KEY_")
	for k < len(rest) && rest[k] >= '0' && rest[k] <= '9' {
		k++
	}
	return k > len("KEY_") && k < len(rest) && rest[k] == '='
}

func configKey(setting []uint16) []uint16 {
	if k := slices.Index(setting, '='); k >= 0 {
		return setting[:k]
	}
	return setting
}

// dataWords returns the static words no program reads as code when a command runs only cd, echo, grep and git without a
// config change, and sends no output through a pipe or a redirection: echo and grep arguments and git commit message
// values. A function definition, an assignment or any other program leaves none. Message values are data the way the
// hook already treats a quoted message argument.
// shortcut: a heredoc message (git commit -F - <<EOF) and grep piped on (… | head) stay blocked; widen them if real
// commands hit them often.
func dataWords(command []uint16) []*shellWord {
	// Read as zsh, like the hook's first reading. The bash reading differs only at a redirection ending in !, which
	// already sends output to a file and leaves no data words.
	words, top, failed := shellWords(command, new(int), false)
	if failed || top.piped {
		return nil
	}
	var data []*shellWord
	for i, name := range words {
		if name == nil || i > 0 && words[i-1] != nil {
			continue
		}
		if name.dynamic || !oneOf(dataCommands, name.text) {
			return nil
		}
		j := i + 1
		var found []*shellWord
		switch {
		case equalASCII(name.text, "git"):
			for j < len(words) && words[j] != nil && !words[j].dynamic && hasASCIIPrefix(words[j].text, "-") {
				option := words[j].text
				if equalASCII(option, "-c") || equalASCII(option, "--config-env") || hasASCIIPrefix(option, "--config-env=") {
					return nil
				}
				j++
				if oneOf(gitValue, option) {
					j++
				}
			}
			if j < len(words) && words[j] != nil {
				if words[j].dynamic || equalASCII(words[j].text, "config") {
					return nil
				}
				if equalASCII(words[j].text, "commit") {
					commitBypass(words, j+1, &found)
				}
			}
		case !equalASCII(name.text, "cd"):
			for ; words[j] != nil; j++ {
				found = append(found, words[j])
			}
		}
		if i < len(top.words) {
			for _, word := range found {
				if !word.dynamic {
					data = append(data, word)
				}
			}
		}
	}
	return data
}

func commandEnd(words []*shellWord, from int) int {
	if k := slices.Index(words[from:], nil); k >= 0 {
		return from + k
	}
	return len(words)
}

// commitBypass blocks an expansion that could become the flag: skipping it would let git commit $(echo -n) defeat the
// check, and a flag can always be written out. shortcut: an expansion that splits into more words on blanks or vanishes
// when empty (M='x -n'; git commit -m $M) is not followed, since blocking it would also block git commit -F $W/msg.txt.
// messages, when not nil, collects the words that hold a message value: x in -m x, -mx and --mess=x.
func commitBypass(words []*shellWord, j int, messages *[]*shellWord) string {
	collect := func(word *shellWord) {
		if messages != nil {
			*messages = append(*messages, word)
		}
	}
	for value, message := false, false; j < len(words) && words[j] != nil; j++ {
		text, dynamic := words[j].text, words[j].dynamic
		if words[j].multi {
			return unreadableReason
		}
		if value {
			if message {
				collect(words[j])
			}
			value = false
			continue
		}
		if !dynamic && (equalASCII(text, "--") || equalASCII(text, "--end-of-options")) {
			return ""
		}
		switch {
		case hasASCIIPrefix(text, "--"):
			name, key := text[2:], text[2:]
			if k := slices.Index(name, '='); k >= 0 {
				key = name[:k]
			}
			message = len(key) > 0 && prefixOf(key, "message")
			if slices.Contains(name, '=') {
				if message {
					collect(words[j])
				}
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
			message = k < len(text) && text[k] == 'm'
			if message && k < len(text)-1 {
				collect(words[j])
			}
			value = !dynamic && k == len(text)-1 && asciiIn(valueShort, text[k])
		case dynamic && len(text) == 0:
			return unreadableReason
		}
	}
	return ""
}

// shellWords splits a command as bash does; nil ends a command. Commands inside substitutions follow the outer ones,
// which are top.words. failed reports that splitting stopped where bash would fail to parse.
func shellWords(command []uint16, nesting *int, bash bool) ([]*shellWord, *wordScan, bool) {
	var inner []*shellWord
	top := &wordScan{s: command, inner: &inner, nesting: nesting, bash: bash}
	failed := top.scan(0, false, wordMode) < 0
	return append(append(append(top.words, nil), inner...), nil), top, failed
}

type heredoc struct {
	delimiter []uint16
	stripTabs bool
	expands   bool
	unknown   bool
	owner     *shellWord
}

// scanMode says what scan reads: words, the body of an unquoted heredoc, the inside of arithmetic ((…)) or $[…], or the body of ${ …; }.
type scanMode byte

const (
	wordMode    scanMode = 0
	bodyMode    scanMode = 'b'
	parenMath   scanMode = ')'
	bracketMath scanMode = ']'
	// funsubMode reads the body of ${ …; }, which closes at a } in command position.
	funsubMode scanMode = '}'
)

type wordScan struct {
	s        []uint16
	inner    *[]*shellWord
	words    []*shellWord
	word     *shellWord
	target   string
	heredocs []heredoc
	cases    int
	conds    int
	anyCases int
	nesting  *int
	bash     bool
	// at is where the construct being read starts, and fd the number before the last redirection.
	at int
	fd []uint16
	// piped reports output sent through a pipe or a redirection other than 2>/dev/null and 2>&1.
	piped bool
}

func (w *wordScan) piece() {
	if w.word == nil {
		w.word = &shellWord{start: w.at}
	}
}

func (w *wordScan) literal(units ...uint16) {
	w.piece()
	w.word.template = append(w.word.template, units...)
	if !w.word.dynamic {
		w.word.text = append(w.word.text, units...)
	}
	for _, u := range units {
		w.word.code = w.word.code || u == '`' || u == '(' && w.word.dollar
		w.word.dollar = u == '$'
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

// owner returns the first word of the current command, which reads the units of a heredoc or <<< on stdin.
func (w *wordScan) owner() *shellWord {
	k := len(w.words)
	for k > 0 && w.words[k-1] != nil {
		k--
	}
	if k < len(w.words) {
		return w.words[k]
	}
	return nil
}

func (w *wordScan) finish() {
	switch {
	case w.word != nil && w.target != "":
		switch owner := w.owner(); {
		case w.target == "<<" || w.target == "<<-":
			// bash compares a delimiter with an expansion as written, but those units were not kept.
			w.heredocs = append(w.heredocs, heredoc{w.word.text, w.target == "<<-", !w.word.quoted, w.word.dynamic, owner})
		case w.target == "<<<" && owner != nil:
			if w.word.multi || w.word.opaque {
				owner.stdin = [][]uint16{nil}
			} else {
				owner.stdin = [][]uint16{slices.Clone(w.word.template)}
			}
		case strings.Contains(w.target, ">"):
			w.piped = w.piped || !(equalASCII(w.fd, "2") && !w.word.dynamic &&
				(w.target == ">" && equalASCII(w.word.text, "/dev/null") || w.target == ">&" && equalASCII(w.word.text, "1")))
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
		// A } after && or || inside [[ … ]] is an operand. Count [[ in any position so ${ …; } does not close early.
		// case also starts after then, ! or time, so count it in any position and end it at an esac in command position.
		if !w.word.dynamic && !w.word.quoted {
			if equalASCII(w.word.text, "[[") {
				w.conds++
			} else if equalASCII(w.word.text, "]]") && w.conds > 0 {
				w.conds--
			}
			if equalASCII(w.word.text, "case") {
				w.anyCases++
			} else if equalASCII(w.word.text, "esac") && w.anyCases > 0 && (len(w.words) == 0 || w.words[len(w.words)-1] == nil) {
				w.anyCases--
			}
		}
		w.word.end = w.at
		w.words = append(w.words, w.word)
	}
	w.word = nil
}

// scan returns the index after a nested scan's closing ')', or -1 where bash would fail to parse. In parenMath it
// returns -2 when ((…)) does not close with '))', so bash reads the two parentheses again as subshells.
func (w *wordScan) scan(i int, nested bool, mode scanMode) int {
	if *w.nesting >= maxNesting {
		return -1
	}
	*w.nesting++
	defer func() { *w.nesting-- }()
	s := w.s
	if mode == bodyMode {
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
	if mode == parenMath || mode == bracketMath {
		open := uint16('(')
		if mode == bracketMath {
			open = '['
		}
		for depth := 0; i >= 0 && i < len(s); {
			switch c := s[i]; {
			case c == '\\':
				i += 2
			case c == '$':
				i = w.dollar(i, true)
			case c == '`':
				i = w.backtick(i)
			case c == '"':
				i = w.dquote(i + 1)
			case c == '\'':
				// A single quote in arithmetic is no quote: bash runs the $(…) inside it too. Its end is still the quote's pair.
				end, j := indexFrom(s, '\'', i+1), i+1
				for end >= 0 && j >= 0 && j < end {
					switch s[j] {
					case '\\':
						j += 2
					case '$':
						j = w.dollar(j, true)
					case '`':
						j = w.backtick(j)
					default:
						j++
					}
				}
				switch {
				case end < 0 || j < 0:
					i = -1
				case j > end+1:
					i = j
				default:
					i = end + 1
				}
			case c == open:
				depth++
				i++
			case c != uint16(mode):
				i++
			case depth > 0:
				depth--
				i++
			case mode == bracketMath:
				return i + 1
			case i+1 < len(s) && s[i+1] == ')':
				return i + 2
			default:
				return -2
			}
		}
		return -1
	}
	depth, braces := 0, 0
	for i < len(s) {
		w.at = i
		c := s[i]
		arithmetic := -2
		if c == '(' && w.word == nil && i+1 < len(s) && s[i+1] == '(' {
			arithmetic = w.math(i+2, parenMath)
		}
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
			start := i
			i = w.substitution(s, i+2, true, wordMode)
			w.expansion()
			w.source(start, i)
		case arithmetic != -2:
			i = arithmetic
		case c == '(' && w.word != nil && i+1 < len(s) && s[i+1] == ')':
			// name() defines a function; it is no expansion.
			w.literal('(', ')')
			i += 2
		case c == '(' && w.word != nil:
			// zsh glob qualifier f(N), array a=(…). The words inside are not commands; only their substitutions are kept.
			start := i
			i = (&wordScan{s: s, inner: w.inner, nesting: w.nesting, bash: w.bash}).scan(i+1, true, wordMode)
			w.expansion()
			w.source(start, i)
		case mode == funsubMode && c == '}' && w.word == nil && w.target == "" && (len(w.words) == 0 || w.words[len(w.words)-1] == nil) &&
			w.anyCases == 0 && depth == 0 && w.conds == 0:
			// A } in command position closes ${ …; } unless it closes an inner { …; } group, after which a command may start.
			// A } after a redirection, or inside parentheses, [[ … ]] or case, does not close it.
			if braces == 0 {
				return i + 1
			}
			braces--
			w.literal(c)
			i++
			w.finish()
			w.words = append(w.words, nil)
		case mode == funsubMode && c == '{' && (w.word == nil || slices.Equal(w.word.template[max(len(w.word.template)-2, 0):], []uint16{'(', ')'})) &&
			i+1 < len(s) && slices.Contains([]uint16{' ', '\t', '\n', '(', ')', '<', '>', ';', '&', '|'}, s[i+1]):
			// Closing early would miss the commands after it, so count every lone { before a blank or metacharacter, in any
			// position ({(, f() {, then {).
			// Counting too many only leaves the body unclosed, which reads as unreadable.
			braces++
			w.literal(c)
			i++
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
			// bash has no redirection ending in !, so its file name starts at the !. >>&! is a syntax error in bash and reads as zsh.
			if w.bash && strings.HasSuffix(op, "!") && op != ">>&!" {
				op = op[:len(op)-1]
			}
			// A number joined to a redirection (2>, 0<<<) is a file descriptor, not a word.
			var number []uint16
			if w.word != nil && strings.ContainsAny(op, "<>") && !w.word.dynamic && !w.word.quoted && len(w.word.text) > 0 &&
				!slices.ContainsFunc(w.word.text, func(u uint16) bool { return u < '0' || u > '9' }) {
				number = w.word.text
				w.word = nil
			}
			w.finish()
			i += len(op)
			switch {
			case strings.ContainsAny(op, "<>"):
				w.target, w.fd = op, number
			case nested && op == ")" && depth == 0 && w.cases == 0:
				return i
			default:
				w.piped = w.piped || op == "|" || op == "|&"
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
	w.at = len(s)
	w.finish()
	if nested || mode == funsubMode {
		return -1
	}
	return i
}

func (w *wordScan) substitution(s []uint16, j int, nested bool, mode scanMode) int {
	sub := &wordScan{s: s, inner: w.inner, nesting: w.nesting, bash: w.bash}
	end := sub.scan(j, nested, mode)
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
	if end >= len(w.s) || w.substitution(w.s[j+1:end], 0, false, wordMode) < 0 {
		return -1
	}
	w.expansion()
	w.source(j, end+1)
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
				w.word.opaque = true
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
			switch {
			case j+2 < len(s) && s[j+2] == '\'':
				j += 2
			case j+2 < len(s) && s[j+2] == '\\': // the quote in \c\' does not end the string
				j += 4
			default:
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

// dollar keeps an expansion as written in the template, in place of its value.
func (w *wordScan) dollar(j int, quoted bool) int {
	if *w.nesting >= maxNesting {
		return -1
	}
	*w.nesting++
	defer func() { *w.nesting-- }()
	w.piece()
	current, mark := w.word, len(w.word.template)
	end := w.dollarParse(j, quoted)
	if end >= 0 && j+1 < len(w.s) {
		c := w.s[j+1]
		if c >= 'A' && c <= 'Z' || c >= 'a' && c <= 'z' || c >= '0' && c <= '9' || asciiIn("_@*#?$!~=^+([{-", c) {
			current.template = append(current.template[:mark:mark], w.s[j:end]...)
		}
	}
	return end
}

// source appends the units of an expansion that ends at end, unless parsing failed.
func (w *wordScan) source(start, end int) {
	if end >= 0 {
		w.word.template = append(w.word.template, w.s[start:end]...)
	}
}

func (w *wordScan) dollarParse(j int, quoted bool) int {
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
		if j+2 < len(s) && s[j+2] == '(' {
			if end := w.math(j+3, parenMath); end != -2 {
				w.expansion()
				return end
			}
		}
		end := w.substitution(s, j+2, true, wordMode)
		w.expansion()
		return end
	case c == '[':
		end := w.math(j+2, bracketMath)
		w.expansion()
		return end
	case c == '{' && j+2 < len(s) && (s[j+2] == ' ' || s[j+2] == '\t' || s[j+2] == '\n' || s[j+2] == '|'):
		// Bash 5.3 runs ${ command; } and ${|command;} in the current shell. Read the body like $(…).
		end := w.substitution(s, j+3, false, funsubMode)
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

// skipHeredocs treats an unterminated heredoc as a parse failure. In the body of an unquoted delimiter substitutions run
// and a trailing \ joins the next line. With <<- bash strips the tabs of the joined line and zsh only those of the first
// line, so a line the two shells end on differently is unreadable.
func (w *wordScan) skipHeredocs(j int) int {
	s := w.s
	docs := w.heredocs
	w.heredocs = nil
	for _, doc := range docs {
		if doc.unknown {
			return -1
		}
		strip := func(line []uint16) []uint16 {
			for doc.stripTabs && len(line) > 0 && line[0] == '\t' {
				line = line[1:]
			}
			return line
		}
		start := j
		for {
			if j >= len(s) {
				return -1
			}
			bodyEnd := j
			var parts [][]uint16
			for more := true; more; {
				end := indexFrom(s, '\n', j)
				found := end >= 0
				if !found {
					end = len(s)
				}
				part := s[j:end]
				j = min(end+1, len(s))
				more = doc.expands && found && trailingBackslashes(part)%2 == 1
				if more {
					part = part[:len(part)-1]
				}
				parts = append(parts, part)
			}
			bash := slices.Equal(strip(slices.Concat(parts...)), doc.delimiter)
			zsh := slices.Equal(slices.Concat(append([][]uint16{strip(parts[0])}, parts[1:]...)...), doc.delimiter)
			if bash != zsh {
				return -1
			}
			if !bash {
				continue
			}
			if doc.expands && w.substitution(s[start:bodyEnd], 0, false, bodyMode) < 0 {
				return -1
			}
			if doc.owner != nil {
				doc.owner.stdin = [][]uint16{slices.Clone(s[start:bodyEnd])}
			}
			break
		}
	}
	return j
}

func (w *wordScan) math(j int, mode scanMode) int {
	sub := &wordScan{s: w.s, inner: w.inner, nesting: w.nesting, bash: w.bash}
	return sub.scan(j, false, mode)
}

func trailingBackslashes(units []uint16) int {
	n := 0
	for n < len(units) && units[len(units)-1-n] == '\\' {
		n++
	}
	return n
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

func equalFoldUnits(a, b []uint16) bool {
	return slices.EqualFunc(a, b, func(x, y uint16) bool { return foldASCII(x) == foldASCII(y) })
}

func foldASCII(unit uint16) uint16 {
	if unit >= 'A' && unit <= 'Z' {
		return unit + 'a' - 'A'
	}
	return unit
}

// unitsKey encodes units as a map key without losing lone surrogates.
func unitsKey(units []uint16) string {
	b := make([]byte, 0, 2*len(units))
	for _, unit := range units {
		b = append(b, byte(unit>>8), byte(unit))
	}
	return string(b)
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
