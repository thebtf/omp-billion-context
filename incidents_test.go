package main

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/url"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"testing"
	"time"
)

// Incident receipts are observed only at the two public boundaries: the
// executor entry a CPA request reaches and the management route an operator
// reads. These tests never touch a field of the window itself, so what is
// checked is the JSON a collector and an operator actually see.

const incidentWindowSize = 128

var (
	incidentRefPattern        = regexp.MustCompile(`\[bili:([0-9a-f]{32}):([0-9]+)\]`)
	incidentGenerationPattern = regexp.MustCompile(`^[0-9a-f]{32}$`)
)

// The contract's own field set. An extra field is not cosmetic: the collector
// stores what it recognises, so a field the contract does not promise is one
// nobody agreed to publish.
var (
	incidentSnapshotFields = []string{"schema", "generation", "started_at", "oldest_seq", "newest_seq", "overwritten", "events"}
	incidentEventFields    = []string{"seq", "incident_seq", "at", "protocol", "stream", "operation", "reason", "outcome", "model_callbacks", "elapsed_ms", "trace_id"}
)

type incidentSnapshot struct {
	Schema      int                   `json:"schema"`
	Generation  string                `json:"generation"`
	StartedAt   string                `json:"started_at"`
	OldestSeq   int                   `json:"oldest_seq"`
	NewestSeq   int                   `json:"newest_seq"`
	Overwritten int                   `json:"overwritten"`
	Events      []incidentSnapshotRow `json:"events"`
}

type incidentSnapshotRow struct {
	Seq       int     `json:"seq"`
	Incident  int     `json:"incident_seq"`
	At        string  `json:"at"`
	Protocol  string  `json:"protocol"`
	Stream    bool    `json:"stream"`
	Operation string  `json:"operation"`
	Reason    string  `json:"reason"`
	Outcome   string  `json:"outcome"`
	Callbacks int     `json:"model_callbacks"`
	Trace     *string `json:"trace_id"`
}

// incidentStartup wraps a store refusal in the startup stage the runtime uses,
// so the executor takes the branch a real failed claim takes.
func incidentStartup(cause error) error {
	return &engineStartupError{stage: "storage", cause: cause}
}

// incidentErrno finds the code this platform maps to a contract reason by
// asking the production classifier, so the test names a reason and never a
// number that belongs to another OS.
func incidentErrno(reason string) (syscall.Errno, bool) {
	for value := 1; value <= 2000; value++ {
		if errno := syscall.Errno(value); storageReason(errno) == reason {
			return errno, true
		}
	}
	return 0, false
}

func incidentReasonErrno(t *testing.T, reason string) syscall.Errno {
	t.Helper()
	errno, ok := incidentErrno(reason)
	if !ok {
		t.Skipf("this platform has no error code for the %q reason", reason)
	}
	return errno
}

// newIncidentPlugin builds one plugin whose engine never becomes usable, so
// every executor call reaches the storage branch with the refusal the test
// names. A before hook can hold the host callback, which is how a pending or
// dispatching transition is observed while it is still current.
func newIncidentPlugin(t *testing.T, host *degradedHost, before func(hostModelRequest)) (*plugin, *atomic.Int32) {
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
	base := host.call
	call := base
	if before != nil {
		call = func(method string, payload, into any) *rpcError {
			if method == hostModelExecute || method == hostModelExecuteStream {
				if request, ok := payload.(hostModelRequest); ok {
					before(request)
				}
			}
			return base(method, payload, into)
		}
	}
	p := newPlugin(call)
	t.Cleanup(p.shutdown)
	starts := &atomic.Int32{}
	p.startEngine = func(context.Context, context.Context) (engine, error) {
		starts.Add(1)
		return engine{}, host.startup()
	}
	return p, starts
}

// executeIncidentTurn sends one request through the executor entry and waits
// for an admitted stream to finish, so a snapshot read after it is stable.
func executeIncidentTurn(t *testing.T, p *plugin, host *degradedHost, req executorRequest) (any, *rpcError) {
	t.Helper()
	result, failure := p.execute(req)
	if req.Stream && failure == nil {
		waitClosed(t, host.clientOff, "the client stream")
		lifecycleStreamsDone(t, p)
	}
	return result, failure
}

