package main

import (
	"context"
	"encoding/json"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

// Execution telemetry is observed only where an operator and a client actually
// look: the model route a request is claimed or bypassed on, the executor entry
// that owns a turn, and the authenticated management read. These tests never
// touch a field of the window, so what they check is the JSON that leaves the
// process and the counters every operator action produces.

// telemetryRow is the completed-turn contract. Unlisted fields are ignored, so
// the row can grow without this file inventing requirements for it.
type telemetryRow struct {
	Seq          uint64         `json:"seq"`
	StartedAt    string         `json:"started_at"`
	ElapsedMS    int64          `json:"elapsed_ms"`
	WorkerMS     int64          `json:"worker_ms"`
	ModelMS      int64          `json:"model_ms"`
	Protocol     string         `json:"protocol"`
	Stream       bool           `json:"stream"`
	Outcome      string         `json:"outcome"`
	Decision     string         `json:"decision"`
	MainCalls    int            `json:"main_calls"`
	SummaryCalls int            `json:"summary_calls"`
	Folds        map[string]int `json:"folds"`
	Cache        telemetryCache `json:"cache"`
	Reads        int            `json:"reads"`
	TraceID      string         `json:"trace_id"`
	IncidentSeq  uint64         `json:"incident_seq"`
}

type telemetryCache struct {
	Measured int   `json:"measured_calls"`
	Hits     int64 `json:"hit_tokens"`
	Misses   int64 `json:"miss_tokens"`
}

type telemetryInFlight struct {
	Stage string `json:"stage"`
	Trace string `json:"trace_id"`
}

type telemetrySnapshot struct {
	Schema      int                 `json:"schema"`
	Version     string              `json:"version"`
	Generation  string              `json:"generation"`
	StartedAt   string              `json:"started_at"`
	Started     uint64              `json:"started"`
	Finished    uint64              `json:"finished"`
	Active      uint64              `json:"active"`
	Overwritten uint64              `json:"overwritten"`
	InFlight    []telemetryInFlight `json:"in_flight"`
	Recent      []telemetryRow      `json:"recent"`
	Routes      struct {
		Claimed  uint64            `json:"claimed"`
		Bypassed uint64            `json:"bypassed"`
		Reasons  map[string]uint64 `json:"reasons"`
	} `json:"routes"`
}

// telemetryOutcomes is the fixed outcome class the contract publishes. A row
// outside it is a class nobody agreed to, not a new observation.
var telemetryOutcomes = map[string]bool{
	"ok": true, "timeout": true, "canceled": true, "busy": true,
	"storage_error": true, "provider_error": true, "compression_error": true,
	"unsupported": true, "other_error": true,
}

func telemetryTarget() managementRequest {
	return managementRequest{Method: http.MethodGet, Path: "/v0/management" + webUIRoute, Query: url.Values{"target": {"/telemetry"}}}
}

// telemetrySnapshotBody reads the telemetry resource and returns both the
// decoded snapshot and its exact bytes, so a test can check values and scan the
// published text for anything private.
func telemetrySnapshotBody(t *testing.T, p *plugin) (telemetrySnapshot, string) {
	t.Helper()
	raw, err := json.Marshal(telemetryTarget())
	if err != nil {
		t.Fatal(err)
	}
	response := p.handleManagement(raw)
	if response.StatusCode != http.StatusOK {
		t.Fatalf("telemetry status = %d body=%s", response.StatusCode, response.Body)
	}
	var snapshot telemetrySnapshot
	if err := json.Unmarshal(response.Body, &snapshot); err != nil {
		t.Fatalf("telemetry body is not a snapshot: %v (%s)", err, response.Body)
	}
	return snapshot, string(response.Body)
}

func readTelemetry(t *testing.T, p *plugin) telemetrySnapshot {
	t.Helper()
	snapshot, _ := telemetrySnapshotBody(t, p)
	return snapshot
}

// telemetryRowsByOutcome returns the completed rows of one class, so a test
// never depends on ring order.
func telemetryRowsByOutcome(snapshot telemetrySnapshot, outcome string) []telemetryRow {
	var rows []telemetryRow
	for _, row := range snapshot.Recent {
		if row.Outcome == outcome {
			rows = append(rows, row)
		}
	}
	return rows
}

func assertTelemetryRowShape(t *testing.T, row telemetryRow) {
	t.Helper()
	if !telemetryOutcomes[row.Outcome] {
		t.Fatalf("outcome %q is outside the published class set: %+v", row.Outcome, row)
	}
	if row.Decision == "" {
		t.Fatalf("a completed row lost its decision: %+v", row)
	}
	if row.StartedAt == "" {
		t.Fatalf("a completed row lost its start time: %+v", row)
	}
	parsed, err := time.Parse(time.RFC3339Nano, row.StartedAt)
	if err != nil || parsed.Location() != time.UTC {
		t.Fatalf("started_at = %q, want UTC RFC3339", row.StartedAt)
	}
	if row.Seq == 0 {
		t.Fatalf("a completed row has no sequence: %+v", row)
	}
}

// telemetryHost stands in for CPA's model callbacks. A gate holds the send that
// owns a turn, which is how a caller deadline is observed while the owner is
// still inside the callback.
type telemetryHost struct {
	mu       sync.Mutex
	methods  []string
	sent     []hostModelRequest
	response hostModelResponse
	gate     chan struct{}
	entered  chan struct{}
	once     sync.Once
}

func (h *telemetryHost) call(method string, payload, into any) *rpcError {
	h.mu.Lock()
	h.methods = append(h.methods, method)
	response := h.response
	gate, entered := h.gate, h.entered
	if method == hostModelExecute || method == hostModelExecuteStream {
		h.sent = append(h.sent, payload.(hostModelRequest))
	}
	h.mu.Unlock()
	if gate != nil && (method == hostModelExecute || method == hostModelExecuteStream) {
		if entered != nil {
			h.once.Do(func() { close(entered) })
		}
		<-gate
	}
	switch method {
	case hostModelExecute:
		if into != nil {
			*into.(*hostModelResponse) = response
		}
	case hostModelExecuteStream:
		if into != nil {
			*into.(*hostModelResponse) = hostModelResponse{StatusCode: response.StatusCode, StreamID: "provider-stream"}
		}
	case hostModelStreamRead:
		if chunk, ok := into.(*hostModelStreamChunk); ok {
			*chunk = hostModelStreamChunk{Payload: []byte("[DONE]"), Done: true}
		}
	case hostModelStreamClose:
	case "host.stream.emit", "host.stream.close", "host.log":
	default:
		return &rpcError{Code: "unexpected_callback", Message: method}
	}
	return nil
}

func (h *telemetryHost) sends() int {
	h.mu.Lock()
	defer h.mu.Unlock()
	return len(h.sent)
}

// newTelemetryPlugin builds one plugin over a stand-in worker that returns the
// caller's own body, so a turn reaches the model callback without an
// interpreter, a listener or a network call.
func newTelemetryPlugin(t *testing.T, host *telemetryHost) (*plugin, *atomic.Int32) {
	t.Helper()
	if host.response.StatusCode == 0 {
		host.response.StatusCode = http.StatusOK
	}
	p := newPlugin(host.call)
	t.Cleanup(p.shutdown)
	starts := &atomic.Int32{}
	p.startEngine = func(context.Context, context.Context) (engine, error) {
		starts.Add(1)
		return lifecycleWorker(t, lifecycleProjection), nil
	}
	return p, starts
}

const telemetryChatBody = `{"model":"alias-model","messages":[{"role":"user","content":"first question"},{"role":"assistant","content":"first answer"},{"role":"user","content":"second question"}]}`

func telemetryRequest(format protocol, body string, stream bool, session string, extra map[string]any) executorRequest {
	fields := map[string]any{"caller_scope": "telemetry-scope", "request_path": paths[format]}
	for key, value := range extra {
		fields[key] = value
	}
	return executorRequest{
		Model:           "alias-model",
		SourceFormat:    format,
		Format:          format,
		Stream:          stream,
		Headers:         http.Header{"X-Session-Id": {session}},
		Metadata:        fields,
		OriginalRequest: []byte(body),
		Payload:         []byte(body),
		StreamID:        "client-stream",
		HostCallbackID:  "turn-telemetry",
	}
}

// waitTelemetry polls the published snapshot until the condition holds, so a
// test reads an asynchronous completion through the same boundary an operator
// would use instead of watching the window's fields.
func waitTelemetry(t *testing.T, p *plugin, what string, cond func(telemetrySnapshot) bool) telemetrySnapshot {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for {
		snapshot := readTelemetry(t, p)
		if cond(snapshot) {
			return snapshot
		}
		if time.Now().After(deadline) {
			t.Fatalf("%s: %+v", what, snapshot)
		}
		time.Sleep(5 * time.Millisecond)
	}
}

// A request the router never claims has no execution. The bypass counters exist
// on their own and must not fabricate a completed turn for an operator.
func TestTelemetryRouteBypassCreatesNoExecutionRecord(t *testing.T) {
	host := &telemetryHost{}
	p, starts := newTelemetryPlugin(t, host)
	body, err := json.Marshal(routeRequest{RequestedModel: "alias-model", SourceFormat: chat, Headers: http.Header{"X-Session-Id": {"bypass-session"}}, Metadata: map[string]any{"request_path": paths[chat]}, Body: []byte(telemetryChatBody)})
	if err != nil {
		t.Fatal(err)
	}
	result, failure := p.handle("model.route", body)
	if failure != nil {
		t.Fatal(failure)
	}
	if result.(routeResponse).Handled {
		t.Fatal("a request without a caller scope was claimed")
	}
	snapshot := readTelemetry(t, p)
	if snapshot.Schema != 1 || snapshot.Version == "" || !incidentGenerationPattern.MatchString(snapshot.Generation) {
		t.Fatalf("snapshot identity = %+v", snapshot)
	}
	if snapshot.Started != 0 || snapshot.Finished != 0 || snapshot.Active != 0 || snapshot.Overwritten != 0 {
		t.Fatalf("a bypass created an execution: %+v", snapshot)
	}
	if snapshot.Recent == nil || len(snapshot.Recent) != 0 {
		t.Fatalf("a bypass created a turn row: %+v", snapshot.Recent)
	}
	if snapshot.Routes.Claimed != 0 {
		t.Fatalf("a bypass was counted as a claim: %d", snapshot.Routes.Claimed)
	}
	if snapshot.Routes.Bypassed != 1 || snapshot.Routes.Reasons["missing_caller_scope"] != 1 {
		t.Fatalf("bypass counters = %+v", snapshot.Routes)
	}
	if starts.Load() != 0 || host.sends() != 0 {
		t.Fatalf("a bypass started the engine %d times and sent %d calls", starts.Load(), host.sends())
	}
}

// A claimed route is a routing decision, not an execution. Only the executor
// entry may produce a completed turn.
func TestTelemetryClaimedRouteIsNotAnExecution(t *testing.T) {
	host := &telemetryHost{}
	p, starts := newTelemetryPlugin(t, host)
	body, err := json.Marshal(routeRequest{RequestedModel: "alias-model", SourceFormat: chat, Headers: http.Header{"X-Session-Id": {"claim-session"}}, Metadata: map[string]any{"caller_scope": "telemetry-scope", "request_path": paths[chat]}, Body: []byte(telemetryChatBody)})
	if err != nil {
		t.Fatal(err)
	}
	result, failure := p.handle("model.route", body)
	if failure != nil || !result.(routeResponse).Handled {
		t.Fatalf("claim = %+v, %+v", result, failure)
	}
	snapshot := readTelemetry(t, p)
	if snapshot.Routes.Claimed != 1 || snapshot.Routes.Bypassed != 0 {
		t.Fatalf("route counters = %+v", snapshot.Routes)
	}
	if snapshot.Started != 0 || snapshot.Finished != 0 || len(snapshot.Recent) != 0 {
		t.Fatalf("a claim fabricated an execution: %+v", snapshot)
	}
	if starts.Load() != 0 {
		t.Fatalf("a route claim started the engine")
	}
}

// The outcome class separates what happened to the turn from every neighbouring
// failure: a payload the plugin must not touch, a provider refusal, and a
// completed turn are three different rows, each with its own send count.
func TestTelemetryOutcomeClasses(t *testing.T) {
	for _, tc := range []struct {
		name    string
		alt     string
		status  int
		body    string
		outcome string
		sends   int
	}{
		{name: "unsupported", alt: "other", status: http.StatusOK, body: telemetryChatBody, outcome: "unsupported", sends: 0},
		{name: "provider error", status: http.StatusTooManyRequests, body: `{"error":{"message":"slow down"}}`, outcome: "provider_error", sends: 1},
		{name: "ok", status: http.StatusOK, body: `{"choices":[{"index":0,"message":{"role":"assistant","content":"answer"},"finish_reason":"stop"}]}`, outcome: "ok", sends: 1},
	} {
		t.Run(tc.name, func(t *testing.T) {
			host := &telemetryHost{response: hostModelResponse{StatusCode: tc.status, Body: []byte(tc.body)}}
			p, _ := newTelemetryPlugin(t, host)
			request := telemetryRequest(chat, telemetryChatBody, false, "outcome-session", nil)
			request.Alt = tc.alt
			_, failure := p.execute(request)
			if tc.outcome == "ok" && failure != nil {
				t.Fatalf("a valid turn was refused: %+v", failure)
			}
			if tc.outcome != "ok" && failure == nil {
				t.Fatal("a refused turn reported success")
			}
			snapshot := readTelemetry(t, p)
			if snapshot.Started != 1 || snapshot.Finished != 1 || snapshot.Active != 0 {
				t.Fatalf("counters = %+v", snapshot)
			}
			if len(snapshot.Recent) != 1 {
				t.Fatalf("rows = %+v", snapshot.Recent)
			}
			row := snapshot.Recent[0]
			assertTelemetryRowShape(t, row)
			if row.Outcome != tc.outcome || row.Protocol != "chat" || row.Stream {
				t.Fatalf("row = %+v, want %q", row, tc.outcome)
			}
			if row.MainCalls != tc.sends || row.SummaryCalls != 0 {
				t.Fatalf("send counts = %d/%d, want %d/0", row.MainCalls, row.SummaryCalls, tc.sends)
			}
			if host.sends() != tc.sends {
				t.Fatalf("model callbacks = %d, want %d", host.sends(), tc.sends)
			}
			if row.Cache.Measured != 0 {
				t.Fatalf("a provider record with no usage claimed a measured cache: %+v", row.Cache)
			}
		})
	}
}

// A caller whose own deadline expired leaves a conversation the next turn must
// refuse: the previous callback has not returned and its outcome is unknown.
// That refusal is its own class with no send, and the held owner still lands
// exactly one row of its own afterwards. A merely slow owner is not busy, so the
// refusal is reached through an expired turn, not through ordinary waiting.
func TestTelemetryBusyTurnIsDistinctFromTheHeldOwner(t *testing.T) {
	gate := make(chan struct{})
	entered := make(chan struct{})
	release := sync.OnceFunc(func() { close(gate) })
	host := &telemetryHost{
		response: hostModelResponse{StatusCode: http.StatusOK, Body: []byte(`{"choices":[{"index":0,"message":{"role":"assistant","content":"answer"},"finish_reason":"stop"}]}`)},
		gate:     gate, entered: entered,
	}
	p, _ := newTelemetryPlugin(t, host)
	// Release before shutdown waits on the callback this test holds.
	t.Cleanup(release)

	expired := make(chan *rpcError, 1)
	go func() {
		_, failure := p.executeWithTimeout(telemetryRequest(chat, telemetryChatBody, false, "shared-session", nil), 100*time.Millisecond)
		expired <- failure
	}()
	select {
	case <-entered:
	case <-time.After(5 * time.Second):
		t.Fatal("the owner never entered the model callback")
	}
	if failure := <-expired; failure == nil || failure.Code != "sidecar_timeout" {
		t.Fatalf("expired caller = %+v", failure)
	}
	held := readTelemetry(t, p)
	if held.Started != 1 || held.Finished != 0 || held.Active != 1 || len(held.Recent) != 0 {
		t.Fatalf("a held turn is not visible as active: %+v", held)
	}

	_, busy := p.execute(telemetryRequest(chat, telemetryChatBody, false, "shared-session", nil))
	if busy == nil || busy.Code != "session_busy" || busy.HTTPStatus != http.StatusConflict {
		t.Fatalf("second turn = %+v, want the busy class", busy)
	}
	snapshot := waitTelemetry(t, p, "the busy row", func(s telemetrySnapshot) bool { return s.Finished == 1 })
	rows := telemetryRowsByOutcome(snapshot, "busy")
	if len(rows) != 1 {
		t.Fatalf("busy rows = %+v", snapshot.Recent)
	}
	assertTelemetryRowShape(t, rows[0])
	if rows[0].MainCalls != 0 || rows[0].SummaryCalls != 0 {
		t.Fatalf("a refused turn claimed sends: %+v", rows[0])
	}
	if host.sends() != 1 {
		t.Fatalf("busy refusal sent a model call: %d", host.sends())
	}

	release()
	snapshot = waitTelemetry(t, p, "the owner row after release", func(s telemetrySnapshot) bool { return s.Finished == 2 })
	if snapshot.Active != 0 || len(snapshot.Recent) != 2 {
		t.Fatalf("counters = %+v", snapshot)
	}
	owner := snapshot.Recent[1]
	assertTelemetryRowShape(t, owner)
	// The owner's own record carries the caller's expired deadline, because that
	// is what ended this turn; its one send still counts.
	if owner.Outcome != "timeout" || owner.MainCalls != 1 || owner.Seq != rows[0].Seq+1 {
		t.Fatalf("owner row = %+v after busy seq %d", owner, rows[0].Seq)
	}
	if host.sends() != 1 {
		t.Fatalf("the owner sent %d calls for one turn", host.sends())
	}
}

// A client deadline does not end the owner. While the callback still runs the
// turn stays active and unpublished; when it returns, exactly one row lands and
// it is not reported as a success.
func TestTelemetryOwnerRowFollowsCallbackAfterCallerDeadline(t *testing.T) {
	gate := make(chan struct{})
	entered := make(chan struct{})
	release := sync.OnceFunc(func() { close(gate) })
	host := &telemetryHost{
		response: hostModelResponse{StatusCode: http.StatusOK, Body: []byte(`{"choices":[{"index":0,"message":{"role":"assistant","content":"late answer"},"finish_reason":"stop"}]}`)},
		gate:     gate, entered: entered,
	}
	p, _ := newTelemetryPlugin(t, host)
	// Newest cleanup runs first: release the held callback before shutdown waits.
	t.Cleanup(release)

	timedOut := make(chan *rpcError, 1)
	go func() {
		_, failure := p.executeWithTimeout(telemetryRequest(chat, telemetryChatBody, false, "deadline-session", nil), 100*time.Millisecond)
		timedOut <- failure
	}()
	select {
	case <-entered:
	case <-time.After(5 * time.Second):
		t.Fatal("the owner never entered the model callback")
	}
	// The model interval is measured from inside the callback, so its clock
	// starts here, not at the caller's deadline.
	enteredAt := time.Now()
	failure := <-timedOut
	if failure == nil || failure.Code != "sidecar_timeout" || failure.HTTPStatus != http.StatusGatewayTimeout {
		t.Fatalf("caller deadline = %+v", failure)
	}
	held := readTelemetry(t, p)
	if held.Started != 1 || held.Finished != 0 || held.Active != 1 || len(held.Recent) != 0 {
		t.Fatalf("a callback that outlived its caller was published: %+v", held)
	}

	// The model interval is measured from the moment the callback was entered,
	// which is before the caller's deadline and may be well before it. Wait on
	// that clock, so the measured interval exceeds 100ms however long the
	// worker spent preparing the request before the callback started.
	if wait := 180*time.Millisecond - time.Since(enteredAt); wait > 0 {
		time.Sleep(wait)
	}
	release()
	snapshot := waitTelemetry(t, p, "the owner row after the callback returned", func(s telemetrySnapshot) bool { return s.Finished == 1 })
	if snapshot.Active != 0 || len(snapshot.Recent) != 1 {
		t.Fatalf("counters = %+v", snapshot)
	}
	row := snapshot.Recent[0]
	assertTelemetryRowShape(t, row)
	// The caller's deadline ended this turn's own context, so the owner's row
	// reports the timeout the turn actually ended with — but the row measures
	// the owner's work: it covers the held interval and its one send.
	if row.ElapsedMS < 100 {
		t.Fatalf("owner row reports %dms for a callback held past 100ms: %+v", row.ElapsedMS, row)
	}
	if row.Outcome != "timeout" || row.MainCalls != 1 {
		t.Fatalf("owner row = %+v, want one send ended by the deadline", row)
	}
	// The held callback is model time, not worker time: the split must not credit
	// the local kernel with the interval the CPA callback owned.
	if row.ModelMS < 100 {
		t.Fatalf("model_ms = %d for a callback held past 100ms: %+v", row.ModelMS, row)
	}
	if host.sends() != 1 {
		t.Fatalf("one turn sent %d model calls", host.sends())
	}
}

// Measured and unknown cache are different observations. A record that proves
// both halves of an input is a measured pair; a record with no usage is not a
// measured zero, and it must not borrow the neighbour's numbers.
func TestTelemetryCacheMeasuresOnlyConfirmedPairs(t *testing.T) {
	for _, tc := range []struct {
		name     string
		body     string
		measured int
		hits     int64
		misses   int64
	}{
		{
			name:     "measured pair",
			body:     `{"choices":[{"index":0,"message":{"role":"assistant","content":"answer"},"finish_reason":"stop"}],"usage":{"prompt_tokens":900,"prompt_tokens_details":{"cached_tokens":800}}}`,
			measured: 1, hits: 800, misses: 100,
		},
		{
			name:     "no usage",
			body:     `{"choices":[{"index":0,"message":{"role":"assistant","content":"answer"},"finish_reason":"stop"}]}`,
			measured: 0, hits: 0, misses: 0,
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			host := &telemetryHost{response: hostModelResponse{StatusCode: http.StatusOK, Body: []byte(tc.body)}}
			p, _ := newTelemetryPlugin(t, host)
			if _, failure := p.execute(telemetryRequest(chat, telemetryChatBody, false, "cache-session", nil)); failure != nil {
				t.Fatalf("turn = %+v", failure)
			}
			snapshot := readTelemetry(t, p)
			if len(snapshot.Recent) != 1 {
				t.Fatalf("rows = %+v", snapshot.Recent)
			}
			row := snapshot.Recent[0]
			assertTelemetryRowShape(t, row)
			if row.Cache.Measured != tc.measured || row.Cache.Hits != tc.hits || row.Cache.Misses != tc.misses {
				t.Fatalf("cache = %+v, want %d/%d/%d", row.Cache, tc.measured, tc.hits, tc.misses)
			}
			if tc.measured == 0 && row.Cache.Hits != 0 && row.Cache.Misses != 0 {
				t.Fatalf("an unmeasured turn reported a hit rate: %+v", row.Cache)
			}
		})
	}
}

