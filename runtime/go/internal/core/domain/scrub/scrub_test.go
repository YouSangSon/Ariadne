package scrub_test

import (
	"ariadne/runtime/internal/core/domain/scrub"
	"encoding/json"
	"math"
	"os"
	"reflect"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"
	"unicode/utf16"
)

func TestNodeScrubCorpus(t *testing.T) {
	data, err := os.ReadFile("../../../../../../contracts/ontology/unicode-17/scrub-cases.json")
	if err != nil {
		t.Fatal(err)
	}
	var fixture struct {
		Cases []struct {
			Input, Text []uint16
			Detections  []string
		}
	}
	if err = json.Unmarshal(data, &fixture); err != nil {
		t.Fatal(err)
	}
	if len(fixture.Cases) != 27 {
		t.Fatal("expected 27 characterized cases")
	}
	for i, v := range fixture.Cases {
		got := scrub.Scrub(v.Input)
		if !reflect.DeepEqual(got.Text, v.Text) || !reflect.DeepEqual(got.Detections, v.Detections) {
			t.Errorf("case %d text units %x want %x, categories %v want %v", i, got.Text, v.Text, got.Detections, v.Detections)
		}
	}
}
func TestConcurrentScrubPreservesUnits(t *testing.T) {
	input := []uint16{0xd800, 0xd83d, 0xde00, 'x', 0xdfff}
	var group sync.WaitGroup
	for range 8 {
		group.Go(func() {
			for range 10 {
				got := scrub.Scrub(input)
				if !reflect.DeepEqual(got.Text, input) || len(got.Detections) != 0 {
					t.Error(got)
				}
			}
		})
	}
	group.Wait()
}

type secretShapes struct {
	Around  [][2]string
	Secrets []struct {
		Name  string
		Parts []any
	}
	Repeat        []any
	Clean, Marker []string
}

// Every secret filter in the repository runs this contract.
func readShapes(t *testing.T) secretShapes {
	t.Helper()
	data, err := os.ReadFile("../../../../../../contracts/core/secret-shapes-v1/cases.json")
	if err != nil {
		t.Fatal(err)
	}
	var shapes secretShapes
	if err = json.Unmarshal(data, &shapes); err != nil || len(shapes.Around) == 0 || len(shapes.Secrets) == 0 ||
		len(shapes.Repeat) == 0 || len(shapes.Clean) == 0 || len(shapes.Marker) == 0 {
		t.Fatal(err, shapes)
	}
	return shapes
}

func redact(text string) string {
	return string(utf16.Decode(scrub.Scrub(utf16.Encode([]rune(text))).Text))
}

func TestSharedSecretShapes(t *testing.T) {
	shapes := readShapes(t)
	for _, secret := range shapes.Secrets {
		var text strings.Builder
		var values []string
		for _, part := range secret.Parts {
			value, plain := part.(string)
			if !plain {
				pair := part.([]any)
				length := int(pair[1].(float64))
				value = strings.Repeat(pair[0].(string), length)[:length]
				values = append(values, value)
			}
			text.WriteString(value)
		}
		for _, place := range shapes.Around {
			got := redact(place[0] + text.String() + place[1])
			if !strings.HasPrefix(got, place[0]) || !strings.HasSuffix(got, place[1]) || !strings.Contains(got, "[REDACTED_") {
				t.Errorf("%s in %q: %.400s", secret.Name, place, got)
			}
			for _, value := range values {
				for at := 0; at+8 <= len(value); at++ {
					if strings.Contains(got, value[at:at+8]) {
						t.Errorf("%s in %q kept part of the secret: %.400s", secret.Name, place, got)
						break
					}
				}
			}
		}
	}
	for _, text := range append(shapes.Clean, shapes.Marker...) {
		if got := redact(text); got != text {
			t.Errorf("changed ordinary text %q to %q", text, got)
		}
	}
}

func TestRepeatedMarkersTakeLinearTime(t *testing.T) {
	for _, unit := range readShapes(t).Repeat {
		head, tail := "", ""
		if pair, isPair := unit.([]any); isPair {
			head, tail = pair[0].(string), pair[1].(string)
		} else {
			tail = unit.(string)
		}
		repeated := func(size int) []uint16 {
			return utf16.Encode([]rune(head + strings.Repeat(tail, size/len(tail)+1)))
		}
		if times := growth(repeated(16_384), repeated(65_536), func(text []uint16) { scrub.Scrub(text) }); times > 8 {
			t.Errorf("%q: %.1f times slower for four times the text", unit, times)
		}
	}
}

// growth compares the processor time of the fastest runs, which leaves out the ones that other work or a slow core held up.
func growth[Text any](short, long Text, run func(Text)) float64 {
	fastest := [2]time.Duration{math.MaxInt64, math.MaxInt64}
	for round := 1; round <= 10 && (round <= 3 || fastest[1] > 8*fastest[0]); round++ {
		for i, text := range [2]Text{short, long} {
			started := cpuTime()
			run(text)
			fastest[i] = min(fastest[i], cpuTime()-started)
		}
	}
	return float64(fastest[1]) / float64(fastest[0])
}

func cpuTime() time.Duration {
	var usage syscall.Rusage
	if err := syscall.Getrusage(syscall.RUSAGE_SELF, &usage); err != nil {
		panic(err)
	}
	return time.Duration(usage.Utime.Nano() + usage.Stime.Nano())
}