func incidentRequest(format protocol, body string, stream bool, metadata map[string]any) executorRequest {
	fields := map[string]any{"caller_scope": "incident-scope", "request_path": paths[format]}
	for key, value := range metadata {
		fields[key] = value
	}
	return executorRequest{
		Model:           "alias-model",
		SourceFormat:    format,
		Format:          format,
		Stream:          stream,
		Headers:         http.Header{"X-Session-Id": {"incident-session"}},
		Query:           url.Values{"trace": {"incident"}},
		Metadata:        fields,
		OriginalRequest: []byte(body),
		Payload:         []byte(body),
		StreamID:        "client-stream",
		HostCallbackID:  "turn-incident",
	}
}

// incidentUnsafeBody is a supported envelope the degraded relay must refuse:
// six plain messages are outside the five-message window, so a full store is
// reported instead of spending a model call.
func incidentUnsafeBody(format protocol) string {
	chat := `{"role":"user","content":"a"},{"role":"assistant","content":"b"},{"role":"user","content":"c"},{"role":"assistant","content":"d"},{"role":"user","content":"e"},{"role":"assistant","content":"f"}`
	if format == responses {
		responses := `{"type":"message","role":"user","content":"a"},{"type":"message","role":"assistant","content":"b"},{"type":"message","role":"user","content":"c"},{"type":"message","role":"assistant","content":"d"},{"type":"message","role":"user","content":"e"},{"type":"message","role":"assistant","content":"f"}`
		return `{"model":"alias-model","prompt_cache_key":"conv-1","input":[` + responses + `]}`
	}
	return `{"model":"alias-model","prompt_cache_key":"conv-1","messages":[` + chat + `]}`
}

// incidentSnapshotBody reads the read-only management resource and returns the
// decoded snapshot together with its raw object, so a test can check both the
// values and the exact field set.
func incidentSnapshotBody(t *testing.T, p *plugin) (incidentSnapshot, map[string]json.RawMessage) {
	t.Helper()
	raw, err := json.Marshal(managementRequest{Method: http.MethodGet, Path: "/v0/management" + webUIRoute, Query: url.Values{"target": {"/diagnostics"}}})
	if err != nil {
		t.Fatal(err)
	}
	response := p.handleManagement(raw)
	if response.StatusCode != http.StatusOK {
		t.Fatalf("diagnostics status = %d body=%s", response.StatusCode, response.Body)
	}
	var snapshot incidentSnapshot
	if err := json.Unmarshal(response.Body, &snapshot); err != nil {
		t.Fatalf("diagnostics body is not a snapshot: %v (%s)", err, response.Body)
	}
	var fields map[string]json.RawMessage
	if err := json.Unmarshal(response.Body, &fields); err != nil {
		t.Fatalf("diagnostics body is not an object: %v (%s)", err, response.Body)
	}
	return snapshot, fields
}

func readIncidentSnapshot(t *testing.T, p *plugin) incidentSnapshot {
	t.Helper()
	snapshot, _ := incidentSnapshotBody(t, p)
	return snapshot
}

// incidentRef reads the stable reference the contract puts into a refused
// error. A message without exactly one reference cannot name its own record.
func incidentRef(t *testing.T, message string) (string, int) {
	t.Helper()
	matches := incidentRefPattern.FindAllStringSubmatch(message, -1)
	if len(matches) != 1 {
		t.Fatalf("error carries %d incident references, want 1: %q", len(matches), message)
	}
	seq, err := strconv.Atoi(matches[0][2])
	if err != nil {
		t.Fatalf("reference sequence is not a number: %q", message)
	}
	return matches[0][1], seq
}

func assertIncidentStamp(t *testing.T, value, what string) {
	t.Helper()
	parsed, err := time.Parse(time.RFC3339Nano, value)
	if err != nil || !strings.HasSuffix(value, "Z") || parsed.Location() != time.UTC {
		t.Fatalf("%s = %q, want UTC RFC3339", what, value)
	}
}

func incidentProtocol(format protocol) string {
	switch format {
	case chat:
		return "chat"
	case claude:
		return "messages"
	case responses:
		return "responses"
	default:
		return "unknown"
	}
}

