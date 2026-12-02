package main

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"net/http"
	"regexp"
	"runtime"
	"strconv"
	"sync"
	"time"
)

const windowTransitions = 128

var incidentTraceID = regexp.MustCompile(`^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$`)

type incidentEvent struct {
	Seq       uint64    `json:"seq"`
	Incident  uint64    `json:"incident_seq"`
	At        time.Time `json:"at"`
	Protocol  string    `json:"protocol"`
	Stream    bool      `json:"stream"`
	Operation string    `json:"operation"`
	Reason    string    `json:"reason"`
	Outcome   string    `json:"outcome"`
	Calls     int       `json:"model_callbacks"`
	Trace     string    `json:"trace_id,omitempty"`
	OS        string    `json:"os,omitempty"`
	Errno     uint32    `json:"os_errno,omitempty"`
}

type incidentWindow struct {
	generation string
	started    time.Time
	mu         sync.Mutex
	seq        uint64
	rows       [windowTransitions]incidentEvent
}

func newIncidentWindow() incidentWindow {
	var id [16]byte
	if _, err := rand.Read(id[:]); err != nil {
		return incidentWindow{}
	}
	return incidentWindow{generation: hex.EncodeToString(id[:]), started: time.Now().UTC()}
}

func (w *incidentWindow) record(e incidentEvent, outcome string, calls int) incidentEvent {
	if w.generation == "" {
		return e
	}
	w.mu.Lock()
	defer w.mu.Unlock()
	w.seq++
	e.Seq = w.seq
	if e.Incident == 0 {
		e.Incident = e.Seq
	}
	e.At, e.Outcome, e.Calls = time.Now().UTC(), outcome, calls
	w.rows[(e.Seq-1)%windowTransitions] = e
	return e
}

func (w *incidentWindow) response() managementResponse {
	if w.generation == "" {
		return managementError(http.StatusServiceUnavailable, "Diagnostics are unavailable")
	}
	w.mu.Lock()
	last := w.seq
	n := min(last, uint64(windowTransitions))
	rows := make([]incidentEvent, n)
	for i := range rows {
		rows[i] = w.rows[(last-n+uint64(i))%windowTransitions]
	}
	w.mu.Unlock()
	var first uint64
	if n != 0 {
		first = rows[0].Seq
	}
	body, err := json.Marshal(map[string]any{"schema": 1, "generation": w.generation, "started_at": w.started, "oldest_seq": first, "newest_seq": last, "overwritten": last - n, "events": rows})
	if err != nil {
		return managementError(http.StatusInternalServerError, "Could not encode diagnostics")
	}
	return newManagementResponse(http.StatusOK, "application/json", body)
}

func storageIncident(req executorRequest, err error) incidentEvent {
	e := incidentEvent{Stream: req.Stream, Protocol: "unknown", Operation: "unknown", Reason: "unknown"}
	switch req.Format {
	case chat:
		e.Protocol = "chat"
	case claude:
		e.Protocol = "messages"
	case responses:
		e.Protocol = "responses"
	}
	if id, ok := req.Metadata["trace_id"].(string); ok && len(id) == 36 && incidentTraceID.MatchString(id) {
		e.Trace = id
	}
	var failure *sessionStoreError
	if errors.As(err, &failure) {
		switch failure.operation {
		case "mkdir_sessions", "open_lease", "wait_lease", "create_probe", "write_probe", "close_probe", "remove_probe":
			e.Operation = failure.operation
		}
		if failure.errno != 0 {
			e.OS, e.Errno = runtime.GOOS, uint32(failure.errno)
		}
		e.Reason = storageReason(failure.errno)
	}
	if e.Reason == "unknown" {
		switch {
		case errors.Is(err, errSessionStoreBusy):
			e.Reason = "busy"
		case errors.Is(err, errSessionStoreDenied):
			e.Reason = "denied"
		case errors.Is(err, errSessionStoreFull):
			e.Reason = "full"
		}
	}
	return e
}

func (w *incidentWindow) annotate(f *rpcError, e incidentEvent) *rpcError {
	if e.Incident == 0 || f == nil {
		return f
	}
	copy := *f
	copy.Message += " [bili:" + w.generation + ":" + strconv.FormatUint(e.Incident, 10) + "]"
	return &copy
}

func (t *kernelTurn) storageFailure(ctx context.Context, emit func([]byte) error, startup *engineStartupError) ([]byte, *rpcError) {
	w := &t.p.incidents
	e := storageIncident(t.req, startup)
	if !errors.Is(startup, errSessionStoreFull) || len(t.groups) != 0 || !smallTextReplay(t.req.Format, t.req.OriginalRequest, t.original) {
		e = w.record(e, "refused", 0)
		traceFrom(ctx).decide("storage_refused")
		traceFrom(ctx).incident(e.Incident)
		return nil, w.annotate(engineFailure(startup), e)
	}
	e = w.record(e, "pending", 0)
	trace := traceFrom(ctx)
	trace.decide("storage_degraded")
	trace.incident(e.Incident)
	calls := 0
	providerRefused := false
	call := func(method string, payload, into any) *rpcError {
		if method != hostModelExecute && method != hostModelExecuteStream {
			return t.p.call(method, payload, into)
		}
		calls++
		w.record(e, "dispatching", calls)
		f := t.p.call(method, payload, into)
		if res, ok := into.(*hostModelResponse); ok && f == nil && res.StatusCode >= 300 {
			providerRefused = true
		}
		return f
	}
	body, f := t.sendReplay(ctx, emit, "", trace.timedHost(false, call), nil)
	outcome := "relayed"
	if f != nil {
		outcome = "unknown"
		if calls == 0 || providerRefused {
			outcome = "relay_failed"
		}
	}
	w.record(e, outcome, calls)
	return body, f
}
