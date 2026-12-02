package main

import (
	"context"
	"encoding/json"
	"net/http"
	"strings"
	"sync"
	"time"
)

const recentTurnLimit = 128

type traceContextKey struct{}

type traceCache struct {
	Measured int   `json:"measured_calls"`
	Hits     int64 `json:"hit_tokens"`
	Misses   int64 `json:"miss_tokens"`
}

type turnObservation struct {
	Seq          uint64         `json:"seq"`
	At           time.Time      `json:"started_at"`
	Elapsed      int64          `json:"elapsed_ms"`
	Worker       int64          `json:"worker_ms"`
	ModelMS      int64          `json:"model_ms"`
	Protocol     string         `json:"protocol"`
	Stream       bool           `json:"stream"`
	Outcome      string         `json:"outcome"`
	HTTPStatus   int            `json:"error_status,omitempty"`
	Decision     string         `json:"decision"`
	MainCalls    int            `json:"main_calls"`
	SummaryCalls int            `json:"summary_calls"`
	Folds        map[string]int `json:"folds"`
	Cache        traceCache     `json:"cache"`
	MainCache    traceCache     `json:"main_cache"`
	SummaryCache traceCache     `json:"summary_cache"`
	Reads        int            `json:"reads"`
	TraceID      string         `json:"trace_id,omitempty"`
	IncidentSeq  uint64         `json:"incident_seq,omitempty"`
}

type turnTrace struct {
	mu      sync.Mutex
	row     turnObservation
	started time.Time
	worker  time.Duration
	model   time.Duration
	stage   string
}

func traceFrom(ctx context.Context) *turnTrace {
	t, _ := ctx.Value(traceContextKey{}).(*turnTrace)
	return t
}

func (t *turnTrace) decide(reason string) {
	if t == nil {
		return
	}
	switch reason {
	case "not_recommended", "private_tools", "protected", "passthrough", "replay_changed", "advisory", "required", "inline", "storage_degraded", "storage_refused", "managed":
	default:
		return
	}
	t.mu.Lock()
	t.row.Decision = reason
	t.mu.Unlock()
}

func (t *turnTrace) timedHost(aux bool, base hostCall) hostCall {
	if t == nil {
		return base
	}
	return func(method string, payload, into any) *rpcError {
		send := method == hostModelExecute || method == hostModelExecuteStream
		if !send && method != hostModelStreamRead {
			return base(method, payload, into)
		}
		at := time.Now()
		t.mu.Lock()
		if !send {
			t.stage = "stream_read"
		} else if aux {
			t.row.SummaryCalls++
			t.stage = "summary_model"
		} else {
			t.row.MainCalls++
			t.stage = "main_model"
		}
		t.mu.Unlock()
		f := base(method, payload, into)
		d := time.Since(at)
		t.mu.Lock()
		t.model += d
		t.stage = "working"
		t.mu.Unlock()
		return f
	}
}
func (t *turnTrace) setStage(stage string) { t.mu.Lock(); t.stage = stage; t.mu.Unlock() }

func (t *turnTrace) usage(s providerCacheUsage, aux bool) {
	if t == nil || s.Read == nil || s.Miss == nil {
		return
	}
	t.mu.Lock()
	defer t.mu.Unlock()
	// A JSON consumer cannot represent a larger accumulated pair exactly. Leave
	// this call outside measured coverage rather than silently rounding it.
	if *s.Read > maxCacheToken-t.row.Cache.Hits || *s.Miss > maxCacheToken-t.row.Cache.Misses {
		return
	}
	role := &t.row.MainCache
	if aux {
		role = &t.row.SummaryCache
	}
	for _, c := range []*traceCache{&t.row.Cache, role} {
		c.Measured++
		c.Hits += *s.Read
		c.Misses += *s.Miss
	}
}

func (t *turnTrace) fold(trigger string, result foldAttempt) {
	if t == nil || (trigger != "advisory" && trigger != "required" && trigger != "inline") {
		return
	}
	outcome := "uncertain"
	switch result {
	case foldEmpty:
		outcome = "empty"
	case foldApplied:
		outcome = "saved"
	case foldRejected:
		outcome = "rejected"
	}
	t.mu.Lock()
	defer t.mu.Unlock()
	if t.row.Folds == nil {
		t.row.Folds = make(map[string]int)
	}
	t.row.Folds[trigger+"_"+outcome]++
}

func (t *turnTrace) read() {
	if t != nil {
		t.mu.Lock()
		t.row.Reads++
		t.mu.Unlock()
	}
}

func (t *turnTrace) incident(seq uint64) {
	if t != nil {
		t.mu.Lock()
		t.row.IncidentSeq = seq
		t.mu.Unlock()
	}
}

func (t *turnTrace) workerDone(at time.Time) {
	d := time.Since(at)
	t.mu.Lock()
	t.worker += d
	t.stage = "working"
	t.mu.Unlock()
}

type handoffObservations struct {
	Requested uint64 `json:"requested"`
	Available uint64 `json:"available"`
	Empty     uint64 `json:"empty"`
	Failed    uint64 `json:"failed"`
}

type executionTelemetry struct {
	mu                      sync.Mutex
	started, finished       uint64
	handoff                 handoffObservations
	rows                    [recentTurnLimit]turnObservation
	activeSample            map[*turnTrace]struct{}
	outcomes                map[string]uint64
	mainCalls, summaryCalls uint64
}

