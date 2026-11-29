package main

import (
	"bytes"
	"encoding/json"
	"reflect"
	"strings"
)

type replayItem map[string]any

type protectedGroups [][3]replayItem

func (item replayItem) str(key string) string {
	s, _ := item[key].(string)
	return s
}

// UseNumber makes a changed large integer distinguishable without parsing it as
// a float. Different numeric spellings may conservatively trigger full replay.
func protectedInput(input json.RawMessage) (protectedGroups, bool) {
	if len(input) == 0 || input[0] != '[' {
		return nil, true
	}
	var raws []json.RawMessage
	if json.Unmarshal(input, &raws) != nil {
		return nil, false
	}
	items := make([]replayItem, len(raws))
	for i, raw := range raws {
		dec := json.NewDecoder(bytes.NewReader(raw))
		dec.UseNumber()
		value, ok := readReplayValue(dec)
		obj, isObject := value.(map[string]any)
		if !ok || !isObject {
			return nil, false
		}
		for key := range obj {
			if key != strings.ToLower(key) {
				return nil, false
			}
		}
		items[i] = obj
	}
	var groups protectedGroups
	ids := map[string]bool{}
	calls := map[string]int{}
	outputs := map[string]int{}
	for i, item := range items {
		if id := item.str("id"); id != "" {
			if ids[id] {
				return nil, false
			}
			ids[id] = true
		}
		switch item.str("type") {
		case "function_call":
			calls[item.str("call_id")]++
		case "function_call_output":
			outputs[item.str("call_id")]++
		case "", "message", "reasoning":
		default:
			return nil, false
		}
		if _, has := item["encrypted_content"]; !has {
			continue
		}
		if item.str("type") != "reasoning" || item.str("id") == "" || item.str("encrypted_content") == "" || i+2 >= len(items) {
			return nil, false
		}
		call, result := items[i+1], items[i+2]
		id := call.str("call_id")
		if call.str("type") != "function_call" || call.str("name") == "" || id == "" || result.str("type") != "function_call_output" || result.str("call_id") != id {
			return nil, false
		}
		if _, ok := call["arguments"].(string); !ok {
			return nil, false
		}
		if result["output"] == nil {
			return nil, false
		}
		groups = append(groups, [3]replayItem{item, call, result})
	}
	for _, group := range groups {
		id := group[1].str("call_id")
		if calls[id] != 1 || outputs[id] != 1 {
			return nil, false
		}
	}
	return groups, true
}

// Decode opaque items without collapsing duplicate keys, including keys inside
// arrays such as reasoning summaries and structured tool output.
func readReplayValue(d *json.Decoder) (any, bool) { return readReplayAt(d, 0) }

func readReplayAt(d *json.Decoder, depth int) (any, bool) {
	if depth > 96 {
		return nil, false
	}
	token, err := d.Token()
	if err != nil {
		return nil, false
	}
	switch token {
	case json.Delim('{'):
		obj := map[string]any{}
		seen := map[string]bool{}
		for d.More() {
			t, err := d.Token()
			key, ok := t.(string)
			if err != nil || !ok {
				return nil, false
			}
			folded := strings.ToLower(key)
			if seen[folded] {
				return nil, false
			}
			seen[folded] = true
			value, ok := readReplayAt(d, depth+1)
			if !ok {
				return nil, false
			}
			obj[key] = value
		}
		end, err := d.Token()
		return obj, err == nil && end == json.Delim('}')
	case json.Delim('['):
		list := []any{}
		for d.More() {
			value, ok := readReplayAt(d, depth+1)
			if !ok {
				return nil, false
			}
			list = append(list, value)
		}
		end, err := d.Token()
		return list, err == nil && end == json.Delim(']')
	default:
		return token, true
	}
}

// Go's struct decoder matches keys case-insensitively and accepts duplicates.
// A provider is not required to resolve those ambiguities the same way.
func exactReplayObject(object []byte) (map[string]json.RawMessage, bool) {
	d := json.NewDecoder(bytes.NewReader(object))
	if tok, err := d.Token(); err != nil || tok != json.Delim('{') {
		return nil, false
	}
	fields := make(map[string]json.RawMessage)
	for d.More() {
		tok, err := d.Token()
		key, ok := tok.(string)
		if err != nil || !ok || fields[key] != nil || strings.ToLower(key) != key {
			return nil, false
		}
		var raw json.RawMessage
		if err := d.Decode(&raw); err != nil {
			return nil, false
		}
		fields[key] = raw
	}
	_, err := d.Token()
	return fields, err == nil
}

func exactReplayField(object []byte, name string) (json.RawMessage, bool) {
	fields, ok := exactReplayObject(object)
	return fields[name], ok
}

func currentTurn(raw json.RawMessage) bool {
	value, ok := exactReplayField(raw, "context")
	var mode string
	return ok && json.Unmarshal(value, &mode) == nil && mode == "current_turn"
}

func (groups protectedGroups) intact(body []byte) bool {
	var replay struct {
		Input        json.RawMessage `json:"input"`
		Previous     string          `json:"previous_response_id"`
		Conversation json.RawMessage `json:"conversation"`
		Background   bool            `json:"background"`
	}
	reasoning, exact := exactReplayField(body, "reasoning")
	if !exact || !currentTurn(reasoning) || json.Unmarshal(body, &replay) != nil || replay.Previous != "" || replay.Background || (len(replay.Conversation) != 0 && string(replay.Conversation) != "null") {
		return false
	}
	got, ok := protectedInput(replay.Input)
	if !ok || !reflect.DeepEqual(got, groups) {
		return false
	}
	// Internal fold receipts may follow the latest user message. The protected
	// reasoning must still belong to an earlier turn in the candidate replay.
	var items []json.RawMessage
	if json.Unmarshal(replay.Input, &items) != nil {
		return false
	}
	for i := len(items) - 1; i >= 0; i-- {
		var kind struct{ Type string }
		if json.Unmarshal(items[i], &kind) != nil || strings.EqualFold(kind.Type, "reasoning") {
			return false
		}
		if newUserTurn(items[i]) {
			return true
		}
	}
	return false
}
