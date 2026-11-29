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
					}
					return nil, "unexpected state mutation"
				}), nil
			}
			turn := kernelTurn{p: p, req: executorRequest{Model: "fixture", Format: chat, SourceFormat: chat, Stream: tc.stream, HostCallbackID: "context", Metadata: map[string]any{"caller_scope": "owner"}}, original: body}
			answer, f := turn.run(context.Background(), func(data []byte) error { clientFrames = append(clientFrames, bytes.Clone(data)); return nil })
			if !reflect.DeepEqual(ops, []string{"boundary", "prepare"}) {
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
