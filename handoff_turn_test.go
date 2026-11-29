package main

import (
	"bytes"
	"context"
	"encoding/json"
	"strings"
	"sync"
	"testing"
	"unicode/utf8"
)

// handoffKernel records the kernel operations of one turn and answers prepare
// for a saved tail only when the test asks for it.
type handoffKernel struct {
	mu     sync.Mutex
	ops    []string
	reply  map[string]any
	refuse string
	turn   string
}

func (h *handoffKernel) answer(op string, request map[string]json.RawMessage) (any, string) {
	h.mu.Lock()
	h.ops = append(h.ops, op)
	refuse, turn := h.refuse, h.turn
	h.mu.Unlock()
	switch op {
	case "prepare":
		if turn == "" {
			return map[string]json.RawMessage{"body": request["body"]}, ""
		}
		return map[string]any{"body": request["body"], "handoffTurn": turn}, ""
	case "handoffReply":
		h.mu.Lock()
		h.reply = map[string]any{
			"text":        jsonText(request["text"]),
			"pending":     jsonBool(request["pending"]),
			"truncated":   jsonBool(request["truncated"]),
			"session":     jsonText(request["session"]),
			"handoffTurn": jsonText(request["handoffTurn"]),
		}
		h.mu.Unlock()
		if refuse != "" {
			return nil, refuse
		}
	}
	return nil, ""
}

func (h *handoffKernel) count(op string) int {
	h.mu.Lock()
	defer h.mu.Unlock()
	n := 0
	for _, name := range h.ops {
		if name == op {
			n++
		}
	}
	return n
}

func jsonText(raw json.RawMessage) string {
	var s string
	_ = json.Unmarshal(raw, &s)
	return s
}

func jsonBool(raw json.RawMessage) bool {
	var b bool
	_ = json.Unmarshal(raw, &b)
	return b
}

func handoffPlugin(t *testing.T, kernel lifecycleKernel, call hostCall) *plugin {
	t.Helper()
	p := newPlugin(call)
	t.Cleanup(p.shutdown)
	p.startEngine = func(context.Context, context.Context) (engine, error) {
		return lifecycleEngine(t, kernel, nil), nil
	}
	return p
}

func handoffStream(t *testing.T, format protocol, frames ...string) (kernelRound, *rpcError) {
	t.Helper()
	index := 0
	return readKernelStream(context.Background(), format, nil, func(method string, _ any, into any) *rpcError {
		if method == hostModelStreamClose {
			return nil
		}
		if method != hostModelStreamRead || index >= len(frames) {
			t.Fatalf("unexpected host read %s after %d frames", method, index)
		}
		*into.(*hostModelStreamChunk) = hostModelStreamChunk{Payload: []byte(frames[index]), Done: index+1 == len(frames)}
		index++
		return nil
	}, "fixture", func([]byte) error { return nil }, true)
}

func TestHandoffIncludesTheVisibleRefusal(t *testing.T) {
	for protocol, body := range map[protocol]string{
		chat:      `{"choices":[{"finish_reason":"stop","message":{"role":"assistant","refusal":"Cannot proceed"}}]}`,
		responses: `{"status":"completed","output":[{"type":"message","role":"assistant","content":[{"type":"refusal","refusal":"Cannot proceed"}]}]}`,
	} {
		round, _, err := kernelJSON(protocol, []byte(body), nil, "", true)
		if err != nil || !round.Answer.Reportable() || round.Answer.String() != "Cannot proceed" {
			t.Fatalf("%s: %+v %v", protocol, round.Answer, err)
		}
	}
	round, failure := handoffStream(t, chat, `{"choices":[{"index":0,"delta":{"refusal":"Cannot proceed"}}]}`, `{"choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}`, `[DONE]`)
	if failure != nil || !round.Answer.Reportable() || round.Answer.String() != "Cannot proceed" {
		t.Fatalf("stream: %+v %v", round.Answer, failure)
	}
}