func (w *executionTelemetry) begin(req *executorRequest) *turnTrace {
	now := time.Now()
	t := &turnTrace{started: now, stage: "queue", row: turnObservation{At: now.UTC(), Protocol: "unknown", Stream: req.Stream, Decision: "unobserved"}}
	switch req.Format {
	case chat:
		t.row.Protocol = "chat"
	case claude:
		t.row.Protocol = "messages"
	case responses:
		t.row.Protocol = "responses"
	}
	if id, _ := req.Metadata["trace_id"].(string); len(id) == 36 && incidentTraceID.MatchString(id) {
		t.row.TraceID = id
	}
	w.mu.Lock()
	w.started++
	if w.activeSample == nil {
		w.activeSample = make(map[*turnTrace]struct{})
	}
	if len(w.activeSample) < recentTurnLimit {
		w.activeSample[t] = struct{}{}
	}
	w.mu.Unlock()
	return t
}

func traceOutcome(f *rpcError, decision string) string {
	if f == nil {
		return "ok"
	}
	switch f.Code {
	case "engine_timeout", "sidecar_timeout":
		return "timeout"
	case "turn_canceled":
		return "canceled"
	case "session_busy", "plugin_busy", "plugin_quiesced":
		return "busy"
	case "unsupported_request", "invalid_request":
		return "unsupported"
	case "host_model_response", "rate_limit_error", "model_gateway_error", "context_length_exceeded", "upstream_stream":
		return "provider_error"
	case "compression_refused", "compression_limit", "invalid_projection", "no_compressible_range", "summary_unavailable", "protected_replay", "replay_changed", "context_read_limit", "duplicate_context_read", "context_read_undeliverable":
		return "compression_error"
	case "engine_unavailable":
		if decision == "storage_refused" {
			return "storage_error"
		}
		return "other_error"
	}
	return "other_error"
}

func (w *executionTelemetry) finish(t *turnTrace, failure *rpcError) {
	t.mu.Lock()
	r := t.row
	r.Elapsed = time.Since(t.started).Milliseconds()
	r.Worker = t.worker.Milliseconds()
	r.ModelMS = t.model.Milliseconds()
	r.Outcome = traceOutcome(failure, r.Decision)
	if failure != nil && failure.HTTPStatus >= 400 && failure.HTTPStatus <= 599 {
		r.HTTPStatus = failure.HTTPStatus
	}
	if r.Folds == nil {
		r.Folds = map[string]int{}
	}
	t.mu.Unlock()
	w.mu.Lock()
	delete(w.activeSample, t)
	if w.outcomes == nil {
		w.outcomes = make(map[string]uint64)
	}
	w.outcomes[r.Outcome]++
	w.mainCalls += uint64(r.MainCalls)
	w.summaryCalls += uint64(r.SummaryCalls)
	w.finished++
	r.Seq = w.finished
	w.rows[(r.Seq-1)%recentTurnLimit] = r
	w.mu.Unlock()
}

func (w *executionTelemetry) recordHandoff(r managementResponse) {
	var h struct{ Kind string }
	if r.StatusCode == http.StatusOK {
		_ = json.Unmarshal(r.Body, &h)
	}
	w.mu.Lock()
	defer w.mu.Unlock()
	w.handoff.Requested++
	switch h.Kind {
	case "conversation", "summaries":
		w.handoff.Available++
	case "empty":
		w.handoff.Empty++
	default:
		w.handoff.Failed++
	}
}

type inFlight struct {
	At       time.Time `json:"started_at"`
	Elapsed  int64     `json:"elapsed_ms"`
	Protocol string    `json:"protocol"`
	Stream   bool      `json:"stream"`
	Stage    string    `json:"stage"`
	Trace    string    `json:"trace_id,omitempty"`
}

func (p *plugin) executionSnapshot() managementResponse {
	if p.incidents.generation == "" {
		return managementError(http.StatusServiceUnavailable, "Telemetry is unavailable")
	}
	routes := p.skips.routes()
	w := &p.telemetry
	w.mu.Lock()
	started, finished, handoff := w.started, w.finished, w.handoff
	n := min(finished, uint64(recentTurnLimit))
	recent := make([]turnObservation, n)
	for i := range recent {
		recent[i] = w.rows[(finished-n+uint64(i))%recentTurnLimit]
	}
	active := make([]inFlight, 0, len(w.activeSample))
	for t := range w.activeSample {
		t.mu.Lock()
		active = append(active, inFlight{At: t.row.At, Elapsed: time.Since(t.started).Milliseconds(), Protocol: t.row.Protocol, Stream: t.row.Stream, Stage: t.stage, Trace: t.row.TraceID})
		t.mu.Unlock()
	}
	outcomes := make(map[string]uint64, len(w.outcomes))
	for k, v := range w.outcomes {
		outcomes[k] = v
	}
	mainCalls, summaryCalls := w.mainCalls, w.summaryCalls
	w.mu.Unlock()
	body, err := json.Marshal(map[string]any{"in_flight": active, "outcomes": outcomes, "main_calls": mainCalls, "summary_calls": summaryCalls, "schema": 1, "version": strings.TrimSpace(pluginVersion), "generation": p.incidents.generation, "started_at": p.incidents.started, "started": started, "finished": finished, "active": started - finished, "overwritten": finished - n, "recent": recent, "routes": routes, "handoff": handoff})
	if err != nil {
		return managementError(http.StatusInternalServerError, "Could not encode telemetry")
	}
	return newManagementResponse(http.StatusOK, "application/json", body)
}
