package main

import (
	"context"
	"encoding/json"
	"net/http"
	"strings"
	"sync"
	"testing"
)

// A provider that breaks a stream is a provider failure, not a local defect.
// CPA reports it out of band in the stream chunk, drainHostStream turns it into
// upstream_stream, and the published row has to place that code in
// provider_error — the class a refused HTTP call lands in — so the dashboard and
// the offline comparison do not undercount provider failures on streamed
// traffic. These tests read only the executor answer and the published snapshot.

const (
	streamFailureCanary = "CANARY-UPSTREAM-3311"
	streamChatBody      = `{"model":"alias-model","stream":true,"messages":[{"role":"user","content":"first question"},{"role":"assistant","content":"first answer"},{"role":"user","content":"second question"}]}`
)

// streamOutcomeHost answers the model callbacks of one streamed turn. The
// provider failure travels the way CPA delivers it: in the chunk, never in the
// payload, so the payload half of this contract stays untouched.
type streamOutcomeHost struct {
	mu     sync.Mutex
	chunks []hostModelStreamChunk
	read   int
	emits  [][]byte
	closes []streamClose
}

func (h *streamOutcomeHost) call(method string, payload, into any) *rpcError {
	switch method {
	case hostModelExecuteStream:
		*into.(*hostModelResponse) = hostModelResponse{StatusCode: http.StatusOK, StreamID: "provider-stream"}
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
	case "host.stream.emit":
		h.mu.Lock()
		h.emits = append(h.emits, []byte(payload.(streamEmit).Payload))
		h.mu.Unlock()
	case "host.stream.close":
		h.mu.Lock()
		h.closes = append(h.closes, payload.(streamClose))
		h.mu.Unlock()
	default:
		return &rpcError{Code: "unexpected_callback", Message: method}
	}
	return nil
}

func (h *streamOutcomeHost) client() ([][]byte, []streamClose) {
	h.mu.Lock()
	defer h.mu.Unlock()
	return append([][]byte(nil), h.emits...), append([]streamClose(nil), h.closes...)
}

// streamSnapshot is the published snapshot with the run-wide outcome tally,
// which the fixed row contract in the lifecycle tests does not decode.
type streamSnapshot struct {
	telemetrySnapshot
	Outcomes map[string]uint64 `json:"outcomes"`
}

func streamSnapshotBody(t *testing.T, p *plugin) (streamSnapshot, string) {
	t.Helper()
	raw, err := json.Marshal(telemetryTarget())
	if err != nil {
		t.Fatal(err)
	}
	response := p.handleManagement(raw)
	if response.StatusCode != http.StatusOK {
		t.Fatalf("telemetry status = %d body=%s", response.StatusCode, response.Body)
	}
	var snapshot streamSnapshot
	if err := json.Unmarshal(response.Body, &snapshot); err != nil {
		t.Fatalf("telemetry body is not a snapshot: %v (%s)", err, response.Body)
	}
	return snapshot, string(response.Body)
}

// streamTurn drives one streamed chat turn through the public executor entry
// with a worker that returns the caller's own body unchanged.
func streamTurn(t *testing.T, host *streamOutcomeHost) (*plugin, any, *rpcError) {
	t.Helper()
	p := newPlugin(host.call)
	t.Cleanup(p.shutdown)
	p.startEngine = func(context.Context, context.Context) (engine, error) {
		return lifecycleWorker(t, lifecycleProjection), nil
	}
	result, failure := p.execute(telemetryRequest(chat, streamChatBody, true, "stream-error-session", nil))
	return p, result, failure
}