func TestHandoffRejectsUnfinishedExternalCalls(t *testing.T) {
	body := []byte(`{"choices":[{"finish_reason":"length","message":{"role":"assistant","content":"prelude","tool_calls":[{"id":"c","function":{"name":"lookup","arguments":"{}"}}]}}]}`)
	round, _, err := kernelJSON(chat, body, nil, "", true)
	if err != nil || !round.External || round.Answer == nil || round.Answer.Reportable() {
		t.Fatalf("unfinished JSON tool handoff: %+v, %v", round.Answer, err)
	}
	round, failure := handoffStream(t, chat,
		`{"choices":[{"index":0,"delta":{"content":"prelude","tool_calls":[{"index":0,"id":"c","function":{"name":"lookup","arguments":"{}"}}]}}]}`,
		`{"choices":[{"index":0,"delta":{},"finish_reason":"length"}]}`,
		`[DONE]`)
	if failure != nil || !round.External || round.Answer == nil || round.Answer.Reportable() {
		t.Fatalf("unfinished streamed tool handoff: %+v, %v", round.Answer, failure)
	}
}

func TestHandoffAnswerSkipsAlternativeChoices(t *testing.T) {
	body := []byte(`{"choices":[{"finish_reason":"stop","message":{"role":"assistant","content":"branch-a"}},{"finish_reason":"stop","message":{"role":"assistant","content":"branch-b"}}]}`)
	round, got, err := kernelJSON(chat, body, nil, "", true)
	if err != nil || round.Answer == nil || round.Answer.Reportable() {
		t.Fatalf("an alternative branch became the export: %+v %q %v", round.Answer, got, err)
	}
}

func TestHandoffSkipsCopyWhenNoTailWasSaved(t *testing.T) {
	body := []byte(`{"stop_reason":"end_turn","content":[{"type":"text","text":"the answer"}]}`)
	round, _, err := kernelJSON(claude, body, nil, "")
	if err != nil || round.Answer != nil {
		t.Fatalf("a turn without a token kept text: %+v, err %v", round.Answer, err)
	}
	round, _, f := streamSequence(t, claude,
		`{"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}`,
		`{"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"Hello"}}`,
		`{"type":"message_delta","delta":{"stop_reason":"end_turn"}}`,
		`{"type":"message_stop"}`)
	if f != nil {
		t.Fatalf("stream failed: %+v", f)
	}
	if round.Answer != nil {
		t.Fatalf("an uncaptured stream kept text: %+v", round.Answer)
	}
}

func TestHandoffAnswerKeepsProviderTextWithoutMarker(t *testing.T) {
	body := []byte(`{"stop_reason":"end_turn","content":[{"type":"thinking","thinking":"hidden"},{"type":"text","text":"the answer"}]}`)
	round, payload, err := kernelJSON(claude, body, nil, "[ACP] ", true)
	if err != nil || round.Answer == nil {
		t.Fatalf("answer = %+v, err %v", round.Answer, err)
	}
	stored := round.Answer.String()
	if !round.Answer.Reportable() || stored != "the answer" {
		t.Fatalf("stored answer = %q", stored)
	}
	if !bytes.Contains(payload, []byte("[ACP] ")) || strings.Contains(stored, "[ACP] ") {
		t.Fatalf("marker and stored text are mixed: %q / %q", payload, stored)
	}
}

func TestHandoffAnswerMarksToolTurnsPendingNotFinal(t *testing.T) {
	external := []byte(`{"choices":[{"finish_reason":"tool_calls","message":{"content":"looking it up","tool_calls":[{"id":"c1","function":{"name":"lookup","arguments":"{}"}}]}}]}`)
	round, _, err := kernelJSON(chat, external, nil, "", true)
	if err != nil || round.Answer == nil || !round.Answer.Pending || round.Answer.Settled || !round.Answer.Reportable() {
		t.Fatalf("client tool turn = %+v, err %v", round.Answer, err)
	}
	partial := []byte(`{"status":"incomplete","output":[{"type":"message","content":[{"type":"output_text","text":"cut off"}]}]}`)
	round, _, err = kernelJSON(responses, partial, nil, "", true)
	if err != nil || round.Answer == nil || round.Answer.Reportable() {
		t.Fatalf("incomplete answer became final: %+v, err %v", round.Answer, err)
	}
}

func TestHandoffResponsesTakesOnlyCompletedAssistantMessage(t *testing.T) {
	body := []byte(`{"status":"completed","output":[` +
		`{"type":"reasoning","summary":[{"type":"summary_text","text":"thinking"}]},` +
		`{"type":"message","role":"assistant","status":"incomplete","content":[{"type":"output_text","text":"draft"}]},` +
		`{"type":"message","role":"assistant","status":"completed","content":[{"type":"output_text","text":"final"},{"type":"input_image","image_url":"data:x"}]}` +
		`]}`)
	round, _, err := kernelJSON(responses, body, nil, "", true)
	if err != nil || round.Answer == nil {
		t.Fatalf("answer = %+v, err %v", round.Answer, err)
	}
	if got := round.Answer.String(); got != "final" || !round.Answer.Settled {
		t.Fatalf("stored answer = %q settled=%v", got, round.Answer.Settled)
	}
}

