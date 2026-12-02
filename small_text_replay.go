package main

import (
	"bytes"
	"encoding/json"
	"reflect"
	"strings"
	"unicode/utf8"
)

// The store cannot tell us which older work was folded. Only relay plain turns
// inside the kernel's five-message protected window, with a separate wire-size
// ceiling so a single enormous message cannot turn into an expensive resend.
const (
	smallReplayBytes    = 16 << 10
	smallReplayMessages = 5
)

func smallTextReplay(format protocol, original, effective []byte) bool {
	if len(original) > smallReplayBytes || len(effective) > smallReplayBytes || !json.Valid(effective) || !utf8.Valid(effective) {
		return false
	}
	v, ok := replayValue(effective)
	body, object := v.(map[string]any)
	if !ok || !object || wireText(body, "model") == "" {
		return false
	}
	if len(original) > 0 && !bytes.Equal(original, effective) {
		if !json.Valid(original) || !utf8.Valid(original) {
			return false
		}
		caller, valid := replayValue(original)
		if !valid || !reflect.DeepEqual(caller, v) {
			return false
		}
	}
	var history any
	for key, value := range body {
		switch key {
		case "messages", "input":
			if (key == "input") != (format == responses) || (format != chat && format != claude && format != responses) {
				return false
			}
			history = value
		case "model", "prompt_cache_key":
			if _, ok := value.(string); !ok {
				return false
			}
		case "stream":
			if _, ok := value.(bool); !ok {
				return false
			}
		case "instructions":
			if _, ok := value.(string); !ok || format != responses {
				return false
			}
		case "system":
			if format != claude || !plainReplayText(format, "system", value) {
				return false
			}
		case "max_tokens", "max_output_tokens", "max_completion_tokens", "temperature", "top_p":
			if _, ok := value.(json.Number); !ok {
				return false
			}
			if key == "max_output_tokens" && format != responses || key == "max_completion_tokens" && format != chat || key == "max_tokens" && format == responses {
				return false
			}
		case "n":
			if format != chat || value != json.Number("1") {
				return false
			}
		case "store":
			if (format != responses && format != chat) || value != false {
				return false
			}
		case "stream_options":
			opts, ok := value.(map[string]any)
			if !ok || format != chat || len(opts) != 1 {
				return false
			}
			if _, ok := opts["include_usage"].(bool); !ok {
				return false
			}
		default:
			return false
		}
	}
	if text, ok := history.(string); ok {
		return format == responses && strings.TrimSpace(text) != ""
	}
	items, ok := history.([]any)
	if !ok || len(items) == 0 || len(items) > smallReplayMessages {
		return false
	}
	last := ""
	for _, item := range items {
		m, ok := item.(map[string]any)
		if !ok {
			return false
		}
		for k := range m {
			if k != "role" && k != "content" && !(format == responses && k == "type" && m[k] == "message") {
				return false
			}
		}
		role, _ := m["role"].(string)
		if !plainReplayText(format, role, m["content"]) {
			return false
		}
		switch role {
		case "system", "developer":
			if format == claude || last != "" {
				return false
			}
			continue
		case "user":
			if last == "user" {
				return false
			}
		case "assistant":
			if last != "user" {
				return false
			}
		default:
			return false
		}
		last = role
	}
	return last == "user"
}

func plainReplayText(format protocol, role string, content any) bool {
	if text, ok := content.(string); ok {
		return strings.TrimSpace(text) != ""
	}
	parts, ok := content.([]any)
	if !ok || len(parts) != 1 {
		return false
	}
	part, ok := parts[0].(map[string]any)
	if !ok || len(part) != 2 {
		return false
	}
	kind := "text"
	if format == responses {
		kind = "input_text"
		if role == "assistant" {
			kind = "output_text"
		}
	}
	text, ok := part["text"].(string)
	return ok && strings.TrimSpace(text) != "" && part["type"] == kind
}
