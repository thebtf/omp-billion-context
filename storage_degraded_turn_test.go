package main

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"os"
	"reflect"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

// A full session store is the one startup refusal that leaves a plain turn
// safe to relay: no worker ever started, nothing reached the provider, and the
// caller already sent the whole conversation. These tests drive the public
// executor entry with that exact refusal and check what CPA would observe.

// sessionStoreFullStartup mirrors the startup the runtime builds when the store
// takes its lease but refuses the write probe for lack of space.
func sessionStoreFullStartup() error {
	return &engineStartupError{stage: "storage", cause: errors.Join(errSessionStore, errSessionStoreFull)}
}

// degradedHost answers one turn's callbacks and records every callback the
// plugin makes, so a test can see a second send, a usage report or a rewritten
// body instead of trusting the returned payload alone.
type degradedHost struct {
	mu      sync.Mutex
	methods []string
	sent    []hostModelRequest
	emits   [][]byte
	closes  []streamClose

	response    hostModelResponse
	chunks      []hostModelStreamChunk
	read        int
	callbackErr *rpcError
	startup     func() error

	executed     atomic.Int32
	providerDone atomic.Int32
	clientDone   atomic.Int32
	clientOff    chan struct{}
	providerOff  chan struct{}
	clientOnce   sync.Once
}

func (h *degradedHost) call(method string, payload, into any) *rpcError {
	h.mu.Lock()
	h.methods = append(h.methods, method)
	h.mu.Unlock()
	switch method {
	case hostModelExecute, hostModelExecuteStream:
		h.executed.Add(1)
		request := payload.(hostModelRequest)
		h.mu.Lock()
		h.sent = append(h.sent, request)
		response := h.response
		h.mu.Unlock()
		if h.callbackErr != nil {
			return h.callbackErr
		}
		if method == hostModelExecuteStream {
			response = hostModelResponse{StatusCode: response.StatusCode, StreamID: "provider-stream"}
		}
		*into.(*hostModelResponse) = response
	case hostModelStreamRead:
		h.mu.Lock()
		index := h.read
		h.read++
		chunk := hostModelStreamChunk{Done: true}
		if index < len(h.chunks) {
			chunk = h.chunks[index]
		}
		h.mu.Unlock()
		*into.(*hostModelStreamChunk) = chunk
	case hostModelStreamClose:
		h.providerDone.Add(1)
	case "host.stream.emit":
		h.mu.Lock()
		h.emits = append(h.emits, bytes.Clone(payload.(streamEmit).Payload))
		h.mu.Unlock()
	case "host.stream.close":
		h.mu.Lock()
		h.closes = append(h.closes, payload.(streamClose))
		h.mu.Unlock()
		h.clientDone.Add(1)
		h.clientOnce.Do(func() { close(h.clientOff) })
	default:
		return &rpcError{Code: "unexpected_callback", Message: method}
	}
	return nil
}

func (h *degradedHost) recorded() []string {
	h.mu.Lock()
	defer h.mu.Unlock()
	return append([]string(nil), h.methods...)
}

func (h *degradedHost) delivered() [][]byte {
	h.mu.Lock()
	defer h.mu.Unlock()
	return append([][]byte(nil), h.emits...)
}

// onlyRequest returns the single model request this turn sent. Two sends mean
// the turn paid for the same prompt twice, whatever they contained.
func (h *degradedHost) onlyRequest(t *testing.T) hostModelRequest {
	t.Helper()
	h.mu.Lock()
	defer h.mu.Unlock()
	if len(h.sent) != 1 {
		t.Fatalf("model requests = %d, want 1", len(h.sent))
	}
	return h.sent[0]
}

func (h *degradedHost) streamClose(t *testing.T) streamClose {
	t.Helper()
	h.mu.Lock()
	defer h.mu.Unlock()
	if len(h.closes) != 1 {
		t.Fatalf("client stream closes = %d, want 1", len(h.closes))
	}
	return h.closes[0]
}

func waitClosed(t *testing.T, done <-chan struct{}, what string) {
	t.Helper()
	select {
	case <-done:
	case <-time.After(5 * time.Second):
		t.Fatalf("%s did not finish", what)
	}
}