// The published snapshot carries decisions and counts, never the conversation.
// The one identifier it may repeat is the trace id CPA itself supplied.
func TestTelemetryPrivateTextStaysOutOfTheSnapshot(t *testing.T) {
	const (
		canaryPrompt  = "CANARY-PROMPT-7731"
		canarySession = "CANARY-SESSION-9930"
		canaryModel   = "CANARY-ALIAS-4417"
		traceID       = "01234567-89ab-7cde-8f01-23456789abcd"
	)
	host := &telemetryHost{response: hostModelResponse{StatusCode: http.StatusOK, Body: []byte(`{"choices":[{"index":0,"message":{"role":"assistant","content":"answer"},"finish_reason":"stop"}]}`)}}
	p, _ := newTelemetryPlugin(t, host)
	body := `{"model":"` + canaryModel + `","messages":[{"role":"user","content":"` + canaryPrompt + `"}]}`
	request := telemetryRequest(chat, body, false, canarySession, map[string]any{"trace_id": traceID})
	request.Model = canaryModel
	if _, failure := p.execute(request); failure != nil {
		t.Fatalf("turn = %+v", failure)
	}
	snapshot, text := telemetrySnapshotBody(t, p)
	if len(snapshot.Recent) != 1 {
		t.Fatalf("rows = %+v", snapshot.Recent)
	}
	for _, canary := range []string{canaryPrompt, canarySession, canaryModel} {
		if strings.Contains(text, canary) {
			t.Fatalf("%q reached the published snapshot: %s", canary, text)
		}
	}
	if snapshot.Recent[0].TraceID != traceID {
		t.Fatalf("the supplied trace id was not kept: %+v", snapshot.Recent[0])
	}
}

