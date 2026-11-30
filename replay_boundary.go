package main

import (
	"bytes"
	"encoding/json"
	"reflect"
)

type replayBoundary struct {
	UnchangedItems  int  `json:"unchangedItems"`
	OriginalItems   int  `json:"originalItems"`
	ControlsChanged bool `json:"controlsChanged"`
}

// This compares bili's input to its actual CPA callback, not to the previous
// turn or to a provider tokenizer. Object member order is not structural.
func firstReplayBoundary(format protocol, original, sent []byte) *replayBoundary {
	field := "messages"
	switch format {
	case responses:
		field = "input"
	case chat, claude:
	default:
		return nil
	}
	a, controlsA := receiptEnvelope(original, field)
	b, controlsB := receiptEnvelope(sent, field)
	if len(a) == 0 || len(b) == 0 {
		return nil
	}
	boundary := &replayBoundary{ControlsChanged: !reflect.DeepEqual(controlsA, controlsB)}
	if a[0] == '"' && b[0] == '"' && format == responses {
		var before, after string
		if json.Unmarshal(a, &before) != nil || json.Unmarshal(b, &after) != nil {
			return nil
		}
		boundary.OriginalItems = 1
		if before == after {
			boundary.UnchangedItems = 1
		}
		return boundary
	}
	if a[0] != '[' || b[0] != '[' {
		return nil
	}
	left, right := json.NewDecoder(bytes.NewReader(a)), json.NewDecoder(bytes.NewReader(b))
	left.UseNumber()
	right.UseNumber()
	if _, err := left.Token(); err != nil {
		return nil
	}
	if _, err := right.Token(); err != nil {
		return nil
	}
	// Once a difference is found, later item contents cannot move the boundary.
	var skip json.RawMessage
	for left.More() {
		if boundary.UnchangedItems == boundary.OriginalItems && right.More() {
			av, okA := readReplayValue(left)
			bv, okB := readReplayValue(right)
			if !okA || !okB {
				return nil
			}
			if reflect.DeepEqual(av, bv) {
				boundary.UnchangedItems++
			}
		} else if err := left.Decode(&skip); err != nil {
			return nil
		}
		boundary.OriginalItems++
	}
	return boundary
}

func receiptEnvelope(body []byte, field string) (json.RawMessage, map[string]any) {
	fields, ok := exactReplayObject(body)
	if !ok {
		return nil, nil
	}
	history := fields[field]
	delete(fields, field)
	controls := make(map[string]any, len(fields))
	for key, raw := range fields {
		d := json.NewDecoder(bytes.NewReader(raw))
		d.UseNumber()
		value, ok := readReplayValue(d)
		if !ok {
			return nil, nil
		}
		controls[key] = value
	}
	return history, controls
}