// runStorageDegradedTurn sends one executor request through the public entry
// with a stub engine that never becomes usable.
func runStorageDegradedTurn(t *testing.T, format protocol, original, payload string, stream bool, host *degradedHost) (any, *rpcError, int32) {
	t.Helper()
	if host == nil {
		host = &degradedHost{}
	}
	if host.startup == nil {
		host.startup = sessionStoreFullStartup
	}
	if host.response.StatusCode == 0 {
		host.response.StatusCode = http.StatusOK
	}
	host.clientOff = make(chan struct{})
	host.providerOff = make(chan struct{})

	p := newPlugin(host.call)
	t.Cleanup(p.shutdown)
	var starts atomic.Int32
	p.startEngine = func(context.Context, context.Context) (engine, error) {
		starts.Add(1)
		return engine{}, host.startup()
	}
	request := executorRequest{
		Model:           "alias-model",
		SourceFormat:    format,
		Format:          format,
		Stream:          stream,
		Headers:         http.Header{"X-Session-Id": {"storage-degraded"}},
		Query:           url.Values{"trace": {"kept"}},
		Metadata:        map[string]any{"caller_scope": "storage-degraded-scope", "request_path": paths[format]},
		OriginalRequest: []byte(original),
		Payload:         []byte(payload),
		StreamID:        "client-stream",
		HostCallbackID:  "turn-1",
	}
	result, failure := p.execute(request)
	if stream && failure == nil {
		// execute returns on the first delivered frame; the rest of the stream,
		// including its close, is still in flight.
		waitClosed(t, host.clientOff, "the client stream")
		lifecycleStreamsDone(t, p)
	}
	return result, failure, starts.Load()
}

// degradedBody wraps one request's fields. The stream flag is part of the
// caller's own body, so a relay may not move it.
func degradedBody(fields string, stream bool) string {
	if stream {
		fields += `,"stream":true`
	}
	return "{" + fields + "}"
}

type degradedFixture struct {
	format protocol
	fields string
	answer string
	chunks []string
}

const degradedChatMessages = `"messages":[{"role":"user","content":"first question"},{"role":"assistant","content":"first answer"},{"role":"user","content":"second question"}]`

func degradedFixtures() []degradedFixture {
	return []degradedFixture{
		{
			format: chat,
			fields: `"model":"alias-model","max_tokens":64,"prompt_cache_key":"conv-1",` + degradedChatMessages,
			answer: `{"id":"chatcmpl-1","object":"chat.completion","model":"alias-model","choices":[{"index":0,"message":{"role":"assistant","content":"answer"},"finish_reason":"stop"}]}`,
			chunks: []string{
				"data: {\"choices\":[{\"index\":0,\"delta\":{\"content\":\"answer\"}}]}\n\n",
				"data: {\"choices\":[{\"index\":0,\"delta\":{},\"finish_reason\":\"stop\"}]}\n\n",
				"data: [DONE]\n\n",
			},
		},
		{
			format: claude,
			fields: `"model":"alias-model","max_tokens":64,"system":[{"type":"text","text":"be brief"}],"messages":[{"role":"user","content":"first question"},{"role":"assistant","content":"first answer"},{"role":"user","content":"second question"}]`,
			answer: `{"id":"msg_1","type":"message","role":"assistant","model":"alias-model","content":[{"type":"text","text":"answer"}],"stop_reason":"end_turn"}`,
			chunks: []string{
				"event: content_block_delta\ndata: {\"type\":\"content_block_delta\",\"index\":0,\"delta\":{\"type\":\"text_delta\",\"text\":\"answer\"}}\n\n",
				"event: message_stop\ndata: {\"type\":\"message_stop\"}\n\n",
			},
		},
		{
			format: responses,
			fields: `"model":"alias-model","prompt_cache_key":"conv-1","store":false,"input":[{"type":"message","role":"user","content":"first question"},{"type":"message","role":"assistant","content":"first answer"},{"type":"message","role":"user","content":"second question"}]`,
			answer: `{"id":"resp_1","object":"response","model":"alias-model","status":"completed","output":[{"type":"message","role":"assistant","content":[{"type":"output_text","text":"answer"}]}]}`,
			chunks: []string{
				"data: {\"type\":\"response.output_text.delta\",\"output_index\":0,\"item_id\":\"item-1\",\"delta\":\"answer\"}\n\n",
				"data: {\"type\":\"response.completed\",\"response\":{\"status\":\"completed\"}}\n\n",
			},
		},
	}
}