// The window is bounded by the contract, and a restart is a different run. The
// oldest rows fall out of 128 regardless of anything else, and nothing of the
// previous generation survives the reset.
func TestTelemetryWindowIsBoundedAndResetsWithGeneration(t *testing.T) {
	const (
		canaryPrompt  = "CANARY-WINDOW-5566"
		canarySession = "CANARY-WINDOW-SESSION-7788"
	)
	host := &telemetryHost{response: hostModelResponse{StatusCode: http.StatusOK, Body: []byte(`{"choices":[{"index":0,"message":{"role":"assistant","content":"answer"},"finish_reason":"stop"}]}`)}}
	p, _ := newTelemetryPlugin(t, host)
	body := `{"model":"alias-model","messages":[{"role":"user","content":"` + canaryPrompt + `"}]}`
	for range recentTurnLimit + 2 {
		request := telemetryRequest(chat, body, false, canarySession, nil)
		request.Alt = "other"
		if _, failure := p.execute(request); failure == nil {
			t.Fatal("an unsupported turn was accepted")
		}
	}
	snapshot, text := telemetrySnapshotBody(t, p)
	if snapshot.Started != recentTurnLimit+2 || snapshot.Finished != recentTurnLimit+2 {
		t.Fatalf("counters = %+v", snapshot)
	}
	if snapshot.Overwritten != 2 {
		t.Fatalf("overwritten = %d, want 2", snapshot.Overwritten)
	}
	if len(snapshot.Recent) != recentTurnLimit {
		t.Fatalf("window holds %d rows", len(snapshot.Recent))
	}
	if snapshot.Recent[0].Seq != 3 || snapshot.Recent[len(snapshot.Recent)-1].Seq != recentTurnLimit+2 {
		t.Fatalf("window bounds = %d..%d", snapshot.Recent[0].Seq, snapshot.Recent[len(snapshot.Recent)-1].Seq)
	}
	if strings.Contains(text, canaryPrompt) || strings.Contains(text, canarySession) {
		t.Fatalf("private text survived the window: %s", text)
	}

	reset, resetText := telemetrySnapshotBody(t, newGenerationPlugin(t, host))
	if reset.Generation == snapshot.Generation {
		t.Fatalf("a new generation kept the old run id %q", reset.Generation)
	}
	if !incidentGenerationPattern.MatchString(reset.Generation) {
		t.Fatalf("generation = %q", reset.Generation)
	}
	if reset.Started != 0 || reset.Finished != 0 || reset.Active != 0 || reset.Overwritten != 0 || len(reset.Recent) != 0 {
		t.Fatalf("a new generation inherited counters: %+v", reset)
	}
	if reset.Routes.Claimed != 0 || reset.Routes.Bypassed != 0 {
		t.Fatalf("a new generation inherited route counters: %+v", reset.Routes)
	}
	if strings.Contains(resetText, canaryPrompt) || strings.Contains(resetText, canarySession) {
		t.Fatalf("private text crossed the generation boundary: %s", resetText)
	}
}

