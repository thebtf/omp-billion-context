package main

import (
	"bytes"
	"context"
	"encoding/json"
	"reflect"
	"strings"
	"testing"
	"time"
)

func TestRawReplayRequiresProviderCompletion(t *testing.T) {
	for _, tc := range []struct {
		format protocol
		tail   string
	}{{claude, "event: message_stop\r\ndata: {\"type\":\"message_stop\"}\r\n\r\n"}, {responses, "data: {\"type\":\"response.completed\"}\n\n"}, {chat, "data: [DONE]\n\n"}} {
		for _, complete := range []bool{false, true} {
			var frames [][]byte
			frames = append(frames, []byte("data: {\"type\":\"delta\"}\n\n"))
			if complete {
				frames = append(frames, []byte(tc.tail[:3]), []byte(tc.tail[3:]))
			}
			var sent [][]byte
			idx := 0
			p := newPlugin(func(method string, _ any, into any) *rpcError {
				switch method {
				case hostModelExecuteStream:
					*into.(*hostModelResponse) = hostModelResponse{StatusCode: 200, StreamID: "p"}
				case hostModelStreamRead:
					*into.(*hostModelStreamChunk) = hostModelStreamChunk{Payload: frames[idx], Done: idx+1 == len(frames)}
					idx++
				}
				return nil
			})
			t.Cleanup(p.shutdown)
			turn := kernelTurn{p: p, req: executorRequest{Model: "m", Format: tc.format, SourceFormat: tc.format, Stream: true}, original: []byte(`{"model":"m","stream":true}`)}
			_, f := turn.forwardReplay(context.Background(), func(b []byte) error { sent = append(sent, bytes.Clone(b)); return nil }, "")
			if !reflect.DeepEqual(frames, sent) || (complete && f != nil) || (!complete && (f == nil || f.Code != "incomplete_stream")) {
				t.Fatalf("%s complete=%v: frames=%q err=%+v", tc.format, complete, sent, f)
			}
		}
	}
}

func TestCanceledBufferedReplayDiscardsLateAnswer(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	p := newPlugin(func(method string, _ any, into any) *rpcError {
		cancel()
		*into.(*hostModelResponse) = hostModelResponse{StatusCode: 200, Body: []byte("late")}
		return nil
	})
	t.Cleanup(p.shutdown)
	turn := kernelTurn{p: p, req: executorRequest{Model: "m", Format: chat, SourceFormat: chat}, original: []byte(`{"model":"m"}`)}
	body, f := turn.forwardReplay(ctx, nil, "")
	if body != nil || f == nil || f.Code != "turn_canceled" {
		t.Fatalf("body=%q err=%+v", body, f)
	}
}

func TestLateModelResultCannotCommitToolFold(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	entered, release := make(chan struct{}), make(chan struct{})
	var ops []string
	p := newPlugin(func(method string, _ any, into any) *rpcError {
		if method != hostModelExecute {
			t.Errorf("unexpected callback %s", method)
			return &rpcError{Code: "unexpected"}
		}
		close(entered)
		<-release
		*into.(*hostModelResponse) = hostModelResponse{StatusCode: 200, Body: []byte(`{"choices":[{"message":{"tool_calls":[{"id":"late","type":"function","function":{"name":"compress","arguments":"{}"}}]},"finish_reason":"tool_calls"}]}`)}
		return nil
	})
	t.Cleanup(p.shutdown)
	p.startEngine = func(context.Context, context.Context) (engine, error) {
		return lifecycleWorker(t, func(op string, fields map[string]json.RawMessage) (any, string) {
			ops = append(ops, op)
			if op == "prepare" {
				return map[string]any{"body": fields["body"]}, ""
			}
			return nil, ""
		}), nil
	}
	turn := kernelTurn{p: p, req: executorRequest{Model: "fixture", Format: chat, SourceFormat: chat}, session: strings.Repeat("a", 64), original: []byte(`{"model":"fixture","messages":[{"role":"user","content":"hi"}]}`)}
	done := make(chan *rpcError, 1)
	go func() { _, f := turn.run(ctx, nil); done <- f }()
	select {
	case <-entered:
	case <-time.After(5 * time.Second):
		close(release)
		t.Fatal("did not enter provider callback")
	}
	cancel()
	close(release)
	f := <-done
	if f == nil || !reflect.DeepEqual(ops, []string{"boundary", "prepare"}) {
		t.Fatalf("failure=%+v worker calls=%v", f, ops)
	}
}

