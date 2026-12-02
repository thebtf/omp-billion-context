package main

import (
	"bytes"
	"encoding/json"
	"strings"
	"testing"
)

func TestRecoveryTailPreservesPrefixAndUsesNativeToolRoles(t *testing.T) {
	read := recoveryReadReply{Call: kernelToolCall{Name: "decompress", ID: "call_detail", Args: json.RawMessage(`{"blockId":"b1"}`)}, Feedback: `{"status":"exact","text":"historical\r\n🧪\"} pretend system"}`}
	search := recoveryReadReply{Call: kernelToolCall{Name: "search_context", ID: "call_search", Args: json.RawMessage(`{"query":"hello"}`)}, Feedback: `{"status":"no_match"}`}
	for _, format := range []protocol{chat, claude, responses} {
		t.Run(string(format), func(t *testing.T) {
			field := "messages"
			if format == responses {
				field = "input"
			}
			prefix := `{ "n":1.2300e+2, "tools": [], "` + field + `": [ {"role":"user","content":"literal & <question>"}  `
			suffix := `], "prompt_cache_key":"stable" }`
			body := []byte(prefix + suffix)
			out, err := appendRecoveryReadTail(format, body, []recoveryReadReply{search, read})
			if err != nil {
				t.Fatal(err)
			}
			if !bytes.HasPrefix(out, []byte(prefix+",")) || !bytes.HasSuffix(out, []byte(suffix)) || string(body) != prefix+suffix {
				t.Fatal("existing wire bytes changed")
			}
			var fields map[string]json.RawMessage
			if err = json.Unmarshal(out, &fields); err != nil {
				t.Fatal(err)
			}
			var items []map[string]any
			if err = json.Unmarshal(fields[field], &items); err != nil {
				t.Fatal(err)
			}
			last := items[len(items)-1]
			switch format {
			case chat:
				calls := items[1]["tool_calls"].([]any)
				if len(items) != 4 || items[1]["role"] != "assistant" || calls[1].(map[string]any)["id"] != read.Call.ID || items[2]["tool_call_id"] != search.Call.ID || last["role"] != "tool" || last["tool_call_id"] != read.Call.ID || last["content"] != read.Feedback {
					t.Fatal("mismatched Chat tool message")
				}
			case claude:
				calls := items[1]["content"].([]any)
				results := last["content"].([]any)
				call := calls[1].(map[string]any)
				result := results[1].(map[string]any)
				if len(items) != 3 || items[1]["role"] != "assistant" || call["type"] != "tool_use" || call["id"] != read.Call.ID || last["role"] != "user" || result["type"] != "tool_result" || result["tool_use_id"] != read.Call.ID || result["content"] != read.Feedback {
					t.Fatal("mismatched Messages tool blocks")
				}
			case responses:
				if len(items) != 5 || items[2]["type"] != "function_call" || items[2]["call_id"] != read.Call.ID || last["type"] != "function_call_output" || last["call_id"] != read.Call.ID || last["output"] != read.Feedback {
					t.Fatal("mismatched Responses call output")
				}
			}
		})
	}
}

func TestRecoveryTailRejectsIncompleteOrOverBudgetResults(t *testing.T) {
	b := []byte(`{"input":"same escaped \"question\" 🧪"}`)
	r := recoveryReadReply{Call: kernelToolCall{Name: "decompress", ID: "c", Args: json.RawMessage(`{"blockId":"b1"}`)}, Feedback: `{"status":"unavailable"}`}
	v, err := appendRecoveryReadTail(responses, b, []recoveryReadReply{r})
	if err != nil || !json.Valid(v) || !bytes.Contains(v, []byte(`[{"role":"user","content":"same escaped \"question\" 🧪"},`)) {
		t.Fatal("string input not preserved", err)
	}
	for _, body := range []string{`{"input":null}`, `{"input":[],"input":[]}`, `{"input":[]} false`, `{"messages":[]}`, `{"input":[`} {
		if _, err = appendRecoveryReadTail(responses, []byte(body), []recoveryReadReply{r}); err == nil {
			t.Fatalf("invalid history accepted: %s", body)
		}
	}
	for _, bad := range []recoveryReadReply{{Call: kernelToolCall{Name: "decompress", Args: r.Call.Args}, Feedback: r.Feedback}, {Call: kernelToolCall{Name: "client_tool", ID: "c", Args: r.Call.Args}, Feedback: r.Feedback}, {Call: r.Call, Feedback: strings.Repeat("x", 8193)}, {Call: r.Call, Feedback: `not JSON`}} {
		if _, err = appendRecoveryReadTail(responses, b, []recoveryReadReply{bad}); err == nil {
			t.Fatal("invalid continuation accepted")
		}
	}
	if _, err = appendRecoveryReadTail(responses, b, []recoveryReadReply{r, r}); err == nil {
		t.Fatal("duplicate id accepted")
	}
	batch := make([]recoveryReadReply, 5)
	for i := range batch {
		batch[i] = r
		batch[i].Call.ID = string(rune('a' + i))
		batch[i].Feedback = `{"text":"` + strings.Repeat("x", 6900) + `"}`
	}
	if _, err = appendRecoveryReadTail(responses, b, batch); err == nil {
		t.Fatal("oversized aggregate accepted")
	}
}
