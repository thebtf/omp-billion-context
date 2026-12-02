package main

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"strings"
	"testing"
)

// streamReadHarness answers a streaming conversation with scripted rounds and
// records every body the provider received.
type streamReadHarness struct {
	bodies [][]byte
	rounds [][]string
	tools  []string
	client map[string]bool
}

func (h *streamReadHarness) turn(t *testing.T, original string) *kernelTurn {
	t.Helper()
	read := 0
	var frames []string
	p := newPlugin(func(method string, payload, into any) *rpcError {
		switch method {
		case hostModelExecuteStream:
			h.bodies = append(h.bodies, bytes.Clone(payload.(hostModelRequest).Body))
			if len(h.bodies) > len(h.rounds) {
				t.Fatalf("more streams than scripted rounds: %d", len(h.bodies))
			}
			frames, read = h.rounds[len(h.bodies)-1], 0
			*into.(*hostModelResponse) = hostModelResponse{StatusCode: http.StatusOK, StreamID: "stream"}
		case hostModelStreamRead:
			if read >= len(frames) {
				*into.(*hostModelStreamChunk) = hostModelStreamChunk{Done: true}
				return nil
			}
			*into.(*hostModelStreamChunk) = hostModelStreamChunk{Payload: []byte(frames[read]), Done: read+1 == len(frames)}
			read++
		}
		return nil
	})
	t.Cleanup(p.shutdown)
	p.startEngine = func(context.Context, context.Context) (engine, error) {
		return lifecycleWorker(t, func(op string, request map[string]json.RawMessage) (any, string) {
			switch op {
			case "boundary":
				return map[string]any{"count": 1, "revision": "base"}, ""
			case "prepare":
				return map[string]any{"body": json.RawMessage(request["body"])}, ""
			case "tool":
				var name string
				_ = json.Unmarshal(request["name"], &name)
				h.tools = append(h.tools, name)
				return map[string]any{"ok": true, "feedback": `{"status":"no_match","blockId":"b1","source":"original","matches":[]}`}, ""
			}
			return map[string]any{}, ""
		}), nil
	}
	body := []byte(original)
	session := requestSessionOrFixture(t, body)
	return &kernelTurn{p: p, req: executorRequest{Model: "fixture", Format: chat, SourceFormat: chat, Stream: true, Metadata: map[string]any{"request_path": paths[chat], "caller_scope": "fixture"}}, session: session, client: h.client, original: body}
}

func chatStreamTool(name string, args string) string {
	return `{"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"id":"c1","function":{"name":"` + name + `","arguments":` + args + `}}]}}]}`
}

func TestStreamedReadToolIsInterceptedAfterItsCompletion(t *testing.T) {
	h := &streamReadHarness{rounds: [][]string{
		{`{"choices":[{"index":0,"delta":{"content":"Reading the missing detail."}}]}`, chatStreamTool("decompress", `"{\"blockId\":\"b1\"}"`), `{"choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}]}`, `[DONE]`},
		{`{"choices":[{"index":0,"delta":{"content":"restored"}}]}`, `{"choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}`, `[DONE]`},
	}}
	turn := h.turn(t, readStreamBody)
	var emitted []string
	if _, failure := turn.run(context.Background(), func(frame []byte) error {
		emitted = append(emitted, string(frame))
		return nil
	}); failure != nil {
		t.Fatal(failure)
	}
	if len(h.bodies) != 2 || !bytes.Contains(h.bodies[1], []byte("do not repeat the preamble")) {
		t.Fatal("visible preamble lost its continuation guidance")
	}
	if strings.Join(h.tools, ",") != "decompress" {
		t.Fatalf("streamed read reached the worker as %v", h.tools)
	}
	for _, frame := range emitted {
		if strings.Contains(frame, "decompress") || strings.Contains(frame, "c1") {
			t.Fatalf("the private call leaked to the client: %s", frame)
		}
	}
	if len(h.bodies) != 2 || !strings.Contains(string(h.bodies[1]), `"role":"tool"`) {
		t.Fatalf("the read answer did not ride the next stream: %s", h.bodies[1])
	}
}

