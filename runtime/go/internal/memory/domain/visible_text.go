package domain

import (
	"slices"
	"strings"

	"ariadne/runtime/internal/memory/domain/jsvalue"
)

// identifierFields name a scope that access was checked for, so their text is never changed.
var identifierFields = []string{"organizationId", "projectKey", "userScopeId", "scopeId"}

func IsIdentifierField(name string) bool { return slices.Contains(identifierFields, name) }

// isInvisible reports the Unicode tag characters, Bidi_Control, ZERO WIDTH SPACE and WORD JOINER. A reader does not
// see them, but a model reads the words that they hide.
func isInvisible(r rune) bool {
	switch {
	case r >= 0xe0000 && r <= 0xe007f, r == 0x061c, r == 0x200b, r == 0x200e, r == 0x200f,
		r >= 0x202a && r <= 0x202e, r == 0x2060, r >= 0x2066 && r <= 0x2069:
		return true
	}
	return false
}

// replaceInvisible puts by in place of every invisible character, or nothing when by is negative.
func replaceInvisible(text string, by rune) string {
	return strings.Map(func(r rune) rune {
		if isInvisible(r) {
			return by
		}
		return r
	}, text)
}

// WithoutInvisible removes the invisible characters from every string in value, except the identifier fields. It
// edits arrays and objects in place, and reports whether it changed anything.
func WithoutInvisible(value jsvalue.Value) (jsvalue.Value, bool) {
	changed := false
	switch v := value.(type) {
	case string:
		visible := replaceInvisible(v, -1)
		// Without the character, a word before a secret would join it and hide it from the secret check.
		if visible != v && len(SecretCategories(visible)) == 0 && len(SecretCategories(v)) > 0 {
			visible = replaceInvisible(v, ' ')
		}
		return visible, visible != v
	case []jsvalue.Value:
		for index, item := range v {
			visible, cut := WithoutInvisible(item)
			v[index], changed = visible, changed || cut
		}
	case *jsvalue.Object:
		for _, key := range v.Keys() {
			if IsIdentifierField(key) {
				continue
			}
			item, _ := v.Get(key)
			if visible, cut := WithoutInvisible(item); cut {
				v.Set(key, visible)
				changed = true
			}
		}
	}
	return value, changed
}