func TestHandoffAnswerBoundedTextKeepsValidUTF8(t *testing.T) {
	var a handoffAnswer
	a.add(strings.Repeat("x", maxHandoffText-1))
	a.add("é-tail")
	if !a.Truncated || len(a.text) > maxHandoffText || !utf8.Valid(a.text) {
		t.Fatalf("cut answer: truncated=%v bytes=%d valid=%v", a.Truncated, len(a.text), utf8.Valid(a.text))
	}
}

func TestHandoffStreamStoresOnlyVisibleText(t *testing.T) {
	round, f := handoffStream(t, claude,
		`{"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}`,
		`{"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"Hello"}}`,
		`{"type":"content_block_start","index":1,"content_block":{"type":"thinking"}}`,
		`{"type":"content_block_delta","index":1,"delta":{"type":"thinking_delta","thinking":"secret"}}`,
		`{"type":"message_delta","delta":{"stop_reason":"end_turn"}}`,
		`{"type":"message_stop"}`)
	if f != nil || round.Answer == nil || !round.Answer.Settled || round.Answer.String() != "Hello" {
		t.Fatalf("streamed answer = %+v, failure %v", round.Answer, f)
	}
}

func TestHandoffStreamSettledOnlyForPositiveStop(t *testing.T) {
	round, f := handoffStream(t, chat,
		`{"choices":[{"index":0,"delta":{"content":"cut"}}]}`,
		`{"choices":[{"index":0,"delta":{},"finish_reason":"length"}]}`,
		`[DONE]`)
	if f != nil || round.Answer == nil || round.Answer.Reportable() {
		t.Fatalf("length-limited answer became final: %+v, failure %v", round.Answer, f)
	}
	round, f = handoffStream(t, chat,
		`{"choices":[{"index":0,"delta":{"content":"ok"}}]}`,
		`{"choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}`,
		`[DONE]`)
	if f != nil || round.Answer == nil || !round.Answer.Settled || round.Answer.String() != "ok" {
		t.Fatalf("stopped answer = %+v, failure %v", round.Answer, f)
	}
}

func TestHandoffStreamMarksAlternativeChoicesAndPendingTools(t *testing.T) {
	round, f := handoffStream(t, chat,
		`{"choices":[{"index":1,"delta":{"content":"second"}}]}`,
		`{"choices":[{"index":1,"delta":{},"finish_reason":"stop"}]}`,
		`[DONE]`)
	if f != nil || round.Answer == nil || round.Answer.Reportable() {
		t.Fatalf("a branch choice became the export: %+v, failure %v", round.Answer, f)
	}
	round, f = handoffStream(t, chat,
		`{"choices":[{"index":0,"delta":{"content":"checking"}}]}`,
		`{"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"id":"c1","function":{"name":"lookup","arguments":"{}"}}]}}]}`,
		`{"choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}]}`,
		`[DONE]`)
	if f != nil || round.Answer == nil || !round.Answer.Pending || round.Answer.Settled || !round.Answer.Reportable() {
		t.Fatalf("client tool stream = %+v, failure %v", round.Answer, f)
	}
}

func TestHandoffStreamTruncatesAtTheLimit(t *testing.T) {
	big := strings.Repeat("é", maxHandoffText)
	round, f := handoffStream(t, chat,
		`{"choices":[{"index":0,"delta":{"content":"`+big+`"}}]}`,
		`{"choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}`,
		`[DONE]`)
	if f != nil || round.Answer == nil || !round.Answer.Truncated || !round.Answer.Settled {
		t.Fatalf("bounded stream = %+v, failure %v", round.Answer, f)
	}
	if len(round.Answer.text) > maxHandoffText || !utf8.Valid(round.Answer.text) {
		t.Fatalf("cut kept %d bytes, valid=%v", len(round.Answer.text), utf8.Valid(round.Answer.text))
	}
}