// assertDegradedRequest checks what CPA receives on the one degraded send: the
// caller's alias, scope, headers, query, protocol, transport and body, byte for
// byte, with no work of the plugin's own added.
func assertDegradedRequest(t *testing.T, sent hostModelRequest, format protocol, body string, stream bool) {
	t.Helper()
	if sent.Model != "alias-model" || sent.EntryProtocol != format || sent.ExitProtocol != format || sent.Stream != stream {
		t.Fatalf("the degraded send changed the alias or transport: %+v", sent)
	}
	if sent.Path != paths[format] || sent.CallerScope != "storage-degraded-scope" || sent.HostCallbackID != "turn-1" {
		t.Fatalf("the degraded send lost the caller scope: %+v", sent)
	}
	if sent.Headers.Get("X-Session-Id") != "storage-degraded" || sent.Query.Get("trace") != "kept" {
		t.Fatalf("the degraded send dropped the caller headers or query: %+v", sent)
	}
	if string(sent.Body) != body {
		t.Fatalf("the degraded send rewrote the caller's body: %s", sent.Body)
	}
}

func chunkPayloads(chunks []hostModelStreamChunk) [][]byte {
	payloads := make([][]byte, 0, len(chunks))
	for _, chunk := range chunks {
		if len(chunk.Payload) > 0 {
			payloads = append(payloads, chunk.Payload)
		}
	}
	return payloads
}

// TestStorageDegradedTurnRelaysTheSmallPlainTurnOnce proves the accepted shape:
// one model call, the caller's own body, the provider answer unchanged.
func TestStorageDegradedTurnRelaysTheSmallPlainTurnOnce(t *testing.T) {
	for _, fixture := range degradedFixtures() {
		fixture := fixture
		t.Run(string(fixture.format)+"/json", func(t *testing.T) {
			body := degradedBody(fixture.fields, false)
			host := &degradedHost{response: hostModelResponse{StatusCode: http.StatusOK, Body: []byte(fixture.answer)}}
			result, failure, starts := runStorageDegradedTurn(t, fixture.format, body, body, false, host)
			if failure != nil {
				t.Fatalf("a small plain turn was refused: %+v", failure)
			}
			if starts != 1 || host.executed.Load() != 1 {
				t.Fatalf("engine startups = %d, model calls = %d, want 1 and 1", starts, host.executed.Load())
			}
			response, ok := result.(executorResponse)
			if !ok || !bytes.Equal(response.Payload, []byte(fixture.answer)) || response.Headers.Get("Content-Type") != "application/json" {
				t.Fatalf("response = %#v", result)
			}
			assertDegradedRequest(t, host.onlyRequest(t), fixture.format, body, false)
			// One provider call and nothing else: no usage report, no worker start.
			if methods := host.recorded(); len(methods) != 1 || methods[0] != hostModelExecute {
				t.Fatalf("callbacks = %v, want one model call", methods)
			}
			if host.providerDone.Load() != 0 {
				t.Fatalf("the buffered turn opened a provider stream %d times", host.providerDone.Load())
			}
		})
		t.Run(string(fixture.format)+"/stream", func(t *testing.T) {
			body := degradedBody(fixture.fields, true)
			chunks := make([]hostModelStreamChunk, len(fixture.chunks))
			for i, payload := range fixture.chunks {
				chunks[i] = hostModelStreamChunk{Payload: []byte(payload)}
			}
			host := &degradedHost{response: hostModelResponse{StatusCode: http.StatusOK}, chunks: chunks}
			result, failure, starts := runStorageDegradedTurn(t, fixture.format, body, body, true, host)
			if failure != nil {
				t.Fatalf("a small plain stream was refused: %+v", failure)
			}
			if starts != 1 || host.executed.Load() != 1 {
				t.Fatalf("engine startups = %d, model calls = %d, want 1 and 1", starts, host.executed.Load())
			}
			if response, ok := result.(streamResponse); !ok || response.Headers.Get("Content-Type") != "text/event-stream" {
				t.Fatalf("response = %#v", result)
			}
			assertDegradedRequest(t, host.onlyRequest(t), fixture.format, body, true)
			if want := chunkPayloads(chunks); !reflect.DeepEqual(host.delivered(), want) {
				t.Fatalf("delivered frames = %q, want %q", host.delivered(), want)
			}
			if closeMessage := host.streamClose(t); closeMessage.Error != "" {
				t.Fatalf("the delivered stream closed with an error: %+v", closeMessage)
			}
			if host.providerDone.Load() != 1 {
				t.Fatalf("provider stream closes = %d, want 1", host.providerDone.Load())
			}
		})
	}
}

