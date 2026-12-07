// Package jsvalue models JSON the way the Node Memory server sees it: Buffer UTF-8 decoding, then JSON.parse
// into JavaScript values, and JSON.stringify back. Tool schemas and results compare against those values.
package jsvalue

import (
	"cmp"
	"errors"
	"math"
	"slices"
	"strconv"
	"strings"
	"unicode/utf16"
	"unicode/utf8"
)

// Value is nil (null), bool, float64, string, []Value or *Object.
type Value any

// Object keeps JavaScript property order: array-index keys ascending, then other keys by first insertion.
type Object struct {
	keys   []string
	values map[string]Value
}

func NewObject() *Object { return &Object{values: map[string]Value{}} }

func (o *Object) Keys() []string { return o.keys }

func (o *Object) Get(key string) (Value, bool) {
	value, ok := o.values[key]
	return value, ok
}

func (o *Object) Set(key string, value Value) {
	if _, ok := o.values[key]; !ok {
		position := len(o.keys)
		if index, isIndex := arrayIndex(key); isIndex {
			position, _ = slices.BinarySearchFunc(o.keys, index, func(existing string, target uint32) int {
				current, existingIndex := arrayIndex(existing)
				switch {
				case !existingIndex || current > target:
					return 1
				case current < target:
					return -1
				}
				return 0
			})
		}
		o.keys = slices.Insert(o.keys, position, key)
	}
	o.values[key] = value
}

// add records a parsed member in source order; orderKeys sorts the index keys once the object closes, so a
// parse costs O(n log n) whatever order the keys arrive in.
func (o *Object) add(key string, value Value) {
	if _, ok := o.values[key]; !ok {
		o.keys = append(o.keys, key)
	}
	o.values[key] = value
}

func (o *Object) orderKeys() {
	slices.SortStableFunc(o.keys, func(a, b string) int {
		first, firstIndex := arrayIndex(a)
		second, secondIndex := arrayIndex(b)
		switch {
		case firstIndex && secondIndex:
			return cmp.Compare(first, second)
		case firstIndex:
			return -1
		case secondIndex:
			return 1
		}
		return 0
	})
}

// arrayIndex reports whether key is a canonical array index, which JavaScript orders before other keys.
func arrayIndex(key string) (uint32, bool) {
	if key == "" || len(key) > 10 || key[0] == '0' && len(key) > 1 {
		return 0, false
	}
	value, err := strconv.ParseUint(key, 10, 32)
	return uint32(value), err == nil && value < math.MaxUint32
}

// UTF16Length is JavaScript's String length.
func UTF16Length(text string) int {
	length := 0
	for _, r := range text {
		length += utf16.RuneLen(r)
	}
	return length
}

var ErrSyntax = errors.New("invalid JSON")

type parser struct {
	data []byte
	pos  int
}

type container struct {
	array  []Value
	object *Object
	key    string
}

// Parse decodes UTF-8 like Node's Buffer and then applies JSON.parse.
func Parse(data []byte) (Value, error) {
	p := parser{data: data}
	var stack []*container
	for {
		var value Value
		p.skipSpace()
		switch p.peek() {
		case '{':
			p.pos++
			p.skipSpace()
			if p.peek() == '}' {
				p.pos++
				value = NewObject()
				break
			}
			key, err := p.key()
			if err != nil {
				return nil, err
			}
			stack = append(stack, &container{object: NewObject(), key: key})
			continue
		case '[':
			p.pos++
			p.skipSpace()
			if p.peek() == ']' {
				p.pos++
				value = []Value{}
				break
			}
			stack = append(stack, &container{array: []Value{}})
			continue
		default:
			scalar, err := p.scalar()
			if err != nil {
				return nil, err
			}
			value = scalar
		}
		for {
			if len(stack) == 0 {
				p.skipSpace()
				if p.pos != len(p.data) {
					return nil, ErrSyntax
				}
				return value, nil
			}
			top := stack[len(stack)-1]
			if top.object == nil {
				top.array = append(top.array, value)
			} else {
				top.object.add(top.key, value)
			}
			p.skipSpace()
			next := p.peek()
			p.pos++
			if next == ',' {
				if top.object != nil {
					p.skipSpace()
					key, err := p.key()
					if err != nil {
						return nil, err
					}
					top.key = key
				}
				break
			}
			if top.object == nil && next == ']' {
				value, stack = top.array, stack[:len(stack)-1]
				continue
			}
			if top.object != nil && next == '}' {
				top.object.orderKeys()
				value, stack = top.object, stack[:len(stack)-1]
				continue
			}
			return nil, ErrSyntax
		}
	}
}