// TestIncidentSnapshotStartsEmpty proves a fresh generation answers zeros and
// an empty array, not null and not an error, and that reading it does not
// start the worker or call the model.
func TestIncidentSnapshotStartsEmpty(t *testing.T) {
	host := &degradedHost{}
	p, starts := newIncidentPlugin(t, host, nil)
	snapshot, fields := incidentSnapshotBody(t, p)
	if snapshot.Schema != 1 || !incidentGenerationPattern.MatchString(snapshot.Generation) {
		t.Fatalf("snapshot identity = %+v", snapshot)
	}
	if snapshot.StartedAt == "" || snapshot.OldestSeq != 0 || snapshot.NewestSeq != 0 || snapshot.Overwritten != 0 {
		t.Fatalf("a fresh generation reported a window: %+v", snapshot)
	}
	if snapshot.Events == nil || len(snapshot.Events) != 0 {
		t.Fatalf("events = %v, want an empty array", fields["events"])
	}
	if string(fields["events"]) != "[]" {
		t.Fatalf("events = %s, want []", fields["events"])
	}
	assertIncidentStamp(t, snapshot.StartedAt, "started_at")
	if starts.Load() != 0 || len(host.recorded()) != 0 {
		t.Fatalf("reading diagnostics started the engine %d times and called %v", starts.Load(), host.recorded())
	}
	again := readIncidentSnapshot(t, p)
	if again.Generation != snapshot.Generation || again.NewestSeq != 0 {
		t.Fatalf("a second read changed the generation: %+v", again)
	}
}

// TestIncidentRefusedReceiptNamesItsOperationAndReason proves the receipt is
// built from the refusal the runtime actually produced, one row per execution,
// and that the error keeps its class, its status and its own reference.
func TestIncidentRefusedReceiptNamesItsOperationAndReason(t *testing.T) {
	for _, tc := range []struct {
		name      string
		startup   func(*testing.T) error
		operation string
		reason    string
	}{
		{
			name: "full write probe",
			startup: func(t *testing.T) error {
				return incidentStartup(storageOperation("write_probe", storageFullErrno(), true))
			},
			operation: "write_probe",
			reason:    "full",
		},
		{
			name:      "full class without a named operation",
			startup:   func(*testing.T) error { return sessionStoreFullStartup() },
			operation: "unknown",
			reason:    "full",
		},
		{
			name: "held lease",
			startup: func(*testing.T) error {
				return incidentStartup(&sessionStoreError{operation: "wait_lease", class: errSessionStoreBusy, why: "held by another writer"})
			},
			operation: "wait_lease",
			reason:    "busy",
		},
		{
			name: "denied lease",
			startup: func(t *testing.T) error {
				return incidentStartup(storageOperation("open_lease", incidentReasonErrno(t, "denied"), false))
			},
			operation: "open_lease",
			reason:    "denied",
		},
		{
			name: "denied class without an errno",
			startup: func(*testing.T) error {
				return incidentStartup(&sessionStoreError{operation: "mkdir_sessions", class: errSessionStoreDenied, why: "denied"})
			},
			operation: "mkdir_sessions",
			reason:    "denied",
		},
		{
			name: "read only volume",
			startup: func(t *testing.T) error {
				return incidentStartup(storageOperation("create_probe", incidentReasonErrno(t, "readonly"), true))
			},
			operation: "create_probe",
			reason:    "readonly",
		},
		{
			name: "quota",
			startup: func(t *testing.T) error {
				return incidentStartup(storageOperation("write_probe", incidentReasonErrno(t, "quota"), true))
			},
			operation: "write_probe",
			reason:    "quota",
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			host := &degradedHost{startup: func() error { return tc.startup(t) }}
			p, starts := newIncidentPlugin(t, host, nil)
			body := incidentUnsafeBody(chat)
			result, failure := executeIncidentTurn(t, p, host, incidentRequest(chat, body, false, nil))
			if result != nil || failure == nil || failure.Code != "engine_unavailable" || failure.HTTPStatus != http.StatusServiceUnavailable {
				t.Fatalf("result = %#v, failure = %+v", result, failure)
			}
			if starts.Load() != 1 {
				t.Fatalf("engine startups = %d, want 1", starts.Load())
			}
			if host.executed.Load() != 0 || len(host.recorded()) != 0 {
				t.Fatalf("a refused turn dispatched: calls = %d, callbacks = %v", host.executed.Load(), host.recorded())
			}
			snapshot := readIncidentSnapshot(t, p)
			if len(snapshot.Events) != 1 {
				t.Fatalf("events = %+v, want one refusal", snapshot.Events)
			}
			event := snapshot.Events[0]
			if event.Seq != 1 || event.Incident != 1 {
				t.Fatalf("a first refusal took sequence %d of incident %d", event.Seq, event.Incident)
			}
			if event.Outcome != "refused" || event.Callbacks != 0 {
				t.Fatalf("refusal outcome = %q with %d callbacks", event.Outcome, event.Callbacks)
			}
			if event.Operation != tc.operation || event.Reason != tc.reason {
				t.Fatalf("operation/reason = %q/%q, want %q/%q", event.Operation, event.Reason, tc.operation, tc.reason)
			}
			if event.Protocol != "chat" || event.Stream {
				t.Fatalf("receipt lost the request shape: %+v", event)
			}
			assertIncidentStamp(t, event.At, "at")
			generation, seq := incidentRef(t, failure.Message)
			if generation != snapshot.Generation || seq != event.Incident {
				t.Fatalf("reference %s:%d does not name the recorded refusal %s:%d", generation, seq, snapshot.Generation, event.Incident)
			}
		})
	}
}