// newGenerationPlugin is the same constructor the lifecycle uses when a
// reconfigured plugin resumes, so a test can compare two runs.
func newGenerationPlugin(t *testing.T, host *telemetryHost) *plugin {
	t.Helper()
	p := newPlugin(host.call)
	t.Cleanup(p.shutdown)
	p.startEngine = func(context.Context, context.Context) (engine, error) {
		return lifecycleWorker(t, lifecycleProjection), nil
	}
	return p
}

// The telemetry read is an observation: it starts no worker, sends no call and
// leaves the counters exactly where the turns put them.
func TestTelemetryReadIsSideEffectFree(t *testing.T) {
	host := &telemetryHost{response: hostModelResponse{StatusCode: http.StatusOK, Body: []byte(`{"choices":[{"index":0,"message":{"role":"assistant","content":"answer"},"finish_reason":"stop"}]}`)}}
	p, starts := newTelemetryPlugin(t, host)
	if _, failure := p.execute(telemetryRequest(chat, telemetryChatBody, false, "read-session", nil)); failure != nil {
		t.Fatalf("turn = %+v", failure)
	}
	before := readTelemetry(t, p)
	after := readTelemetry(t, p)
	if before.Started != after.Started || before.Finished != after.Finished || before.Generation != after.Generation {
		t.Fatalf("a read moved the counters: %+v -> %+v", before, after)
	}
	if before.Routes.Claimed != after.Routes.Claimed || before.Routes.Bypassed != after.Routes.Bypassed {
		t.Fatalf("a read moved the route counters: %+v -> %+v", before.Routes, after.Routes)
	}
	if starts.Load() != 1 || host.sends() != 1 {
		t.Fatalf("reads started the engine (%d) or sent calls (%d)", starts.Load(), host.sends())
	}
}