func TestStreamedInventedReadNameIsPreserved(t *testing.T) {
	h := &streamReadHarness{rounds: [][]string{
		{chatStreamTool("search_context", `"{}"`), `{"choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}]}`, `[DONE]`},
	}}
	turn := h.turn(t, `{"model":"fixture","stream":true,"messages":[{"role":"user","content":"resume work"}]}`)
	var emitted []string
	if _, failure := turn.run(context.Background(), func(frame []byte) error {
		emitted = append(emitted, string(frame))
		return nil
	}); failure != nil {
		t.Fatal(failure)
	}
	if len(h.tools) != 0 {
		t.Fatalf("an invented name reached the worker: %v", h.tools)
	}
	found := false
	for _, frame := range emitted {
		if strings.Contains(frame, "search_context") {
			found = true
		}
	}
	if !found {
		t.Fatal("the invented tool call was not left to the client")
	}
}

func TestDedicatedTurnNeverQueuesAReadTail(t *testing.T) {
	h := &readHarness{rounds: []string{readFinal}}
	turn := recoveryTurn(t, h, readBody, map[string]bool{})
	turn.summaryModel = "summary-alias"
	// A dedicated summarizer writes the fold, so the conversation model never
	// answers a read tool here: the body it sends advertises no read of its own.
	if _, failure := turn.run(context.Background(), nil); failure != nil {
		t.Fatal(failure)
	}
	if len(turn.readReplies) != 0 {
		t.Fatalf("a dedicated turn queued a read tail: %+v", turn.readReplies)
	}
}

func TestClaudeFinalUsageIncludesContextRead(t *testing.T) {
	end := `{"type":"message_stop"}`
	h := &streamReadHarness{rounds: [][]string{
		{`{"type":"content_block_start","index":0,"content_block":{"type":"tool_use","id":"self","name":"decompress","input":{"blockId":"b1"}}}`, `{"type":"content_block_stop","index":0}`, `{"type":"message_delta","delta":{"stop_reason":"tool_use"},"usage":{"output_tokens":12}}`, end},
		{`{"type":"content_block_start","index":0,"content_block":{"type":"text","text":"answer"}}`, `{"type":"content_block_stop","index":0}`, `{"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":7}}`, end},
	}}
	turn := h.turn(t, `{"model":"fixture","stream":true,"messages":[{"role":"user","content":"resume"}],"tools":[{"name":"decompress","input_schema":{"type":"object"}}]}`)
	turn.req.Format, turn.req.SourceFormat = claude, claude
	var total string
	_, failure := turn.run(context.Background(), func(frame []byte) error {
		msg := claudeReplayData(t, string(frame))
		if n, ok := wireObject(msg, "usage")["output_tokens"].(json.Number); ok {
			total = string(n)
		}
		return nil
	})
	if failure != nil || total != "19" || len(h.bodies) != 2 {
		t.Fatalf("total=%s, sends=%d, failure=%v", total, len(h.bodies), failure)
	}
}

func TestReadTailAccumulatesAcrossARound(t *testing.T) {
	search := readCall("search_context", `"{\"query\":\"deploy\"}"`)
	decompress := `{"choices":[{"message":{"role":"assistant","tool_calls":[{"id":"call-2","function":{"name":"decompress","arguments":"{\"blockId\":\"b1\"}"}}]},"finish_reason":"tool_calls"}]}`
	h := &readHarness{rounds: []string{search, decompress, readFinal}}
	turn := recoveryTurn(t, h, readBody, map[string]bool{})
	if _, failure := turn.run(context.Background(), nil); failure != nil {
		t.Fatal(failure)
	}
	if strings.Join(h.tools, ",") != "search_context,decompress" {
		t.Fatalf("search then decompress did not both reach the worker: %v", h.tools)
	}
	// The second send keeps the search answer as a strict prefix of the third.
	if !strings.Contains(string(h.bodies[2]), "call-1") || !strings.Contains(string(h.bodies[2]), "call-2") {
		t.Fatalf("the second read replaced the first: %s", h.bodies[2])
	}
}