// TestStorageDegradedTurnRefusesUnsafeNeighbours proves the gate is not widened
// by the shapes next to it. A refused turn sends nothing and never retries.
func TestStorageDegradedTurnRefusesUnsafeNeighbours(t *testing.T) {
	chatWith := func(messages string, extra string) string {
		body := `{"model":"alias-model","messages":[` + messages + `]`
		if extra != "" {
			body += "," + extra
		}
		return body + "}"
	}
	six := `{"role":"user","content":"a"},{"role":"assistant","content":"b"},{"role":"user","content":"c"},{"role":"assistant","content":"d"},{"role":"user","content":"e"},{"role":"assistant","content":"f"}`
	oversize := chatWith(`{"role":"user","content":"`+strings.Repeat("x", 17<<10)+`"}`, "")
	original := `{"model":"alias-model","input":[{"type":"message","role":"user","content":"first question"}]}`
	rewritten := `{"model":"alias-model","input":[{"type":"message","role":"user","content":"someone else's question"}]}`

	for _, tc := range []struct {
		name       string
		format     protocol
		original   string
		payload    string
		wantStatus int
		wantCode   string
		wantStarts int32
	}{
		{name: "six messages", format: chat, payload: chatWith(six, ""), wantStatus: http.StatusServiceUnavailable, wantCode: "engine_unavailable", wantStarts: 1},
		{name: "assistant last", format: chat, payload: chatWith(`{"role":"user","content":"a"},{"role":"assistant","content":"b"}`, ""), wantStatus: http.StatusServiceUnavailable, wantCode: "engine_unavailable", wantStarts: 1},
		{name: "declared tools", format: chat, payload: chatWith(`{"role":"user","content":"hi"}`, `"tools":[{"type":"function","function":{"name":"lookup","parameters":{"type":"object"}}}]`), wantStatus: http.StatusServiceUnavailable, wantCode: "engine_unavailable", wantStarts: 1},
		{name: "named speaker", format: chat, payload: chatWith(`{"role":"user","content":"hi","name":"other"}`, ""), wantStatus: http.StatusServiceUnavailable, wantCode: "engine_unavailable", wantStarts: 1},
		{name: "unknown field", format: chat, payload: chatWith(`{"role":"user","content":"hi"}`, `"foo":1`), wantStatus: http.StatusServiceUnavailable, wantCode: "engine_unavailable", wantStarts: 1},
		{name: "oversize body", format: chat, payload: oversize, wantStatus: http.StatusServiceUnavailable, wantCode: "engine_unavailable", wantStarts: 1},
		{name: "claude tool result", format: claude, payload: `{"model":"alias-model","max_tokens":64,"messages":[{"role":"user","content":[{"type":"text","text":"read this"},{"type":"tool_result","tool_use_id":"t1","content":"x"}]}]}`, wantStatus: http.StatusServiceUnavailable, wantCode: "engine_unavailable", wantStarts: 1},
		{name: "rewritten payload", format: responses, original: original, payload: rewritten, wantStatus: http.StatusServiceUnavailable, wantCode: "engine_unavailable", wantStarts: 1},
		// Shapes the router already refuses never reach the engine at all.
		{name: "responses continuation", format: responses, payload: `{"model":"alias-model","input":"go","previous_response_id":"resp-0"}`, wantStatus: http.StatusBadRequest, wantCode: "unsupported_request", wantStarts: 0},
		{name: "chat alternatives", format: chat, payload: chatWith(`{"role":"user","content":"hi"}`, `"n":2`), wantStatus: http.StatusBadRequest, wantCode: "unsupported_request", wantStarts: 0},
	} {
		t.Run(tc.name, func(t *testing.T) {
			original := tc.original
			if original == "" {
				original = tc.payload
			}
			host := &degradedHost{}
			result, failure, starts := runStorageDegradedTurn(t, tc.format, original, tc.payload, false, host)
			if failure == nil || failure.Code != tc.wantCode || failure.HTTPStatus != tc.wantStatus {
				t.Fatalf("result = %#v, failure = %+v", result, failure)
			}
			if starts != tc.wantStarts {
				t.Fatalf("engine startups = %d, want %d", starts, tc.wantStarts)
			}
			if host.executed.Load() != 0 || len(host.recorded()) != 0 {
				t.Fatalf("a refused turn dispatched: calls = %d, callbacks = %v", host.executed.Load(), host.recorded())
			}
		})
	}
}

