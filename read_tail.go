package main

import (
	"bytes"
	"encoding/json"
	"errors"
	"strings"
	"unicode/utf8"
)

type recoveryReadReply struct {
	Call     kernelToolCall
	Feedback string
	Round    int
	Resume   bool
}

var errInvalidReadTail = errors.New("invalid private context read continuation")

func appendRecoveryReadTail(format protocol, body []byte, replies []recoveryReadReply) ([]byte, error) {
	if len(replies) == 0 {
		return body, nil
	}
	if len(replies) > 8 {
		return nil, errInvalidReadTail
	}
	field := "messages"
	switch format {
	case chat, claude:
	case responses:
		field = "input"
	default:
		return nil, errInvalidReadTail
	}
	calls := make([]any, 0, len(replies))
	outputs := make([]any, 0, len(replies))
	seen := make(map[string]bool, len(replies))
	total := 0
	var tail []any
	flush := func(resume bool) {
		const hint = "Continue your answer after the text already shown to the user; do not repeat the preamble."
		switch format {
		case chat:
			tail = append(tail, map[string]any{"role": "assistant", "tool_calls": calls})
			tail = append(tail, outputs...)
		case claude:
			if resume {
				outputs = append(outputs, map[string]string{"type": "text", "text": hint})
			}
			tail = append(tail, map[string]any{"role": "assistant", "content": calls}, map[string]any{"role": "user", "content": outputs})
		case responses:
			tail = append(tail, calls...)
			tail = append(tail, outputs...)
		}
		if resume && format != claude {
			tail = append(tail, map[string]string{"role": "user", "content": hint})
		}
		calls, outputs = nil, nil
	}
	for i, reply := range replies {
		if i > 0 && replies[i-1].Round != reply.Round {
			flush(replies[i-1].Resume)
		}
		c := reply.Call
		total += len(reply.Feedback)
		if (c.Name != "search_context" && c.Name != "decompress") || c.ID == "" || len(c.ID) > 256 || strings.ContainsAny(c.ID, "\x00\r\n") || seen[c.ID] || len(c.Args) > 4096 || !json.Valid(c.Args) || len(reply.Feedback) > 8192 || total > 32768 || !utf8.ValidString(reply.Feedback) || !json.Valid([]byte(reply.Feedback)) {
			return nil, errInvalidReadTail
		}
		args := bytes.TrimSpace(c.Args)
		if args[0] != '{' {
			return nil, errInvalidReadTail
		}
		seen[c.ID] = true
		switch format {
		case chat:
			calls = append(calls, map[string]any{"id": c.ID, "type": "function", "function": map[string]string{"name": c.Name, "arguments": string(args)}})
			outputs = append(outputs, map[string]string{"role": "tool", "tool_call_id": c.ID, "content": reply.Feedback})
		case claude:
			calls = append(calls, map[string]any{"type": "tool_use", "id": c.ID, "name": c.Name, "input": json.RawMessage(args)})
			outputs = append(outputs, map[string]string{"type": "tool_result", "tool_use_id": c.ID, "content": reply.Feedback})
		case responses:
			calls = append(calls, map[string]string{"type": "function_call", "call_id": c.ID, "name": c.Name, "arguments": string(args)})
			outputs = append(outputs, map[string]string{"type": "function_call_output", "call_id": c.ID, "output": reply.Feedback})
		}
	}
	flush(replies[len(replies)-1].Resume)
	encoded, err := json.Marshal(tail)
	if err != nil {
		return nil, errInvalidReadTail
	}
	// Splice only the history value. Re-encoding the surrounding envelope could
	// change the caller's cacheable instructions, tool schemas or numeric lexemes.
	d := json.NewDecoder(bytes.NewReader(body))
	open, err := d.Token()
	if err != nil || open != json.Delim('{') {
		return nil, errInvalidReadTail
	}
	start, end := -1, -1
	var raw json.RawMessage
	for d.More() {
		key, err := d.Token()
		if err != nil {
			return nil, errInvalidReadTail
		}
		if err = d.Decode(&raw); err != nil {
			return nil, errInvalidReadTail
		}
		if key == field {
			if start >= 0 {
				return nil, errInvalidReadTail
			}
			end = int(d.InputOffset())
			start = end - len(raw)
		}
	}
	if _, err = d.Token(); err != nil || start < 0 || len(bytes.TrimSpace(body[d.InputOffset():])) != 0 {
		return nil, errInvalidReadTail
	}
	original := body[start:end]
	out := make([]byte, 0, len(body)+len(encoded)+48)
	switch original[0] {
	case '[':
		out = append(out, body[:end-1]...)
		if len(bytes.TrimSpace(original[1:len(original)-1])) > 0 {
			out = append(out, ',')
		}
		out = append(out, encoded[1:len(encoded)-1]...)
		out = append(out, body[end-1:]...)
	case '"':
		if format != responses {
			return nil, errInvalidReadTail
		}
		out = append(out, body[:start]...)
		out = append(out, `[{"role":"user","content":`...)
		out = append(out, original...)
		out = append(out, '}', ',')
		out = append(out, encoded[1:]...)
		out = append(out, body[end:]...)
	default:
		return nil, errInvalidReadTail
	}
	return out, nil
}