// The ticket release runs on the plugin's lifetime because the caller may be
// gone by then, but the worker time it spends belongs to this turn. It must
// therefore carry the turn's trace: without it the interval lands in elapsed
// time only, and the in-flight stage falls back to the generic "working".
// The caller is canceled from inside the held release, so the cancellation is
// observed at that stage and not by a clock.
func TestTelemetryDetachedTicketReleaseIsTimedOnItsTurn(t *testing.T) {
	gate := make(chan struct{})
	entered := make(chan struct{})
	release := sync.OnceFunc(func() { close(gate) })
	defer release()
	host := &telemetryHost{}
	p := newPlugin(host.call)
	t.Cleanup(p.shutdown)
	p.startEngine = func(context.Context, context.Context) (engine, error) {
		return lifecycleWorker(t, func(op string, _ map[string]json.RawMessage) (any, string) {
			switch op {
			case "prepare":
				// The transport cannot carry this projection, so the turn ends
				// before the model call and the reserved ticket must be released.
				return map[string]any{
					"body":              json.RawMessage(`{"model":"alias-model","messages":[{"role":"user","content":"next"}],"stream":"yes"}`),
					"firstReplayTicket": "one",
				}, ""
			case "releaseReplay":
				close(entered)
				<-gate
			}
			return nil, ""
		}), nil
	}

	req := telemetryRequest(chat, telemetryChatBody, false, "detached-release", nil)
	tr := p.telemetry.begin(&req)
	ctx, cancel := context.WithCancel(context.WithValue(p.ctx, traceContextKey{}, tr))
	defer cancel()
	session, groups := requestSession(req.Model, req.SourceFormat, req.Headers, req.Metadata, req.Payload)
	turn := kernelTurn{p: p, req: req, session: session, groups: groups, client: toolNames(req.Payload), original: req.Payload}

	done := make(chan *rpcError, 1)
	go func() {
		_, failure := turn.run(ctx, nil)
		done <- failure
	}()
	select {
	case <-entered:
	case <-time.After(5 * time.Second):
		t.Fatal("the ticket release never reached the worker")
	}
	enteredAt := time.Now()
	// The caller is gone while the release is still inside the worker, which is
	// exactly why the release cannot inherit the caller's cancellation.
	cancel()
	select {
	case failure := <-done:
		t.Fatalf("the release inherited the caller's cancellation: %+v", failure)
	default:
	}
	held := readTelemetry(t, p)
	if held.Started != 1 || held.Finished != 0 || held.Active != 1 || len(held.Recent) != 0 {
		t.Fatalf("the detached release published its turn early: %+v", held)
	}
	if len(held.InFlight) != 1 || held.InFlight[0].Stage != "worker" {
		t.Errorf("in-flight stage = %+v, want the worker stage of the detached release", held.InFlight)
	}

	if wait := 120*time.Millisecond - time.Since(enteredAt); wait > 0 {
		time.Sleep(wait)
	}
	release()
	failure := <-done
	if failure == nil || failure.Code != "invalid_projection" {
		t.Fatalf("the held turn = %+v", failure)
	}
	p.telemetry.finish(tr, failure)
	snapshot := waitTelemetry(t, p, "the turn row after the release returned", func(s telemetrySnapshot) bool { return s.Finished == 1 })
	if snapshot.Active != 0 || len(snapshot.Recent) != 1 {
		t.Fatalf("counters = %+v", snapshot)
	}
	row := snapshot.Recent[0]
	assertTelemetryRowShape(t, row)
	// The interval the release spent in the worker is worker time even though it
	// outlived the caller; without the trace it counted only as elapsed time.
	if row.WorkerMS < 100 {
		t.Fatalf("worker_ms = %d for a release held 120ms: %+v", row.WorkerMS, row)
	}
	if row.MainCalls != 0 || host.sends() != 0 {
		t.Fatalf("a turn that never reached the model claimed sends: %+v", row)
	}
}