// TestStorageDegradedTurnRelaysWhatTheRuntimeActuallyReports proves the gate
// reads the class the runtime builds, not a hand-written sentinel: a write probe
// inside the durable directory that fails for lack of space takes the relay.
func TestStorageDegradedTurnRelaysWhatTheRuntimeActuallyReports(t *testing.T) {
	full := newSessionStoreError(storageFullErrno(), true)
	if !errors.Is(full, errSessionStoreFull) {
		t.Fatalf("the runtime no longer reports a proven full store: %v", full)
	}
	body := degradedBody(`"model":"alias-model",`+degradedChatMessages, false)
	host := &degradedHost{
		startup:  func() error { return &engineStartupError{stage: "storage", cause: full} },
		response: hostModelResponse{StatusCode: http.StatusOK, Body: []byte(`{"choices":[{"index":0,"message":{"role":"assistant","content":"answer"},"finish_reason":"stop"}]}`)},
	}
	result, failure, starts := runStorageDegradedTurn(t, chat, body, body, false, host)
	if failure != nil {
		t.Fatalf("a proven full store refused a small plain turn: %+v", failure)
	}
	if _, ok := result.(executorResponse); !ok {
		t.Fatalf("response = %#v", result)
	}
	if starts != 1 || host.executed.Load() != 1 {
		t.Fatalf("engine startups = %d, model calls = %d, want 1 and 1", starts, host.executed.Load())
	}
	assertDegradedRequest(t, host.onlyRequest(t), chat, body, false)
}

// TestStorageDegradedTurnNeverDispatchesOnOtherStartupFailures keeps the gate
// to the one confirmed cause: a held store, a permission refusal, an I/O error,
// a canceled startup and a different startup stage all stay closed.
func TestStorageDegradedTurnNeverDispatchesOnOtherStartupFailures(t *testing.T) {
	const secret = "C:/secret/profile/sessions"
	for _, tc := range []struct {
		name    string
		startup func() error
	}{
		{name: "held by another writer", startup: func() error {
			return &engineStartupError{stage: "storage", cause: &sessionStoreError{class: errSessionStoreBusy, why: context.DeadlineExceeded.Error()}}
		}},
		{name: "permission denied", startup: func() error {
			return &engineStartupError{stage: "storage", cause: newSessionStoreError(&os.PathError{Op: "open", Path: secret, Err: os.ErrPermission}, true)}
		}},
		{name: "read only volume", startup: func() error {
			return &engineStartupError{stage: "storage", cause: &sessionStoreError{class: errSessionStoreDenied, why: "read-only file system"}}
		}},
		{name: "input output error", startup: func() error {
			return &engineStartupError{stage: "storage", cause: &sessionStoreError{class: errSessionStore, why: "input/output error"}}
		}},
		{name: "generic store refusal", startup: func() error {
			return &engineStartupError{stage: "storage", cause: fmt.Errorf("%w: %v", errSessionStore, errors.New("unexpected"))}
		}},
		{name: "canceled startup", startup: func() error {
			return &engineStartupError{stage: "storage", cause: &sessionStoreError{class: errSessionStore, why: context.Canceled.Error()}}
		}},
		{name: "extraction stage", startup: func() error {
			return &engineStartupError{stage: "extract", cause: errors.Join(errSessionStore, errSessionStoreFull)}
		}},
		{name: "runtime storage", startup: func() error {
			return &engineStartupError{stage: "storage", cause: errors.Join(errRuntimeStorage, os.ErrNotExist)}
		}},
		// The same errno before this process owns the store proves nothing about
		// who is writing it: it stays generic, and a relay would risk a replay
		// against a branch another writer is changing.
		{name: "full errno without a proven writer", startup: func() error {
			return &engineStartupError{stage: "storage", cause: newSessionStoreError(storageFullErrno(), false)}
		}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			body := degradedBody(`"model":"alias-model",`+degradedChatMessages, false)
			host := &degradedHost{startup: tc.startup}
			result, failure, starts := runStorageDegradedTurn(t, chat, body, body, false, host)
			if failure == nil || failure.Code != "engine_unavailable" || failure.HTTPStatus != http.StatusServiceUnavailable {
				t.Fatalf("result = %#v, failure = %+v", result, failure)
			}
			if strings.Contains(failure.Message, secret) {
				t.Fatalf("the refusal leaked a client path: %q", failure.Message)
			}
			if starts != 1 {
				t.Fatalf("engine startups = %d, want 1", starts)
			}
			if host.executed.Load() != 0 || len(host.recorded()) != 0 {
				t.Fatalf("a non-ENOSPC refusal dispatched: calls = %d, callbacks = %v", host.executed.Load(), host.recorded())
			}
		})
	}
}