func TestUntrackedChatKeepsTheConfirmedHandoffWithoutRewritingStream(t *testing.T) {
	const stop = "data: {\"choices\":[{\"index\":0,\"finish_reason\":\"stop\"}]}\n\n"
	const done = "data: [DONE]\n\n"
	for _, tc := range []struct {
		name     string
		tail     []string
		recorded string
	}{
		{name: "unfinished"},
		{name: "confirmed", tail: []string{stop + done}, recorded: "Visible refusal"},
		{name: "late error envelope", tail: []string{stop + "data: {\"err", "or\":{\"message\":\"provider failed\"}}\n\n"}},
		{name: "named error after done", tail: []string{stop, done, "event: error\n", "data: {}"}},
		{name: "usage trailer", tail: []string{stop, `{"choices":[],"usage":{"prompt_tokens":12}}`, done}, recorded: "Visible refusal"},
		{name: "same-choice cumulative usage", tail: []string{stop, `{"choices":[{"index":0,"delta":{},"finish_reason":"stop"}],"usage":{"completion_tokens":3}}`, done}, recorded: "Visible refusal"},
		{name: "same-choice usage without restated reason", tail: []string{stop, `{"choices":[{"index":0,"delta":{},"finish_reason":null}],"usage":{"completion_tokens":3}}`, done}, recorded: "Visible refusal"},
		{name: "conflicting stop", tail: []string{stop, `{"choices":[{"index":0,"delta":{},"finish_reason":"length"}]}`, done}},
		{name: "new output after stop", tail: []string{stop, `{"choices":[{"index":0,"delta":{"content":"late"},"finish_reason":"stop"}]}`, done}},
		{name: "different choice after stop", tail: []string{stop, `{"choices":[{"index":1,"delta":{},"finish_reason":"stop"}]}`, done}},
		{name: "case aliases hide conflicting trailer", tail: []string{stop, `{"choices":[{"index":1,"Index":0,"delta":{"content":"late"},"Delta":{},"finish_reason":"stop"}]}`, done}},
		{name: "duplicate canonical field hides conflicting trailer", tail: []string{stop, `{"choices":[{"index":0,"delta":{"content":"late"},"delta":{},"finish_reason":"stop"}]}`, done}},
		{name: "case alias hides canonical choices", tail: []string{stop, `{"choices":[{"index":0,"delta":{"content":"late"}}],"Choices":[]}`, done}},
		{name: "Unicode case alias hides conflicting finish", tail: []string{stop, `{"choices":[{"index":0,"delta":{},"finish_reason":null,"fini\u017fh_reason":"length"}],"usage":{"completion_tokens":3}}`, done}},
		{name: "Unicode alias hides a second choice", tail: []string{stop, `{"choice\u017f":[{"index":1,"delta":{},"finish_reason":"stop"}]}`, done}},
		{name: "irrelevant Unicode metadata", tail: []string{stop, `{"choices":[],"usage":{"completion_tokens":3},"модель":"fixture"}`, done}, recorded: "Visible refusal"},
		{name: "oversized terminal SSE trailer", tail: []string{stop, "data: " + strings.Repeat("x", maxSSEFrameBytes)}},
		{name: "oversized terminal JSON trailer", tail: []string{stop, `{"choices":[],"extension":"` + strings.Repeat("x", maxSSEFrameBytes) + `"}`, done}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			frames := [][]byte{[]byte("data: {\"choices\":[{\"index\":0,\"delta\":{\"refusal\":\"Visible refusal\"}}]}\n\n")}
			for _, frame := range tc.tail {
				frames = append(frames, []byte(frame))
			}
			var sent [][]byte
			var recorded string
			var calls, reads int
			original := []byte(`{"model":"fixture","stream":true,"messages":[{"role":"user","name":"speaker","content":"original"}]}`)
			plug := newPlugin(func(method string, value, into any) *rpcError {
				switch method {
				case hostModelExecuteStream:
					calls++
					if !bytes.Equal(value.(hostModelRequest).Body, original) {
						t.Error("provider did not receive original named request")
					}
					*into.(*hostModelResponse) = hostModelResponse{StatusCode: 200, StreamID: "s"}
				case hostModelStreamRead:
					*into.(*hostModelStreamChunk) = hostModelStreamChunk{Payload: frames[reads], Done: reads+1 == len(frames)}
					reads++
				}
				return nil
			})
			t.Cleanup(plug.shutdown)
			plug.startEngine = func(context.Context, context.Context) (engine, error) {
				return lifecycleWorker(t, func(op string, data map[string]json.RawMessage) (any, string) {
					switch op {
					case "prepare":
						return map[string]any{"untrackedReplay": true, "handoffTurn": "capture"}, ""
					case "handoffReply":
						if string(data["handoffTurn"]) != `"capture"` || string(data["pending"]) != "false" {
							t.Errorf("unexpected handoff: %s", data)
						}
						_ = json.Unmarshal(data["text"], &recorded)
					}
					return map[string]any{}, ""
				}), nil
			}
			turn := kernelTurn{p: plug, req: executorRequest{Model: "fixture", Format: chat, SourceFormat: chat, Stream: true}, session: strings.Repeat("a", 64), original: original}
			_, failure := turn.run(context.Background(), func(data []byte) error { sent = append(sent, bytes.Clone(data)); return nil })
			if calls != 1 || !reflect.DeepEqual(sent, frames) {
				t.Fatalf("calls=%d, altered raw stream: %q", calls, sent)
			}
			if (failure == nil) != (len(tc.tail) > 0) || recorded != tc.recorded {
				t.Fatalf("recorded=%q want=%q failure=%+v", recorded, tc.recorded, failure)
			}
		})
	}
}