// The same rule holds for the first-replay usage report: it is detached from the
// caller's cancellation, and it is still this turn's worker work. The caller is
// canceled at the model stage, so the report starts into an already-canceled
// turn and its own hold is what the worker time is measured over.
func TestTelemetryDetachedFirstReplayReportIsTimedOnItsTurn(t *testing.T) {
	modelGate := make(chan struct{})
	cacheGate := make(chan struct{})
	modelEntered := make(chan struct{})
	cacheEntered := make(chan struct{})
	var once sync.Once
	releaseModel := sync.OnceFunc(func() { close(modelGate) })
	releaseCache := sync.OnceFunc(func() { close(cacheGate) })
	defer releaseModel()
	defer releaseCache()

	p := newPlugin(func(method string, _ any, _ any) *rpcError {
		if method == hostModelExecute {
			once.Do(func() { close(modelEntered) })
			<-modelGate
			return &rpcError{Code: "host_model_response", Message: "provider refused", HTTPStatus: http.StatusBadGateway}
		}
		return nil
	})
	t.Cleanup(p.shutdown)
	p.startEngine = func(context.Context, context.Context) (engine, error) {
		return lifecycleWorker(t, func(op string, _ map[string]json.RawMessage) (any, string) {
			switch op {
			case "prepare":
				return map[string]any{
					"body":              json.RawMessage(`{"model":"alias-model","messages":[{"role":"user","content":"next"}],"stream":false}`),
					"projection":        "b1",
					"firstReplayTicket": "one",
				}, ""
			case "cache":
				close(cacheEntered)
				<-cacheGate
			}
			return nil, ""
		}), nil
	}

	req := telemetryRequest(chat, telemetryChatBody, false, "detached-cache", nil)
	tr := p.telemetry.begin(&req)
	ctx, cancel := context.WithCancel(context.WithValue(p.ctx, traceContextKey{}, tr))
	defer cancel()
	session, groups := requestSession(req.Model, req.SourceFormat, req.Headers, req.Metadata, req.Payload)
	turn := kernelTurn{p: p, req: req, session: session, groups: groups, client: toolNames(req.Payload), original: req.Payload}

	done := make(chan *rpcError, 1)
	go func() {
		_, failure := turn.run(ctx, nil)
		done <- failure
	}()
	select {
	case <-modelEntered:
	case <-time.After(5 * time.Second):
		t.Fatal("the model call was never sent")
	}
	// The caller is gone before the report exists, so a report that inherited
	// this cancellation could never reach the worker at all.
	cancel()
	releaseModel()
	select {
	case <-cacheEntered:
	case <-time.After(5 * time.Second):
		t.Fatal("the first-replay report never reached the worker")
	}
	enteredAt := time.Now()
	held := readTelemetry(t, p)
	if held.Started != 1 || held.Finished != 0 || held.Active != 1 || len(held.Recent) != 0 {
		t.Fatalf("the detached report published its turn early: %+v", held)
	}
	if len(held.InFlight) != 1 || held.InFlight[0].Stage != "worker" {
		t.Errorf("in-flight stage = %+v, want the worker stage of the detached report", held.InFlight)
	}

	if wait := 120*time.Millisecond - time.Since(enteredAt); wait > 0 {
		time.Sleep(wait)
	}
	releaseCache()
	failure := <-done
	if failure == nil || failure.Code != "turn_canceled" {
		t.Fatalf("the canceled turn = %+v", failure)
	}
	p.telemetry.finish(tr, failure)
	snapshot := waitTelemetry(t, p, "the turn row after the report returned", func(s telemetrySnapshot) bool { return s.Finished == 1 })
	row := snapshot.Recent[0]
	assertTelemetryRowShape(t, row)
	if row.WorkerMS < 100 {
		t.Fatalf("worker_ms = %d for a report held 120ms after the caller was canceled: %+v", row.WorkerMS, row)
	}
	if row.MainCalls != 1 {
		t.Fatalf("the row lost the one main send: %+v", row)
	}
}