func TestHandoffResponsesStreamTakesOnlyTheCompletedMessage(t *testing.T) {
	round, f := handoffStream(t, responses,
		`{"type":"response.output_text.delta","output_index":0,"delta":"part"}`,
		`{"type":"response.completed","response":{"status":"completed","output":[{"type":"message","role":"assistant","content":[{"type":"output_text","text":"part"}]}]}}`)
	if f != nil || round.Answer == nil || !round.Answer.Settled || round.Answer.String() != "part" {
		t.Fatalf("completed stream = %+v, failure %v", round.Answer, f)
	}
	round, f = handoffStream(t, responses,
		`{"type":"response.output_text.delta","output_index":0,"delta":"cut"}`,
		`{"type":"response.incomplete","response":{"status":"incomplete","output":[{"type":"message","role":"assistant","content":[{"type":"output_text","text":"cut"}]}]}}`)
	if f != nil || round.Answer == nil || round.Answer.Reportable() || round.Answer.Settled {
		t.Fatalf("incomplete stream = %+v, failure %v", round.Answer, f)
	}
	round, f = handoffStream(t, responses,
		`{"type":"response.output_text.delta","output_index":0,"delta":"draft"}`,
		`{"type":"response.output_text.delta","output_index":1,"delta":"final"}`,
		`{"type":"response.completed","response":{"status":"completed","output":[{"type":"message","status":"incomplete","role":"assistant","content":[{"type":"output_text","text":"draft"}]},{"type":"message","role":"assistant","content":[{"type":"output_text","text":"final"}]},{"type":"function_call","name":"lookup","status":"completed"}]}}`)
	if f != nil || round.Answer == nil || round.Answer.Settled || !round.Answer.Pending || round.Answer.String() != "final" {
		t.Fatalf("mixed terminal output = %+v, failure %v", round.Answer, f)
	}
	// A client that only reads the terminal event still gets the whole message.
	round, f = handoffStream(t, responses,
		`{"type":"response.completed","response":{"status":"completed","output":[{"type":"message","role":"assistant","content":[{"type":"output_text","text":"final"}]}]}}`)
	if f != nil || round.Answer == nil || !round.Answer.Settled || round.Answer.String() != "final" {
		t.Fatalf("terminal-only stream = %+v, failure %v", round.Answer, f)
	}
}

func TestHandoffReplyNeedsAConfirmedToken(t *testing.T) {
	kernel := &handoffKernel{turn: "tail-1"}
	var calls int
	plug := handoffPlugin(t, kernel.answer, func(string, any, any) *rpcError { calls++; return nil })
	turn := kernelTurn{p: plug, session: strings.Repeat("a", 64)}
	answer := handoffAnswer{Settled: true}
	answer.add("the answer")

	turn.reportHandoff(context.Background(), "", &answer)
	if kernel.count("handoffReply") != 0 {
		t.Fatal("a turn without a saved tail was acknowledged")
	}
	turn.reportHandoff(context.Background(), "tail-1", &answer)
	if got := kernel.reply; kernel.count("handoffReply") != 1 || got["text"] != "the answer" || got["pending"] != false || got["truncated"] != false || got["handoffTurn"] != "tail-1" {
		t.Fatalf("acknowledgement = %+v (calls %d)", got, kernel.count("handoffReply"))
	}
	if calls != 0 {
		t.Fatal("the acknowledgement used the model callback")
	}
}

func TestHandoffReplyFailureDoesNotFailTheTurn(t *testing.T) {
	kernel := &handoffKernel{refuse: "stale handoff turn"}
	plug := handoffPlugin(t, kernel.answer, func(string, any, any) *rpcError { return nil })
	turn := kernelTurn{p: plug, session: strings.Repeat("a", 64)}
	answer := handoffAnswer{Settled: true}
	answer.add("the answer")
	turn.reportHandoff(context.Background(), "tail-1", &answer)
	if kernel.count("handoffReply") != 1 {
		t.Fatal("the refused acknowledgement was not attempted")
	}
	canceled, cancel := context.WithCancel(context.Background())
	cancel()
	turn.reportHandoff(canceled, "tail-1", &answer)
	if kernel.count("handoffReply") != 1 {
		t.Fatal("an exhausted budget still sent the acknowledgement")
	}
}

