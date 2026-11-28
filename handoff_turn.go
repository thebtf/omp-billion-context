package main

import (
	"context"
	"time"
	"unicode/utf8"
)

const (
	// One stored message stays bounded so a runaway answer cannot fill the
	// session archive. The export reports the cut instead of hiding it.
	maxHandoffText = 32 << 10
	// The acknowledgement is optional: the client already has the answer, so it
	// never waits longer than this and a failure is not an error of the turn.
	handoffReportTimeout = 2 * time.Second
)

// handoffAnswer is the visible text of one model turn plus the protocol's own
// verdict on it. Reasoning, visibility markers, private compression calls and
// tool arguments never enter it; a turn the provider did not finish stores
// nothing.
type handoffAnswer struct {
	text      []byte
	mixed     bool
	Settled   bool
	Pending   bool
	Truncated bool
}

func (a *handoffAnswer) add(text string) {
	if text == "" || a.Truncated {
		return
	}
	if room := maxHandoffText - len(a.text); len(text) > room {
		a.text = append(a.text, text[:room]...)
		// A streamed delta can end mid-rune; the cut must not store a broken character.
		for len(a.text) > 0 && !utf8.Valid(a.text) {
			a.text = a.text[:len(a.text)-1]
		}
		a.Truncated = true
		return
	}
	a.text = append(a.text, text...)
}

func (a *handoffAnswer) String() string { return string(a.text) }

// Reportable requires a visible answer the client received. A turn waiting for
// client tools is stored as pending, a settled one as final; a turn cut at a
// limit, failed, empty, mixed with alternative choices or ended by a stream
// error is left out.
func (a *handoffAnswer) Reportable() bool {
	return len(a.text) > 0 && !a.mixed && (a.Settled || a.Pending)
}

func handoffStopReason(format protocol, msg map[string]any) string {
	switch format {
	case chat:
		choices, _ := msg["choices"].([]any)
		if len(choices) == 1 {
			choice, _ := choices[0].(map[string]any)
			return wireText(choice, "finish_reason")
		}
	case claude:
		return wireText(msg, "stop_reason")
	case responses:
		return wireText(msg, "status")
	}
	return ""
}

func (a *handoffAnswer) finish(format protocol, reason string, external bool) {
	switch format {
	case chat:
		a.Settled, a.Pending = !external && reason == "stop", external && reason == "tool_calls"
	case claude:
		a.Settled, a.Pending = !external && (reason == "end_turn" || reason == "stop_sequence"), external && reason == "tool_use"
	case responses:
		a.Settled, a.Pending = !external && reason == "completed", external && reason == "completed"
	}
}

// read copies the assistant text of a buffered answer into the bounded store.
func (a *handoffAnswer) read(format protocol, msg map[string]any) {
	switch format {
	case chat:
		a.readChat(msg)
	case claude:
		a.readClaude(msg)
	case responses:
		a.readResponses(msg)
	default:
		a.mixed = true
	}
}

func (a *handoffAnswer) readChat(msg map[string]any) {
	choices, _ := msg["choices"].([]any)
	if len(choices) != 1 {
		// Alternative branches of one answer never add up to one message.
		a.mixed = true
		return
	}
	choice, _ := choices[0].(map[string]any)
	message, _ := choice["message"].(map[string]any)
	if role := wireText(message, "role"); role != "" && role != "assistant" {
		return
	}
	if text, ok := message["content"].(string); ok {
		a.add(text)
	} else {
		a.readParts(message["content"], "text")
	}
	a.add(wireText(message, "refusal"))
}

func (a *handoffAnswer) readClaude(msg map[string]any) {
	if role := wireText(msg, "role"); role != "" && role != "assistant" {
		return
	}
	a.readParts(msg["content"], "text")
}

// readResponses takes only completed assistant messages. Reasoning items,
// attachments and tool payloads of the same body are not the answer.
func (a *handoffAnswer) readResponses(msg map[string]any) {
	container := wireText(msg, "status")
	output, _ := msg["output"].([]any)
	for _, item := range output {
		m, _ := item.(map[string]any)
		if wireText(m, "type") != "message" {
			continue
		}
		if role := wireText(m, "role"); role != "" && role != "assistant" {
			continue
		}
		status := wireText(m, "status")
		if status == "" {
			status = container
		}
		if status != "completed" {
			continue
		}
		a.readParts(m["content"], "output_text")
	}
}

// readParts copies the allowed text parts one by one, so a long body never
// becomes one intermediate string and the limit applies while reading.
func (a *handoffAnswer) readParts(raw any, kind string) {
	parts, _ := raw.([]any)
	for _, part := range parts {
		p, _ := part.(map[string]any)
		if wireText(p, "type") == kind {
			a.add(wireText(p, "text"))
		} else if kind == "output_text" && wireText(p, "type") == "refusal" {
			a.add(wireText(p, "refusal"))
		}
	}
}

// reportHandoff hands the answer of a confirmed model turn to the worker that
// saved its tail. The turn token decides which saved tail it belongs to and the
// worker ignores a stale one, so an answer of an abandoned turn cannot overwrite
// a newer branch.
func (t *kernelTurn) reportHandoff(ctx context.Context, turn string, answer *handoffAnswer) {
	if t.p == nil || turn == "" || answer == nil || !answer.Reportable() {
		return
	}
	ctx, cancel := context.WithTimeout(ctx, handoffReportTimeout)
	defer cancel()
	fields := map[string]any{
		"session":     t.session,
		"handoffTurn": turn,
		"text":        answer.String(),
		"pending":     answer.Pending,
		"truncated":   answer.Truncated,
	}
	_ = t.p.kernelCall(ctx, "handoffReply", fields, nil)
}