// TestIncidentDegradedTurnRecordsItsTransitions proves a successful degraded
// relay is one model call, and that its receipt says so instead of implying a
// provider acceptance or a client delivery.
func TestIncidentDegradedTurnRecordsItsTransitions(t *testing.T) {
	for _, fixture := range degradedFixtures() {
		fixture := fixture
		t.Run(string(fixture.format)+"/json", func(t *testing.T) {
			body := degradedBody(fixture.fields, false)
			host := &degradedHost{response: hostModelResponse{StatusCode: http.StatusOK, Body: []byte(fixture.answer)}}
			p, starts := newIncidentPlugin(t, host, nil)
			result, failure := executeIncidentTurn(t, p, host, incidentRequest(fixture.format, body, false, nil))
			if failure != nil {
				t.Fatalf("a small plain turn was refused: %+v", failure)
			}
			if _, ok := result.(executorResponse); !ok {
				t.Fatalf("response = %#v", result)
			}
			if starts.Load() != 1 || host.executed.Load() != 1 {
				t.Fatalf("engine startups = %d, model calls = %d, want one and one", starts.Load(), host.executed.Load())
			}
			snapshot := readIncidentSnapshot(t, p)
			if len(snapshot.Events) != 3 {
				t.Fatalf("events = %+v, want pending, dispatching and one terminal row", snapshot.Events)
			}
			incident := snapshot.Events[0].Incident
			for index, want := range []struct {
				outcome string
				calls   int
			}{{"pending", 0}, {"dispatching", 1}, {"relayed", 1}} {
				event := snapshot.Events[index]
				if event.Incident != incident || event.Seq != index+1 {
					t.Fatalf("transition %d is not part of one incident: %+v", index, event)
				}
				if event.Outcome != want.outcome || event.Callbacks != want.calls {
					t.Fatalf("transition %d = %q/%d, want %q/%d", index, event.Outcome, event.Callbacks, want.outcome, want.calls)
				}
				if event.Operation != "unknown" || event.Reason != "full" {
					t.Fatalf("transition %d lost the refusal: %+v", index, event)
				}
				if event.Protocol != incidentProtocol(fixture.format) {
					t.Fatalf("transition %d protocol = %q", index, event.Protocol)
				}
			}
			if snapshot.NewestSeq != 3 || snapshot.OldestSeq != 1 || snapshot.Overwritten != 0 {
				t.Fatalf("window bounds = %+v", snapshot)
			}
		})
	}
}