func TestTurnAcknowledgesOnlyItsOwnConfirmedStream(t *testing.T) {
	kernel := &handoffKernel{turn: "tail-1"}
	var reads, calls int32
	plug := handoffPlugin(t, kernel.answer, func(method string, _ any, into any) *rpcError {
		calls++
		switch method {
		case hostModelExecuteStream:
			*into.(*hostModelResponse) = hostModelResponse{StatusCode: 200, StreamID: "provider"}
		case hostModelStreamRead:
			reads++
			chunk := hostModelStreamChunk{Payload: []byte(`{"choices":[{"index":0,"delta":{"content":"ok"}}]}`)}
			if reads == 2 {
				chunk = hostModelStreamChunk{Payload: []byte(`{"choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}`)}
			} else if reads > 2 {
				chunk = hostModelStreamChunk{Payload: []byte("[DONE]"), Done: true}
			}
			*into.(*hostModelStreamChunk) = chunk
		case hostModelStreamClose:
		}
		return nil
	})
	body := []byte(`{"model":"fixture","stream":true,"messages":[{"role":"user","content":"next"}]}`)
	turn := kernelTurn{p: plug, req: executorRequest{Model: "fixture", Format: chat, SourceFormat: chat, Stream: true}, session: strings.Repeat("a", 64), original: body}
	var emitted bytes.Buffer
	if _, f := turn.run(context.Background(), func(frame []byte) error { emitted.Write(frame); return nil }); f != nil {
		t.Fatalf("turn failed: %+v", f)
	}
	got := kernel.reply
	if kernel.count("handoffReply") != 1 || got["text"] != "ok" || got["pending"] != false || got["truncated"] != false || got["handoffTurn"] != "tail-1" || got["session"] != strings.Repeat("a", 64) {
		t.Fatalf("acknowledgement = %+v (%d calls)", got, kernel.count("handoffReply"))
	}
	if calls != 5 || reads != 3 {
		t.Fatalf("model callbacks = %d, reads = %d", calls, reads)
	}
	if !bytes.Contains(emitted.Bytes(), []byte("ok")) {
		t.Fatalf("client never received the answer: %q", emitted.String())
	}
}

func TestTurnAcknowledgesBufferedAnswer(t *testing.T) {
	kernel := &handoffKernel{turn: "tail-2"}
	var calls int
	plug := handoffPlugin(t, kernel.answer, func(method string, _ any, into any) *rpcError {
		calls++
		if method != hostModelExecute {
			t.Fatalf("unexpected callback %s", method)
		}
		*into.(*hostModelResponse) = hostModelResponse{
			StatusCode: 200,
			Body:       []byte(`{"type":"message","role":"assistant","stop_reason":"end_turn","content":[{"type":"thinking","thinking":"hidden"},{"type":"text","text":"done"}]}`),
		}
		return nil
	})
	body := []byte(`{"model":"fixture","stream":false,"messages":[{"role":"user","content":"next"}]}`)
	turn := kernelTurn{p: plug, req: executorRequest{Model: "fixture", Format: claude, SourceFormat: claude}, session: strings.Repeat("b", 64), original: body}
	payload, f := turn.run(context.Background(), func([]byte) error { return nil })
	if f != nil || !bytes.Contains(payload, []byte("done")) {
		t.Fatalf("payload = %q, failure %+v", payload, f)
	}
	got := kernel.reply
	if kernel.count("handoffReply") != 1 || got["text"] != "done" || got["pending"] != false || got["handoffTurn"] != "tail-2" || got["session"] != strings.Repeat("b", 64) {
		t.Fatalf("acknowledgement = %+v (%d calls)", got, kernel.count("handoffReply"))
	}
	if calls != 1 {
		t.Fatalf("model callbacks = %d", calls)
	}
}

func TestTurnSkipsAckWhenProviderNeverTerminated(t *testing.T) {
	kernel := &handoffKernel{turn: "tail-1"}
	plug := handoffPlugin(t, kernel.answer, func(method string, _ any, into any) *rpcError {
		switch method {
		case hostModelExecuteStream:
			*into.(*hostModelResponse) = hostModelResponse{StatusCode: 200, StreamID: "provider"}
		case hostModelStreamRead:
			*into.(*hostModelStreamChunk) = hostModelStreamChunk{Payload: []byte(`{"choices":[{"index":0,"delta":{"content":"half"}}]}`), Done: true}
		case hostModelStreamClose:
		}
		return nil
	})
	body := []byte(`{"model":"fixture","stream":true,"messages":[{"role":"user","content":"next"}]}`)
	turn := kernelTurn{p: plug, req: executorRequest{Model: "fixture", Format: chat, SourceFormat: chat, Stream: true}, session: strings.Repeat("a", 64), original: body}
	_, f := turn.run(context.Background(), func([]byte) error { return nil })
	if f == nil || kernel.count("handoffReply") != 0 {
		t.Fatalf("failure = %+v, acknowledgements = %d", f, kernel.count("handoffReply"))
	}
}