// Detached does not mean unbounded: the report borrows the plugin's lifetime,
// so a report that starts after the plugin is torn down must not reach the
// worker at all. The same construction before teardown still reports.
func TestTelemetryDetachedReportHonoursPluginLifetime(t *testing.T) {
	for _, tornDown := range []bool{false, true} {
		var cacheCalls atomic.Int32
		p := newPlugin(func(string, any, any) *rpcError { return nil })
		p.startEngine = func(context.Context, context.Context) (engine, error) {
			return lifecycleWorker(t, func(op string, _ map[string]json.RawMessage) (any, string) {
				if op == "cache" {
					cacheCalls.Add(1)
				}
				return nil, ""
			}), nil
		}
		tr := p.telemetry.begin(&executorRequest{Format: chat})
		ctx, cancel := context.WithCancel(context.WithValue(context.Background(), traceContextKey{}, tr))
		_, settle := p.cacheObserved(ctx, strings.Repeat("a", 64), chat, "turn", "", &firstReplayReceipt{Ticket: "one"}, nil, func(string, any, any) *rpcError { return nil })
		if tornDown {
			p.cancel()
		}
		settle(true)
		// The request context is still live in both runs, so only the plugin's
		// own lifetime can stop the report.
		if err := ctx.Err(); err != nil {
			t.Fatalf("torn down=%v: the request context was cancelled by the test: %v", tornDown, err)
		}
		cancel()
		p.shutdown()
		want := int32(1)
		if tornDown {
			want = 0
		}
		if got := cacheCalls.Load(); got != want {
			t.Fatalf("torn down=%v: cache report calls = %d, want %d", tornDown, got, want)
		}
	}
}