// TestIncidentHeldCallbackIsVisibleWhileItRuns proves a call that has entered
// the host callback is readable as dispatching before it returns, with the
// callback counted once, and that the terminal row follows the same incident.
func TestIncidentHeldCallbackIsVisibleWhileItRuns(t *testing.T) {
	body := degradedBody(`"model":"alias-model",`+degradedChatMessages, false)
	host := &degradedHost{response: hostModelResponse{StatusCode: http.StatusOK, Body: []byte(`{"choices":[{"index":0,"message":{"role":"assistant","content":"answer"},"finish_reason":"stop"}]}`)}}
	entered := make(chan struct{}, 1)
	release := make(chan struct{})
	unblock := sync.OnceFunc(func() { close(release) })
	defer unblock()
	p, starts := newIncidentPlugin(t, host, func(hostModelRequest) {
		entered <- struct{}{}
		<-release
	})
	done := make(chan struct{})
	var result any
	var failure *rpcError
	go func() {
		defer close(done)
		result, failure = p.execute(incidentRequest(chat, body, false, nil))
	}()
	select {
	case <-entered:
	case <-time.After(5 * time.Second):
		t.Fatal("the model callback was never entered")
	}
	held := readIncidentSnapshot(t, p)
	if len(held.Events) != 2 {
		t.Fatalf("events while the callback is held = %+v, want pending and dispatching", held.Events)
	}
	if held.Events[0].Outcome != "pending" || held.Events[0].Callbacks != 0 {
		t.Fatalf("first transition = %+v", held.Events[0])
	}
	if held.Events[1].Outcome != "dispatching" || held.Events[1].Callbacks != 1 {
		t.Fatalf("a held callback is not visible as dispatching: %+v", held.Events[1])
	}
	if held.Events[0].Incident != held.Events[1].Incident {
		t.Fatalf("transitions of one execution disagree on the incident: %+v", held.Events)
	}
	unblock()
	select {
	case <-done:
	case <-time.After(5 * time.Second):
		t.Fatal("the held turn did not finish")
	}
	if failure != nil || result == nil {
		t.Fatalf("result = %#v, failure = %+v", result, failure)
	}
	if starts.Load() != 1 || host.executed.Load() != 1 {
		t.Fatalf("engine startups = %d, model calls = %d, want one and one", starts.Load(), host.executed.Load())
	}
	final := readIncidentSnapshot(t, p)
	if len(final.Events) != 3 || final.Events[2].Outcome != "relayed" || final.Events[2].Callbacks != 1 {
		t.Fatalf("terminal row = %+v", final.Events)
	}
	if final.Events[2].Incident != held.Events[0].Incident {
		t.Fatalf("the terminal row names another incident: %+v", final.Events)
	}
}

// TestIncidentOverlappingRefusalsKeepTheirOwnReference proves two executions
// that fail at the same time each get their own row and their own reference,
// and that neither error points at the other's record.
func TestIncidentOverlappingRefusalsKeepTheirOwnReference(t *testing.T) {
	for round := range 4 {
		host := &degradedHost{}
		p, _ := newIncidentPlugin(t, host, nil)
		type outcome struct {
			format  protocol
			message string
		}
		results := make(chan outcome, 2)
		for _, format := range []protocol{chat, responses} {
			format := format
			go func() {
				request := incidentRequest(format, incidentUnsafeBody(format), false, nil)
				request.Headers = http.Header{"X-Session-Id": {"overlap-" + string(format) + "-" + strconv.Itoa(round)}}
				_, failure := p.execute(request)
				if failure == nil {
					results <- outcome{format: format}
					return
				}
				results <- outcome{format: format, message: failure.Message}
			}()
		}
		refs := make(map[protocol]int, 2)
		generations := make(map[protocol]string, 2)
		for range 2 {
			got := <-results
			if got.message == "" {
				t.Fatalf("%s refusal returned no error", got.format)
			}
			generation, seq := incidentRef(t, got.message)
			refs[got.format] = seq
			generations[got.format] = generation
		}
		snapshot := readIncidentSnapshot(t, p)
		if len(snapshot.Events) != 2 {
			t.Fatalf("events = %+v, want one row per execution", snapshot.Events)
		}
		claimed := make(map[int]bool, 2)
		for format, seq := range refs {
			if generations[format] != snapshot.Generation {
				t.Fatalf("%s reference names generation %s, snapshot is %s", format, generations[format], snapshot.Generation)
			}
			if claimed[seq] {
				t.Fatalf("two executions share one reference: %d", seq)
			}
			claimed[seq] = true
			matched := false
			for _, event := range snapshot.Events {
				if event.Incident != seq {
					continue
				}
				matched = true
				if event.Seq != seq || event.Outcome != "refused" || event.Callbacks != 0 || event.Protocol != incidentProtocol(format) {
					t.Fatalf("%s reference %d names %+v", format, seq, event)
				}
			}
			if !matched {
				t.Fatalf("%s reference %d names no recorded row", format, seq)
			}
		}
	}
}