// peek returns 0 at the end of input; 0 is never a valid token start.
func (p *parser) peek() byte {
	if p.pos < len(p.data) {
		return p.data[p.pos]
	}
	return 0
}

func (p *parser) skipSpace() {
	for p.pos < len(p.data) && strings.IndexByte(" \t\n\r", p.data[p.pos]) >= 0 {
		p.pos++
	}
}

func (p *parser) key() (string, error) {
	if p.peek() != '"' {
		return "", ErrSyntax
	}
	key, err := p.text()
	if err != nil {
		return "", err
	}
	p.skipSpace()
	if p.peek() != ':' {
		return "", ErrSyntax
	}
	p.pos++
	return key, nil
}

func (p *parser) scalar() (Value, error) {
	for _, literal := range []struct {
		word  string
		value Value
	}{{"true", true}, {"false", false}, {"null", nil}} {
		if strings.HasPrefix(string(p.data[p.pos:min(len(p.data), p.pos+len(literal.word))]), literal.word) {
			p.pos += len(literal.word)
			return literal.value, nil
		}
	}
	if p.peek() == '"' {
		return p.text()
	}
	return p.number()
}

func (p *parser) number() (float64, error) {
	start := p.pos
	digits := func() int {
		begin := p.pos
		for p.pos < len(p.data) && p.data[p.pos] >= '0' && p.data[p.pos] <= '9' {
			p.pos++
		}
		return p.pos - begin
	}
	if p.peek() == '-' {
		p.pos++
	}
	if p.peek() == '0' {
		p.pos++
	} else if digits() == 0 {
		return 0, ErrSyntax
	}
	if p.peek() == '.' {
		p.pos++
		if digits() == 0 {
			return 0, ErrSyntax
		}
	}
	if p.peek() == 'e' || p.peek() == 'E' {
		p.pos++
		if p.peek() == '+' || p.peek() == '-' {
			p.pos++
		}
		if digits() == 0 {
			return 0, ErrSyntax
		}
	}
	// ParseFloat rounds like JavaScript; out-of-range literals become ±Infinity or zero as in JSON.parse.
	value, err := strconv.ParseFloat(string(p.data[start:p.pos]), 64)
	if err != nil && !errors.Is(err, strconv.ErrRange) {
		return 0, ErrSyntax
	}
	return value, nil
}

func (p *parser) text() (string, error) {
	p.pos++
	var out strings.Builder
	var pending []uint16
	flush := func() {
		out.WriteString(string(utf16.Decode(pending)))
		pending = pending[:0]
	}
	for {
		if p.pos >= len(p.data) {
			return "", ErrSyntax
		}
		c := p.data[p.pos]
		switch {
		case c == '"':
			p.pos++
			flush()
			return out.String(), nil
		case c < 0x20:
			return "", ErrSyntax
		case c == '\\':
			if p.pos+1 >= len(p.data) {
				return "", ErrSyntax
			}
			escape := p.data[p.pos+1]
			p.pos += 2
			if escape == 'u' {
				if p.pos+4 > len(p.data) {
					return "", ErrSyntax
				}
				unit, err := strconv.ParseUint(string(p.data[p.pos:p.pos+4]), 16, 16)
				if err != nil {
					return "", ErrSyntax
				}
				p.pos += 4
				// utf16.Decode pairs surrogates and turns a lone surrogate into U+FFFD, which has the same length.
				pending = append(pending, uint16(unit))
				continue
			}
			decoded, ok := map[byte]byte{'"': '"', '\\': '\\', '/': '/', 'b': '\b', 'f': '\f', 'n': '\n', 'r': '\r', 't': '\t'}[escape]
			if !ok {
				return "", ErrSyntax
			}
			flush()
			out.WriteByte(decoded)
		default:
			flush()
			r, size := utf8.DecodeRune(p.data[p.pos:])
			if r == utf8.RuneError && size <= 1 {
				size = invalidSequenceLength(p.data[p.pos:])
			}
			out.WriteRune(r)
			p.pos += size
		}
	}
}