// A stream that broke after it opened and one that failed before any frame are
// the same provider event. Both leave a provider_error row, both keep the
// provider's own text out of every published field, and both tell the client
// the fixed contract message instead of the upstream string.
func TestTelemetryStreamFailureIsAProviderError(t *testing.T) {
	partial := []byte("data: {\"choices\":[{\"index\":0,\"delta\":{\"content\":\"part\"}}]}\n\n")
	for _, tc := range []struct {
		name    string
		chunks  []hostModelStreamChunk
		started bool
	}{
		{name: "after a delivered chunk", chunks: []hostModelStreamChunk{{Payload: partial}, {Error: streamFailureCanary + " upstream reset"}}, started: true},
		{name: "before any chunk", chunks: []hostModelStreamChunk{{Error: streamFailureCanary + " upstream reset"}}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			host := &streamOutcomeHost{chunks: tc.chunks}
			p, result, failure := streamTurn(t, host)
			if tc.started {
				if failure != nil {
					t.Fatalf("a stream that had started reported a dispatch failure: %+v", failure)
				}
				if _, ok := result.(streamResponse); !ok {
					t.Fatalf("response = %#v", result)
				}
			} else if failure == nil || failure.Code != "upstream_stream" || failure.HTTPStatus != http.StatusBadGateway {
				t.Fatalf("failure = %+v, want the upstream_stream refusal", failure)
			}
			if failure != nil && strings.Contains(failure.Message, streamFailureCanary) {
				t.Fatalf("the provider's own text reached the client: %q", failure.Message)
			}

			snapshot := waitTelemetry(t, p, "the stream failure row", func(s telemetrySnapshot) bool { return s.Finished == 1 })
			if len(snapshot.Recent) != 1 {
				t.Fatalf("rows = %+v", snapshot.Recent)
			}
			row := snapshot.Recent[0]
			assertTelemetryRowShape(t, row)
			if row.Outcome != "provider_error" {
				t.Fatalf("outcome = %q, want provider_error (%+v)", row.Outcome, row)
			}
			if !row.Stream || row.Protocol != "chat" {
				t.Fatalf("the row lost the transport it observed: %+v", row)
			}
			// One model call was made. A broken stream is not a second send and
			// not a local failure that never reached the provider.
			if row.MainCalls != 1 || row.SummaryCalls != 0 {
				t.Fatalf("sends = %d main, %d summary, want 1/0", row.MainCalls, row.SummaryCalls)
			}

			decoded, text := streamSnapshotBody(t, p)
			if decoded.Outcomes["provider_error"] != 1 || decoded.Outcomes["other_error"] != 0 {
				t.Fatalf("run outcomes = %+v, want one provider error and no local one", decoded.Outcomes)
			}
			if strings.Contains(text, streamFailureCanary) {
				t.Fatalf("the provider's own text reached the published snapshot: %s", text)
			}

			emits, closes := host.client()
			if tc.started {
				if len(emits) != 1 || !strings.Contains(string(emits[0]), "part") {
					t.Fatalf("the client received %q", emits)
				}
				if len(closes) != 1 {
					t.Fatalf("client stream closes = %d, want 1", len(closes))
				}
				if closes[0].Error != "The provider stream failed" {
					t.Fatalf("close error = %q, want the fixed contract message", closes[0].Error)
				}
			} else if len(emits) != 0 || len(closes) != 0 {
				t.Fatalf("a stream that never opened reached the client: %q, %+v", emits, closes)
			}
		})
	}
}

// The provider-error class is not widened: a turn that completes streams into
// the same row it always did, with the same single counted send and no
// provider_error anywhere in the run.
func TestTelemetryStreamSuccessStaysOk(t *testing.T) {
	host := &streamOutcomeHost{chunks: []hostModelStreamChunk{
		{Payload: []byte("data: {\"choices\":[{\"index\":0,\"delta\":{\"content\":\"answer\"}}]}\n\n")},
		{Payload: []byte("data: {\"choices\":[{\"index\":0,\"delta\":{},\"finish_reason\":\"stop\"}]}\n\n")},
		{Payload: []byte("data: [DONE]\n\n"), Done: true},
	}}
	p, result, failure := streamTurn(t, host)
	if failure != nil {
		t.Fatalf("turn = %+v", failure)
	}
	if _, ok := result.(streamResponse); !ok {
		t.Fatalf("response = %#v", result)
	}
	snapshot := waitTelemetry(t, p, "the completed stream row", func(s telemetrySnapshot) bool { return s.Finished == 1 })
	row := snapshot.Recent[0]
	assertTelemetryRowShape(t, row)
	if row.Outcome != "ok" || !row.Stream || row.MainCalls != 1 {
		t.Fatalf("row = %+v, want one ok streamed send", row)
	}
	decoded, _ := streamSnapshotBody(t, p)
	if decoded.Outcomes["ok"] != 1 || decoded.Outcomes["provider_error"] != 0 {
		t.Fatalf("run outcomes = %+v, want ok only", decoded.Outcomes)
	}
	emits, closes := host.client()
	if len(closes) != 1 || closes[0].Error != "" {
		t.Fatalf("a successful stream closed with %+v", closes)
	}
	if len(emits) == 0 || !strings.Contains(string(emits[0]), "answer") {
		t.Fatalf("the client received %q", emits)
	}
}

// The neighbouring classes stay where they were. These are the exact errors the
// producers build, so the class they land in is the mapping's own decision and
// not a reading of the stream path.
func TestTraceOutcomeKeepsStreamFailureApartFromNeighbours(t *testing.T) {
	for _, tc := range []struct {
		name     string
		failure  *rpcError
		decision string
		want     string
	}{
		{name: "provider stream broke", failure: &rpcError{Code: "upstream_stream", HTTPStatus: http.StatusBadGateway}, want: "provider_error"},
		{name: "provider refused the call", failure: &rpcError{Code: "model_gateway_error", HTTPStatus: http.StatusBadGateway}, want: "provider_error"},
		{name: "caller canceled", failure: &rpcError{Code: "turn_canceled", HTTPStatus: http.StatusBadGateway}, want: "canceled"},
		{name: "deadline expired", failure: &rpcError{Code: "sidecar_timeout", HTTPStatus: http.StatusGatewayTimeout}, want: "timeout"},
		{name: "engine unavailable", failure: &rpcError{Code: "engine_unavailable", HTTPStatus: http.StatusServiceUnavailable}, want: "other_error"},
		{name: "engine unavailable for storage", failure: &rpcError{Code: "engine_unavailable", HTTPStatus: http.StatusServiceUnavailable}, decision: "storage_refused", want: "storage_error"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if got := traceOutcome(tc.failure, tc.decision); got != tc.want {
				t.Fatalf("outcome = %q, want %q", got, tc.want)
			}
		})
	}
}