// TestIncidentSnapshotCarriesOnlyContractFields pins the published shape. The
// collector stores what it recognises, so a field nobody agreed to publish is
// a contract change and has to be made deliberately.
func TestIncidentSnapshotCarriesOnlyContractFields(t *testing.T) {
	host := &degradedHost{}
	p, _ := newIncidentPlugin(t, host, nil)
	body := incidentUnsafeBody(chat)
	if _, failure := executeIncidentTurn(t, p, host, incidentRequest(chat, body, false, nil)); failure == nil {
		t.Fatal("the unsafe body was relayed")
	}
	_, fields := incidentSnapshotBody(t, p)
	allowed := make(map[string]bool, len(incidentSnapshotFields))
	for _, name := range incidentSnapshotFields {
		allowed[name] = true
	}
	for name := range fields {
		if !allowed[name] {
			t.Fatalf("snapshot publishes %q, which the contract does not name", name)
		}
	}
	for _, name := range incidentSnapshotFields {
		if _, ok := fields[name]; !ok {
			t.Fatalf("snapshot omits %q", name)
		}
	}
	var events []map[string]json.RawMessage
	if err := json.Unmarshal(fields["events"], &events); err != nil || len(events) != 1 {
		t.Fatalf("events = %s", fields["events"])
	}
	eventAllowed := make(map[string]bool, len(incidentEventFields))
	for _, name := range incidentEventFields {
		eventAllowed[name] = true
	}
	for name := range events[0] {
		if !eventAllowed[name] {
			t.Fatalf("event publishes %q, which the contract does not name", name)
		}
	}
	for _, name := range []string{"seq", "incident_seq", "at", "protocol", "stream", "operation", "reason", "outcome", "model_callbacks"} {
		if _, ok := events[0][name]; !ok {
			t.Fatalf("event omits %q", name)
		}
	}
	var callbacks int
	if err := json.Unmarshal(events[0]["model_callbacks"], &callbacks); err != nil || callbacks != 0 {
		t.Fatalf("model_callbacks = %s", events[0]["model_callbacks"])
	}
}

// TestIncidentWindowIsBounded proves the window keeps the newest rows, reports
// the gap it dropped instead of pretending the window is the history, and never
// reorders what it keeps.
func TestIncidentWindowIsBounded(t *testing.T) {
	const total = incidentWindowSize + 12
	host := &degradedHost{}
	p, _ := newIncidentPlugin(t, host, nil)
	body := incidentUnsafeBody(chat)
	for index := range total {
		request := incidentRequest(chat, body, false, nil)
		request.Headers = http.Header{"X-Session-Id": {"bounded-" + strconv.Itoa(index)}}
		if _, failure := p.execute(request); failure == nil {
			t.Fatalf("turn %d was relayed", index)
		}
	}
	snapshot := readIncidentSnapshot(t, p)
	if snapshot.NewestSeq != total || snapshot.Overwritten != total-incidentWindowSize {
		t.Fatalf("window bounds = newest %d, overwritten %d", snapshot.NewestSeq, snapshot.Overwritten)
	}
	if len(snapshot.Events) != incidentWindowSize || snapshot.OldestSeq != total-incidentWindowSize+1 {
		t.Fatalf("window holds %d rows from %d", len(snapshot.Events), snapshot.OldestSeq)
	}
	for index, event := range snapshot.Events {
		if event.Seq != snapshot.OldestSeq+index {
			t.Fatalf("row %d has sequence %d", index, event.Seq)
		}
		if event.Incident != event.Seq || event.Outcome != "refused" {
			t.Fatalf("row %d = %+v", index, event)
		}
	}
}

