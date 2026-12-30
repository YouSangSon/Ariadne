package toolschema

import (
	"encoding/json"
	"os"
	"strings"
	"testing"

	"ariadne/runtime/internal/memory/domain/jsvalue"
)

func loadMCPContract(t *testing.T, name string, target any) {
	t.Helper()
	data, err := os.ReadFile("../../../../../../contracts/memory/mcp-node-v1/" + name)
	if err != nil {
		t.Fatal(err)
	}
	if err := json.Unmarshal(data, target); err != nil {
		t.Fatal(err)
	}
}

// Node's MCP SDK validates tools/call arguments with z.object(inputSchema); the golden records the tool error
// text or the input the tool handler received.
func TestToolInputsMatchNodeGolden(t *testing.T) {
	var cases struct {
		SchemaCalls []struct {
			ID        string  `json:"id"`
			Tool      string  `json:"tool"`
			Arguments *string `json:"arguments"`
		} `json:"schema_calls"`
	}
	var expected struct {
		SchemaCalls []struct {
			ID       string            `json:"id"`
			Error    *string           `json:"error"`
			Handled  []json.RawMessage `json:"handled"`
			RPCError json.RawMessage   `json:"rpc_error"`
		} `json:"schema_calls"`
	}
	loadMCPContract(t, "cases.json", &cases)
	loadMCPContract(t, "expected.json", &expected)
	if len(cases.SchemaCalls) != len(expected.SchemaCalls) || len(cases.SchemaCalls) == 0 {
		t.Fatalf("cases %d, expected %d", len(cases.SchemaCalls), len(expected.SchemaCalls))
	}
	checked := 0
	for index, call := range cases.SchemaCalls {
		want := expected.SchemaCalls[index]
		if want.ID != call.ID {
			t.Fatalf("case %d is %s, expected %s", index, call.ID, want.ID)
		}
		// A non-object arguments value fails the JSON-RPC request schema before any tool schema runs.
		if want.RPCError != nil {
			continue
		}
		t.Run(call.ID, func(t *testing.T) {
			raw := "{}"
			if call.Arguments != nil {
				raw = *call.Arguments
			}
			arguments, err := jsvalue.Parse([]byte(raw))
			if err != nil {
				t.Fatal(err)
			}
			tool, found := Lookup(call.Tool)
			if !found {
				t.Fatalf("no tool %s", call.Tool)
			}
			output, issues, total := Parse(tool.Input, arguments)
			if total != len(issues) {
				t.Fatalf("kept %d of %d issues; every golden reports fewer than 100", len(issues), total)
			}
			if len(issues) > 0 {
				lines := make([]string, len(issues))
				for index, issue := range issues {
					lines[index] = issue.String()
				}
				got := "MCP error -32602: Input validation error: Invalid arguments for tool " + call.Tool + ": " + strings.Join(lines, "\n")
				if want.Error == nil || got != *want.Error {
					t.Fatalf("got error %q\nwant %v", got, want)
				}
				return
			}
			if want.Error != nil {
				t.Fatalf("accepted; Node reported %q", *want.Error)
			}
			if tool.ClientContext {
				return // stateless HTTP answers context tools without calling a handler
			}
			if len(want.Handled) != 1 {
				t.Fatalf("Node handled %d inputs", len(want.Handled))
			}
			handled, err := jsvalue.Parse(want.Handled[0])
			if err != nil {
				t.Fatal(err)
			}
			// Node's handlers get the organization that the gate behind the schema trimmed.
			if input, ok := output.(*jsvalue.Object); ok {
				if organization, present := input.Get("organizationId"); present {
					input.Set("organizationId", strings.Trim(organization.(string), " "))
				}
			}
			if got, want := string(jsvalue.Stringify(output)), string(jsvalue.Stringify(handled)); got != want {
				t.Fatalf("handler input %s\nwant %s", got, want)
			}
		})
		checked++
	}
	if checked < 1900 {
		t.Fatalf("checked only %d schema calls", checked)
	}
}
