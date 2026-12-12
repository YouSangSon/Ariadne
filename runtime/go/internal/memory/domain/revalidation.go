package domain

import (
	"errors"
	"math"
	"regexp"
	"slices"
	"strings"

	"ariadne/runtime/internal/memory/domain/jsvalue"
)

const maxRevalidationBytes = 32768

var revalidationDigest = regexp.MustCompile(`^[a-f0-9]{64}$`)

// ValidateRevalidation ports Node validateMemoryRevalidation: bounded secret-free text, lowercase digests, at most
// 64 entries per list and at most 32768 bytes once serialized in canonical field order.
func ValidateRevalidation(value jsvalue.Value) error {
	record, err := revalidationObject(value, "schemaVersion", "recheck", "sourceObservations", "dependencies", "derivatives")
	if err != nil {
		return err
	}
	if version, _ := record.Get("schemaVersion"); version != 1.0 {
		return errors.New("unsupported revalidation schemaVersion")
	}
	recheckValue, _ := record.Get("recheck")
	recheck, err := revalidationObject(recheckValue, "method", "trigger", "boundContentDigest")
	if err != nil {
		return err
	}
	result := jsvalue.NewObject()
	result.Set("schemaVersion", 1.0)
	canonical := jsvalue.NewObject()
	for _, field := range []struct {
		name string
		max  int
	}{{"method", 4096}, {"trigger", 1024}} {
		if err := revalidationField(recheck, canonical, field.name, field.max); err != nil {
			return err
		}
	}
	if err := revalidationField(recheck, canonical, "boundContentDigest", 0); err != nil {
		return err
	}
	result.Set("recheck", canonical)
	for _, list := range []struct {
		name   string
		fields []string
	}{
		{"sourceObservations", []string{"ref", "digest"}},
		{"dependencies", []string{"memoryId", "contentDigest"}},
		{"derivatives", []string{"kind", "owner", "ref", "digest"}},
	} {
		rows, err := revalidationEntries(record, list.name)
		if err != nil {
			return err
		}
		canonicalRows := []jsvalue.Value{}
		for _, row := range rows {
			entry, err := revalidationObject(row, list.fields...)
			if err != nil {
				return err
			}
			canonicalRow := jsvalue.NewObject()
			for _, field := range list.fields {
				if err := revalidationField(entry, canonicalRow, field, 1024); err != nil {
					return err
				}
			}
			canonicalRows = append(canonicalRows, canonicalRow)
		}
		result.Set(list.name, canonicalRows)
	}
	if len(jsvalue.Stringify(result)) > maxRevalidationBytes {
		return errors.New("revalidation exceeds 32768 bytes")
	}
	return nil
}

func revalidationObject(value jsvalue.Value, keys ...string) (*jsvalue.Object, error) {
	record, ok := value.(*jsvalue.Object)
	if !ok {
		return nil, errors.New("revalidation must contain objects")
	}
	for _, key := range record.Keys() {
		if !slices.Contains(keys, key) {
			return nil, errors.New("unknown revalidation field")
		}
	}
	return record, nil
}

func revalidationEntries(record *jsvalue.Object, name string) ([]jsvalue.Value, error) {
	value, present := record.Get(name)
	if !present {
		return nil, nil
	}
	rows, ok := value.([]jsvalue.Value)
	if !ok || len(rows) > 64 {
		return nil, errors.New("revalidation arrays must contain at most 64 entries")
	}
	return rows, nil
}

// revalidationField checks one member by its role and copies it into the canonical row.
func revalidationField(from, to *jsvalue.Object, name string, max int) error {
	value, _ := from.Get(name)
	switch name {
	case "boundContentDigest", "digest", "contentDigest":
		if text, ok := value.(string); !ok || !revalidationDigest.MatchString(text) {
			return errors.New("invalid revalidation digest")
		}
	case "memoryId":
		number, ok := value.(float64)
		if !ok || number <= 0 || number != math.Trunc(number) || number > 1<<53-1 {
			return errors.New("invalid dependency memoryId")
		}
	case "kind":
		if value != "summary" && value != "wiki" && value != "context" {
			return errors.New("invalid derivative kind")
		}
	default:
		text, ok := value.(string)
		if !ok || strings.TrimFunc(text, IsJSSpace) == "" || jsvalue.UTF16Length(text) > max {
			return errors.New("invalid bounded revalidation text")
		}
		if categories := SecretCategories(text); len(categories) > 0 {
			return errors.New("secret detected: " + strings.Join(categories, ", "))
		}
	}
	to.Set(name, value)
	return nil
}
