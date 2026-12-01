package main

import (
	"bytes"
	"encoding/json"
)

// Observe completion without changing the bytes passed to CPA. The callback may
// return bare JSON events, or arbitrary chunks of an SSE stream.
type replayStreamEnd struct {
	format   protocol
	terminal bool
	line     []byte
	frame    sseFrame
	answer   *handoffAnswer
	external bool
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
	if json.Unmarshal(data, &e) != nil {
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
		if s.answer != nil && len(e.Choices) > 0 {
			if s.terminal {
				s.answer = nil
			} else {
				s.captureChatAnswer(data)
			}
		}
		for _, c := range e.Choices {
			if c.Finish != "" {
				s.terminal = true
				break
			}
		}
	}
}

func (s *replayStreamEnd) captureChatAnswer(data []byte) {
	var frame struct {
		Choices []struct {
			Index  int    `json:"index"`
			Finish string `json:"finish_reason"`
			Delta  struct {
				Content string            `json:"content"`
				Refusal string            `json:"refusal"`
				Tools   []json.RawMessage `json:"tool_calls"`
			} `json:"delta"`
		}
	}
	if json.Unmarshal(data, &frame) != nil || len(frame.Choices) != 1 || frame.Choices[0].Index != 0 {
		s.answer.mixed = true
		return
	}
	choice := frame.Choices[0]
	s.answer.add(choice.Delta.Content)
	s.answer.add(choice.Delta.Refusal)
	s.external = s.external || len(choice.Delta.Tools) > 0
	if choice.Finish != "" {
		s.answer.finish(chat, choice.Finish, s.external)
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
	if len(s.line) == 0 && s.frame.event == "" && len(s.frame.data) == 0 && (bytes.Equal(trim, []byte("[DONE]")) || (len(trim) > 0 && trim[0] == '{' && json.Valid(trim))) {
		s.event("", trim)
		return true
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
