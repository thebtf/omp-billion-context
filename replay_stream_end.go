package main

import (
	"bytes"
	"encoding/json"
	"strings"
)

// Observe completion without changing the bytes passed to CPA. The callback may
// return bare JSON events, or arbitrary chunks of an SSE stream.
type replayStreamEnd struct {
	format     protocol
	terminal   bool
	line       []byte
	frame      sseFrame
	answer     *handoffAnswer
	external   bool
	chatFinish string
}

func (s *replayStreamEnd) event(name string, data []byte) {
	if name == "error" {
		s.answer = nil
	}
	data = bytes.TrimSpace(data)
	if s.format == chat && bytes.Equal(data, []byte("[DONE]")) {
		s.terminal = true
		return
	}
	var e struct {
		Type    string
		Error   *json.RawMessage
		Choices []struct {
			Finish string `json:"finish_reason"`
		}
	}
	if len(data) == 0 {
		return
	}
	if json.Unmarshal(data, &e) != nil {
		s.answer = nil
		return
	}
	if e.Type == "error" || e.Error != nil {
		s.answer = nil
	}
	switch s.format {
	case responses:
		s.terminal = s.terminal || e.Type == "response.completed" || e.Type == "response.incomplete" || e.Type == "response.failed"
	case claude:
		s.terminal = s.terminal || e.Type == "message_stop"
	case chat:
		if s.answer != nil {
			s.captureChatAnswer(data)
		}
		for _, c := range e.Choices {
			if c.Finish != "" {
				s.terminal = true
				break
			}
		}
	}
}

func exactChatHandoffObject(data []byte, keys ...string) (map[string]json.RawMessage, bool) {
	fields, ok := exactReplayObject(data)
	if !ok {
		return nil, false
	}
	// Unicode simple folding can match keys that are already lowercase (ſ/s).
	for name := range fields {
		for _, key := range keys {
			if name != key && strings.EqualFold(name, key) {
				return nil, false
			}
		}
	}
	return fields, true
}

func (s *replayStreamEnd) captureChatAnswer(data []byte) {
	frame, ok := exactChatHandoffObject(data, "choices", "error", "type", "usage")
	if !ok {
		s.answer = nil
		return
	}
	var choices []json.RawMessage
	if raw := frame["choices"]; raw != nil && json.Unmarshal(raw, &choices) != nil || len(choices) > 1 {
		s.answer = nil
		return
	}
	if len(choices) == 0 {
		return
	}
	choice, ok := exactChatHandoffObject(choices[0], "index", "finish_reason", "delta")
	if !ok {
		s.answer = nil
		return
	}
	var index int
	var finish string
	if raw := choice["index"]; raw != nil && (json.Unmarshal(raw, &index) != nil || index != 0) {
		s.answer = nil
		return
	}
	if raw := choice["finish_reason"]; raw != nil && json.Unmarshal(raw, &finish) != nil {
		s.answer = nil
		return
	}
	rawDelta := choice["delta"]
	var fields map[string]json.RawMessage
	if len(rawDelta) > 0 && !bytes.Equal(rawDelta, []byte("null")) {
		fields, ok = exactChatHandoffObject(rawDelta, "content", "refusal", "tool_calls")
		if !ok {
			s.answer = nil
			return
		}
	}
	if s.terminal {
		// CPA can translate a provider's cumulative usage update into another
		// choice-zero chunk with no new delta and the same stop reason.
		usage := frame["usage"]
		hasUsage := len(usage) > 0 && !bytes.Equal(usage, []byte("null"))
		if len(fields) > 0 || s.chatFinish == "" || (finish != s.chatFinish && !(finish == "" && hasUsage)) {
			s.answer = nil
		}
		return
	}
	if len(fields) > 0 {
		var delta struct {
			Content string            `json:"content"`
			Refusal string            `json:"refusal"`
			Tools   []json.RawMessage `json:"tool_calls"`
		}
		if json.Unmarshal(rawDelta, &delta) != nil {
			s.answer = nil
			return
		}
		s.answer.add(delta.Content)
		s.answer.add(delta.Refusal)
		s.external = s.external || len(delta.Tools) > 0
	}
	if finish != "" {
		s.chatFinish = finish
		s.answer.finish(chat, finish, s.external)
	}
}

func (s *replayStreamEnd) processLine(line []byte) {
	line = bytes.TrimSuffix(line, []byte("\r"))
	if len(line) == 0 {
		s.event(s.frame.event, s.frame.data)
		s.frame.reset()
	} else {
		s.frame.add(line)
	}
}

// A finish marker establishes transport completeness, not that the
// provider closed successfully. Still watch a reportable answer for errors.
func (s *replayStreamEnd) watching() bool {
	return !s.terminal || s.answer != nil && s.answer.Reportable()
}

func (s *replayStreamEnd) observe(raw []byte) bool {
	if !s.watching() {
		return true
	}
	trim := bytes.TrimSpace(raw)
	if len(s.line) == 0 && s.frame.event == "" && len(s.frame.data) == 0 {
		if len(trim) > maxSSEFrameBytes && trim[0] == '{' {
			s.answer = nil
			return s.terminal
		}
		if bytes.Equal(trim, []byte("[DONE]")) || len(trim) > 0 && trim[0] == '{' && json.Valid(trim) {
			s.event("", trim)
			return true
		}
	}
	for len(raw) > 0 && s.watching() {
		line, tail, more := bytes.Cut(raw, []byte("\n"))
		if len(s.line)+len(line)+len(s.frame.data) > maxSSEFrameBytes {
			s.answer = nil
			return s.terminal
		}
		s.line = append(s.line, line...)
		if !more {
			return true
		}
		s.processLine(s.line)
		s.line = s.line[:0]
		raw = tail
	}
	return true
}

func (s *replayStreamEnd) complete() bool {
	if s.watching() {
		if len(s.line) > 0 {
			s.processLine(s.line)
		}
		s.event(s.frame.event, s.frame.data)
	}
	return s.terminal
}