// TestStorageDegradedTurnDoesNotRepeatAnUncertainSend proves the relay is
// exactly one send: an unclear provider outcome ends the turn instead of
// spending the same prompt again.
func TestStorageDegradedTurnDoesNotRepeatAnUncertainSend(t *testing.T) {
	body := degradedBody(`"model":"alias-model",`+degradedChatMessages, false)
	t.Run("gateway failure", func(t *testing.T) {
		host := &degradedHost{response: hostModelResponse{StatusCode: http.StatusBadGateway, Body: []byte(`{"error":{"message":"bad gateway"}}`)}}
		result, failure, starts := runStorageDegradedTurn(t, chat, body, body, false, host)
		if result != nil || failure == nil || failure.Code != "model_gateway_error" || failure.HTTPStatus != http.StatusBadGateway {
			t.Fatalf("result = %#v, failure = %+v", result, failure)
		}
		if starts != 1 || host.executed.Load() != 1 {
			t.Fatalf("engine startups = %d, model calls = %d, want one and one", starts, host.executed.Load())
		}
	})
	t.Run("host callback failure", func(t *testing.T) {
		host := &degradedHost{callbackErr: &rpcError{Code: "host_model_unavailable", Message: "CPA could not reach the model", HTTPStatus: http.StatusBadGateway}}
		result, failure, starts := runStorageDegradedTurn(t, chat, body, body, false, host)
		if result != nil || failure == nil || failure.Code != "host_model_unavailable" || failure.HTTPStatus != http.StatusBadGateway {
			t.Fatalf("result = %#v, failure = %+v", result, failure)
		}
		if starts != 1 || host.executed.Load() != 1 {
			t.Fatalf("engine startups = %d, model calls = %d, want one and one", starts, host.executed.Load())
		}
	})
	t.Run("unfinished stream", func(t *testing.T) {
		partial := "data: {\"choices\":[{\"index\":0,\"delta\":{\"content\":\"partial\"}}]}\n\n"
		host := &degradedHost{chunks: []hostModelStreamChunk{{Payload: []byte(partial)}}}
		request := degradedBody(`"model":"alias-model",`+degradedChatMessages, true)
		result, failure, starts := runStorageDegradedTurn(t, chat, request, request, true, host)
		if failure != nil {
			t.Fatalf("an already-started stream reported a dispatch failure: %+v", failure)
		}
		if _, ok := result.(streamResponse); !ok {
			t.Fatalf("response = %#v", result)
		}
		if starts != 1 || host.executed.Load() != 1 {
			t.Fatalf("engine startups = %d, model calls = %d, want one and one", starts, host.executed.Load())
		}
		if closeMessage := host.streamClose(t); closeMessage.Error == "" || !strings.Contains(closeMessage.Error, "terminal event") {
			t.Fatalf("an unfinished stream was reported as complete: %+v", closeMessage)
		}
		if frames := host.delivered(); len(frames) != 1 || string(frames[0]) != partial {
			t.Fatalf("delivered frames = %q, want the one frame the provider sent", frames)
		}
	})
}