// TestIncidentSnapshotHidesCallerMaterial proves nothing the caller controls
// reaches the published window: no body text, header, query, scope, callback id
// or a trace id that is not the canonical lowercase UUIDv7.
func TestIncidentSnapshotHidesCallerMaterial(t *testing.T) {
	const (
		bodyCanary     = "CANARY-BODY-TEXT"
		headerCanary   = "CANARY-SESSION-HEADER"
		queryCanary    = "CANARY-QUERY-VALUE"
		callbackCanary = "CANARY-CALLBACK-ID"
		scopeCanary    = "CANARY-CALLER-SCOPE"
		traceCanary    = "CANARY-TRACE-ID"
	)
	for _, tc := range []struct {
		name    string
		trace   any
		want    string
		present bool
	}{
		{name: "no trace", trace: nil},
		{name: "invalid trace", trace: traceCanary},
		{name: "uuid version four", trace: "0190f5a1-2b3c-4d4e-8f01-23456789abcd"},
		{name: "uppercase uuid v7", trace: "0190F5A1-2B3C-7D4E-8F01-23456789ABCD"},
		{name: "trailing text", trace: "0190f5a1-2b3c-7d4e-8f01-23456789abcd "},
		{name: "canonical uuid v7", trace: "0190f5a1-2b3c-7d4e-8f01-23456789abcd", want: "0190f5a1-2b3c-7d4e-8f01-23456789abcd", present: true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			host := &degradedHost{}
			p, _ := newIncidentPlugin(t, host, nil)
			body := `{"model":"alias-model","prompt_cache_key":"conv-1","messages":[{"role":"user","content":"` + bodyCanary + `"},{"role":"assistant","content":"b"},{"role":"user","content":"c"},{"role":"assistant","content":"d"},{"role":"user","content":"e"},{"role":"assistant","content":"f"}]}`
			request := incidentRequest(chat, body, false, map[string]any{"caller_scope": scopeCanary})
			if tc.trace != nil {
				request.Metadata["trace_id"] = tc.trace
			}
			request.Headers = http.Header{"X-Session-Id": {headerCanary}, "Authorization": {"Bearer " + headerCanary}}
			request.Query = url.Values{"trace": {queryCanary}}
			request.HostCallbackID = callbackCanary
			if _, failure := executeIncidentTurn(t, p, host, request); failure == nil {
				t.Fatal("the unsafe body was relayed")
			}
			snapshot, fields := incidentSnapshotBody(t, p)
			raw := string(fields["events"])
			for _, canary := range []string{bodyCanary, headerCanary, queryCanary, callbackCanary, scopeCanary} {
				if strings.Contains(raw, canary) {
					t.Fatalf("the window published caller material %q: %s", canary, raw)
				}
			}
			if len(snapshot.Events) != 1 {
				t.Fatalf("events = %+v", snapshot.Events)
			}
			event := snapshot.Events[0]
			if tc.present {
				if event.Trace == nil || *event.Trace != tc.want {
					t.Fatalf("trace_id = %v, want %q", event.Trace, tc.want)
				}
				return
			}
			if event.Trace != nil {
				t.Fatalf("a trace id that is not canonical was published: %q", *event.Trace)
			}
			if strings.Contains(raw, traceCanary) {
				t.Fatalf("the window published the rejected trace id: %s", raw)
			}
		})
	}
}

// TestIncidentStreamFailureIsNotReportedAsRelayed proves a stream the provider
// refused, or one that broke after it opened, is never published as delivered.
func TestIncidentStreamFailureIsNotReportedAsRelayed(t *testing.T) {
	body := degradedBody(`"model":"alias-model",`+degradedChatMessages, true)
	t.Run("provider refused the stream", func(t *testing.T) {
		host := &degradedHost{response: hostModelResponse{StatusCode: http.StatusBadGateway, Body: []byte(`{"error":{"message":"bad gateway"}}`)}}
		p, _ := newIncidentPlugin(t, host, nil)
		result, failure := executeIncidentTurn(t, p, host, incidentRequest(chat, body, true, nil))
		if result != nil || failure == nil || failure.Code != "model_gateway_error" {
			t.Fatalf("result = %#v, failure = %+v", result, failure)
		}
		if host.executed.Load() != 1 {
			t.Fatalf("model calls = %d, want 1", host.executed.Load())
		}
		snapshot := readIncidentSnapshot(t, p)
		last := snapshot.Events[len(snapshot.Events)-1]
		if last.Outcome != "relay_failed" || last.Callbacks != 1 {
			t.Fatalf("terminal row = %+v", last)
		}
	})
	t.Run("stream broke after it opened", func(t *testing.T) {
		host := &degradedHost{chunks: []hostModelStreamChunk{{Payload: []byte("data: {\"choices\":[{\"index\":0,\"delta\":{\"content\":\"part\"}}]}\n\n"), Error: "upstream reset"}}}
		p, _ := newIncidentPlugin(t, host, nil)
		result, failure := executeIncidentTurn(t, p, host, incidentRequest(chat, body, true, nil))
		if failure != nil {
			t.Fatalf("an already-started stream reported a dispatch failure: %+v", failure)
		}
		if _, ok := result.(streamResponse); !ok {
			t.Fatalf("response = %#v", result)
		}
		snapshot := readIncidentSnapshot(t, p)
		last := snapshot.Events[len(snapshot.Events)-1]
		if last.Outcome == "relayed" || last.Outcome == "pending" || last.Outcome == "dispatching" {
			t.Fatalf("a broken stream was published as %q", last.Outcome)
		}
		if last.Callbacks != 1 {
			t.Fatalf("model_callbacks = %d, want the one real callback", last.Callbacks)
		}
		if closeMessage := host.streamClose(t); closeMessage.Error == "" {
			t.Fatal("the client stream closed without the failure")
		}
	})
}

