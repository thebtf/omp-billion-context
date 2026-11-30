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

func (s *replayStreamEnd) event(data []byte) {
	data = bytes.TrimSpace(data)
	if s.format == chat && bytes.Equal(data, []byte("[DONE]")) {
		s.terminal = true
		return
	}
	var e struct {
		Type    string
		Choices []struct {
			Finish string `json:"finish_reason"`
		}
	}
	if json.Unmarshal(data, &e) != nil {
		return
	}
	switch s.format {
	case responses:
		s.terminal = s.terminal || e.Type == "response.completed" || e.Type == "response.incomplete" || e.Type == "response.failed"
	case claude:
		s.terminal = s.terminal || e.Type == "message_stop"
	case chat:
		if s.answer != nil && len(e.Choices) > 0 {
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
		s.event(s.frame.data)
		s.frame.reset()
	} else {
		s.frame.add(line)
	}
}
func (s *replayStreamEnd) observe(raw []byte) bool {
	if s.terminal {
		return true
	}
	trim := bytes.TrimSpace(raw)
	if len(s.line) == 0 && len(s.frame.data) == 0 && (bytes.Equal(trim, []byte("[DONE]")) || (len(trim) > 0 && trim[0] == '{' && json.Valid(trim))) {
		s.event(trim)
		return true
	}
	for len(raw) > 0 && !s.terminal {
		line, tail, more := bytes.Cut(raw, []byte("\n"))
		if len(s.line)+len(line)+len(s.frame.data) > maxSSEFrameBytes {
			return false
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
	if !s.terminal {
		if len(s.line) > 0 {
			s.processLine(s.line)
		}
		s.event(s.frame.data)
	}
	return s.terminal
}