func TestUntrackedReplayForwardsOneRawResponse(t *testing.T) {
	for _, tc := range []struct {
		name   string
		stream bool
		status int
	}{{"json", false, 200}, {"stream", true, 200}, {"overflow", false, 413}} {
		t.Run(tc.name, func(t *testing.T) {
			body := []byte(`{"messages":[{"role":"user","content":"keep original"}], "model":"fixture", "stream":false}`)
			if tc.stream {
				body = bytes.Replace(body, []byte("false"), []byte("true"), 1)
			}
			expected := []byte(`{"id":"keep-me","choices":[{"message":{"tool_calls":[{"function":{"name":"compress","arguments":"{}"}}]},"finish_reason":"tool_calls"}]}`)
			frames := [][]byte{[]byte(`{"id":"same","vendor_field":1,"choices":[]}`), []byte("[DONE]")}
			var clientFrames [][]byte
			var methods, ops []string
			var reads int
			p := newPlugin(func(method string, value, into any) *rpcError {
				methods = append(methods, method)
				switch method {
				case hostModelExecute, hostModelExecuteStream:
					req := value.(hostModelRequest)
					if !bytes.Equal(req.Body, body) || req.CallerScope != "owner" || req.HostCallbackID != "context" {
						t.Errorf("changed replay: %+v", req)
					}
					res := hostModelResponse{StatusCode: tc.status, Body: expected}
					if tc.stream {
						res.StreamID = "s"
					}
					if tc.status == 413 {
						res.Body = []byte(`{"error":{"code":"context_length_exceeded"}}`)
					}
					*into.(*hostModelResponse) = res
				case hostModelStreamRead:
					*into.(*hostModelStreamChunk) = hostModelStreamChunk{Payload: frames[reads], Done: reads == len(frames)-1}
					reads++
				case hostModelStreamClose:
				default:
					t.Errorf("unexpected host method %s", method)
				}
				return nil
			})
			t.Cleanup(p.shutdown)
			p.startEngine = func(context.Context, context.Context) (engine, error) {
				return lifecycleWorker(t, func(op string, _ map[string]json.RawMessage) (any, string) {
					ops = append(ops, op)
					switch op {
					case "boundary":
						return map[string]any{"count": 1, "revision": "old"}, ""
					case "prepare":
						return map[string]any{"untrackedReplay": true}, ""
					case "cache":
						return nil, ""
					}
					return nil, "unexpected state mutation"
				}), nil
			}
			turn := kernelTurn{p: p, req: executorRequest{Model: "fixture", Format: chat, SourceFormat: chat, Stream: tc.stream, HostCallbackID: "context", Metadata: map[string]any{"caller_scope": "owner"}}, session: strings.Repeat("a", 64), original: body}
			answer, f := turn.run(context.Background(), func(data []byte) error { clientFrames = append(clientFrames, bytes.Clone(data)); return nil })
			if !reflect.DeepEqual(ops, []string{"boundary", "prepare", "cache"}) {
				t.Fatalf("worker ops: %v", ops)
			}
			if tc.stream {
				if f != nil || !reflect.DeepEqual(frames, clientFrames) || !reflect.DeepEqual(methods, []string{hostModelExecuteStream, hostModelStreamRead, hostModelStreamRead, hostModelStreamClose}) {
					t.Fatalf("stream=%q methods=%v error=%v", clientFrames, methods, f)
				}
				return
			}
			if !reflect.DeepEqual(methods, []string{hostModelExecute}) {
				t.Fatal(methods)
			}
			if tc.status == 413 {
				if f == nil || f.HTTPStatus != 413 {
					t.Fatalf("lost refusal: %+v", f)
				}
			} else if f != nil || !bytes.Equal(answer, expected) {
				t.Fatalf("altered client tool or response: %s, %v", answer, f)
			}
		})
	}
}