// TestIncidentUnrelatedFailuresLeaveNoReceipt proves the window is not a host
// log: an extraction failure, a start failure and a plain error are not
// session-store incidents and must not consume a row or a reference.
func TestIncidentUnrelatedFailuresLeaveNoReceipt(t *testing.T) {
	for _, tc := range []struct {
		name    string
		startup func() error
	}{
		{name: "extraction stage", startup: func() error {
			return &engineStartupError{stage: "extract", cause: errors.Join(errSessionStore, errSessionStoreFull)}
		}},
		{name: "start stage", startup: func() error {
			return &engineStartupError{stage: "start", cause: errors.New("could not start")}
		}},
		{name: "plain error", startup: func() error { return errors.New("unexpected") }},
		{name: "runtime storage", startup: func() error {
			return &engineStartupError{stage: "storage", cause: errors.Join(errRuntimeStorage, errors.New("no path"))}
		}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			host := &degradedHost{startup: tc.startup}
			p, _ := newIncidentPlugin(t, host, nil)
			body := incidentUnsafeBody(chat)
			result, failure := executeIncidentTurn(t, p, host, incidentRequest(chat, body, false, nil))
			if result != nil || failure == nil || failure.Code != "engine_unavailable" {
				t.Fatalf("result = %#v, failure = %+v", result, failure)
			}
			if strings.Contains(failure.Message, "[bili:") {
				t.Fatalf("an unrelated failure carried an incident reference: %q", failure.Message)
			}
			snapshot := readIncidentSnapshot(t, p)
			if len(snapshot.Events) != 0 || snapshot.NewestSeq != 0 {
				t.Fatalf("an unrelated failure was recorded: %+v", snapshot)
			}
			if host.executed.Load() != 0 {
				t.Fatalf("an unrelated failure dispatched %d model calls", host.executed.Load())
			}
		})
	}
}

// TestIncidentUnavailableDiagnosticsDoNotChangeRouting proves the snapshot is
// an observation only: when the window cannot be published, the turn still
// takes exactly the route it took before, with the same status and no invented
// reference.
func TestIncidentUnavailableDiagnosticsDoNotChangeRouting(t *testing.T) {
	host := &degradedHost{}
	p, starts := newIncidentPlugin(t, host, nil)
	// A generation that never started answers an error instead of zeros. This
	// is the only way to reach that branch without breaking the random source.
	p.incidents = incidentWindow{}
	raw, err := json.Marshal(managementRequest{Method: http.MethodGet, Path: "/v0/management" + webUIRoute, Query: url.Values{"target": {"/diagnostics"}}})
	if err != nil {
		t.Fatal(err)
	}
	response := p.handleManagement(raw)
	if response.StatusCode != http.StatusServiceUnavailable {
		t.Fatalf("unavailable diagnostics answered %d %s", response.StatusCode, response.Body)
	}
	if starts.Load() != 0 || len(host.recorded()) != 0 {
		t.Fatalf("reading unavailable diagnostics started the engine %d times and called %v", starts.Load(), host.recorded())
	}
	unsafe := incidentUnsafeBody(chat)
	if _, failure := executeIncidentTurn(t, p, host, incidentRequest(chat, unsafe, false, nil)); failure == nil ||
		failure.Code != "engine_unavailable" || failure.HTTPStatus != http.StatusServiceUnavailable || strings.Contains(failure.Message, "[bili:") {
		t.Fatalf("a refused turn changed while diagnostics were unavailable: %+v", failure)
	}
	body := degradedBody(`"model":"alias-model",`+degradedChatMessages, false)
	relayHost := &degradedHost{response: hostModelResponse{StatusCode: http.StatusOK, Body: []byte(`{"choices":[{"index":0,"message":{"role":"assistant","content":"answer"},"finish_reason":"stop"}]}`)}}
	relay, relayStarts := newIncidentPlugin(t, relayHost, nil)
	relay.incidents = incidentWindow{}
	result, failure := executeIncidentTurn(t, relay, relayHost, incidentRequest(chat, body, false, nil))
	if failure != nil {
		t.Fatalf("the degraded relay was refused: %+v", failure)
	}
	if _, ok := result.(executorResponse); !ok || relayHost.executed.Load() != 1 || relayStarts.Load() != 1 {
		t.Fatalf("response = %#v, model calls = %d, startups = %d", result, relayHost.executed.Load(), relayStarts.Load())
	}
}