// invalidSequenceLength is the WHATWG UTF-8 decoder's maximal subpart: one U+FFFD covers it.
func invalidSequenceLength(data []byte) int {
	lead := data[0]
	need, low, high := 0, byte(0x80), byte(0xBF)
	switch {
	case lead >= 0xC2 && lead <= 0xDF:
		need = 1
	case lead == 0xE0:
		need, low = 2, 0xA0
	case lead == 0xED:
		need, high = 2, 0x9F
	case lead >= 0xE1 && lead <= 0xEF:
		need = 2
	case lead == 0xF0:
		need, low = 3, 0x90
	case lead == 0xF4:
		need, high = 3, 0x8F
	case lead >= 0xF1 && lead <= 0xF3:
		need = 3
	default:
		return 1
	}
	length := 1
	for length <= need && length < len(data) && data[length] >= low && data[length] <= high {
		low, high = 0x80, 0xBF
		length++
	}
	return length
}

// Stringify is JSON.stringify(value).
func Stringify(value Value) []byte { return write(nil, value, "") }

// Indent is JSON.stringify(value, null, 2).
func Indent(value Value) []byte { return write(nil, value, "\n") }

// write renders value; newline is "" for compact output or "\n" plus the current indentation.
func write(out []byte, value Value, newline string) []byte {
	inner := newline
	if newline != "" {
		inner += "  "
	}
	separator := ":"
	if newline != "" {
		separator = ": "
	}
	switch v := value.(type) {
	case nil:
		return append(out, "null"...)
	case bool:
		return strconv.AppendBool(out, v)
	case float64:
		return append(out, NumberString(v)...)
	case string:
		return Quote(out, v)
	case []Value:
		if len(v) == 0 {
			return append(out, "[]"...)
		}
		out = append(out, '[')
		for index, item := range v {
			if index > 0 {
				out = append(out, ',')
			}
			out = write(append(out, inner...), item, inner)
		}
		return append(append(out, newline...), ']')
	case *Object:
		if len(v.keys) == 0 {
			return append(out, "{}"...)
		}
		out = append(out, '{')
		for index, key := range v.keys {
			if index > 0 {
				out = append(out, ',')
			}
			out = append(Quote(append(out, inner...), key), separator...)
			out = write(out, v.values[key], inner)
		}
		return append(append(out, newline...), '}')
	}
	panic("jsvalue: unsupported value type")
}

// Quote appends a JSON.stringify string literal: only quotes, backslashes and C0 controls are escaped.
func Quote(out []byte, text string) []byte {
	out = append(out, '"')
	for _, r := range text {
		switch r {
		case '"':
			out = append(out, `\"`...)
		case '\\':
			out = append(out, `\\`...)
		case '\b':
			out = append(out, `\b`...)
		case '\f':
			out = append(out, `\f`...)
		case '\n':
			out = append(out, `\n`...)
		case '\r':
			out = append(out, `\r`...)
		case '\t':
			out = append(out, `\t`...)
		default:
			if r < 0x20 {
				out = append(out, `\u00`...)
				out = append(out, "0123456789abcdef"[r>>4], "0123456789abcdef"[r&0xF])
				continue
			}
			out = utf8.AppendRune(out, r)
		}
	}
	return append(out, '"')
}

// NumberString is JavaScript's Number.prototype.toString() for finite values; JSON renders others as null.
func NumberString(value float64) string {
	switch {
	case math.IsNaN(value) || math.IsInf(value, 0):
		return "null"
	case value == 0:
		return "0"
	case value < 0:
		return "-" + NumberString(-value)
	}
	scientific := strconv.FormatFloat(value, 'e', -1, 64)
	mantissa, exponent, _ := strings.Cut(scientific, "e")
	digits := strings.Replace(mantissa, ".", "", 1)
	power, _ := strconv.Atoi(exponent)
	k, n := len(digits), power+1
	switch {
	case k <= n && n <= 21:
		return digits + strings.Repeat("0", n-k)
	case 0 < n && n <= 21:
		return digits[:n] + "." + digits[n:]
	case -6 < n && n <= 0:
		return "0." + strings.Repeat("0", -n) + digits
	}
	sign := "+"
	if n-1 < 0 {
		sign = "-"
	}
	fraction := ""
	if k > 1 {
		fraction = "." + digits[1:]
	}
	return digits[:1] + fraction + "e" + sign + strconv.Itoa(abs(n-1))
}

func abs(value int) int {
	if value < 0 {
		return -value
	}
	return value
}
