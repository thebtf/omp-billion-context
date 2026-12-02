package main

import (
	"context"
	"encoding/json"
	"net/http"
	"sync"
	"testing"
)

// These tests drive the real executor entry against a stand-in worker and a
// stand-in CPA, and read only the published snapshot. What they check is the
// mapping from the worker's own answers to the published decision and fold
// counters, because that mapping is the only place where "the summarizer was
// called" can become "the fold was confirmed".

const decisionAnswer = `{"id":"chatcmpl-1","object":"chat.completion","model":"alias-model","choices":[{"index":0,"message":{"role":"assistant","content":"answer"},"finish_reason":"stop"}]}`

// decisionCompressBody is one model answer that asks bili to fold a range. The
// client declared no compress tool of its own, so the call is bili's to answer.
const decisionCompressBody = `{"id":"chatcmpl-fold","object":"chat.completion","model":"alias-model","choices":[{"index":0,"message":{"role":"assistant","content":null,"tool_calls":[{"id":"call_1","type":"function","function":{"name":"compress","arguments":"{\"content\":[{\"startId\":\"m00001\",\"endId\":\"m00002\",\"summary\":\"worked on the task\"}]}"}}]},"finish_reason":"tool_calls"}]}`

// decisionRow is the published row plus the two cache slices this file checks.
// The shared type stays as the lifecycle tests declared it; a slice that is
// absent here decodes as its zero value, which is exactly the "unknown" the
// contract reports when nothing was measured.
type decisionCache struct {
	Measured int   `json:"measured_calls"`
	Hits     int64 `json:"hit_tokens"`
	Misses   int64 `json:"miss_tokens"`
}

type decisionRow struct {
	telemetryRow
	MainCache    decisionCache `json:"main_cache"`
	SummaryCache decisionCache `json:"summary_cache"`
}

// decisionSnapshot is the snapshot with the extended row, decoded from the same
// published bytes the operator reads.
type decisionSnapshot struct {
	telemetrySnapshot
	Recent []decisionRow `json:"recent"`
}

// decisionLastRow reads the snapshot through the authenticated management route
// and returns its newest completed row.
func decisionLastRow(t *testing.T, p *plugin) decisionRow {
	t.Helper()
	raw, err := json.Marshal(telemetryTarget())
	if err != nil {
		t.Fatal(err)
	}
	response := p.handleManagement(raw)
	if response.StatusCode != http.StatusOK {
		t.Fatalf("telemetry status = %d body=%s", response.StatusCode, response.Body)
	}
	var snapshot decisionSnapshot
	if err := json.Unmarshal(response.Body, &snapshot); err != nil {
		t.Fatalf("telemetry body is not a snapshot: %v (%s)", err, response.Body)
	}
	if snapshot.Finished != 1 || len(snapshot.Recent) != 1 {
		t.Fatalf("finished=%d rows=%d, want one completed turn", snapshot.Finished, len(snapshot.Recent))
	}
	assertTelemetryRowShape(t, snapshot.Recent[0].telemetryRow)
	return snapshot.Recent[0]
}

// decisionHost answers the model callbacks of one turn from a queue of
// responses, so a turn that needs a refusal followed by a retry is expressible.
type decisionHost struct {
	mu        sync.Mutex
	responses []hostModelResponse
	sent      []hostModelRequest
}

func (h *decisionHost) call(method string, payload, into any) *rpcError {
	switch method {
	case hostModelExecute:
		request, ok := payload.(hostModelRequest)
		if !ok {
			return &rpcError{Code: "unexpected_callback", Message: method}
		}
		h.mu.Lock()
		response := hostModelResponse{StatusCode: http.StatusOK, Body: []byte(decisionAnswer)}
		if len(h.responses) > 0 {
			response = h.responses[0]
			h.responses = h.responses[1:]
		}
		h.sent = append(h.sent, request)
		h.mu.Unlock()
		*into.(*hostModelResponse) = response
		return nil
	case hostModelStreamClose:
		return nil
	}
	return &rpcError{Code: "unexpected_callback", Message: method}
}

func (h *decisionHost) sends() []hostModelRequest {
	h.mu.Lock()
	defer h.mu.Unlock()
	return append([]hostModelRequest(nil), h.sent...)
}

// decisionKernel is a stand-in worker that answers one operation at a time, so
// each test names the exact worker answer it wants the plugin to interpret.
type decisionKernel struct {
	mu       sync.Mutex
	prepare  map[string]any
	overflow any
	tool     any
	refuse   map[string]string
	calls    map[string]int
}

func (k *decisionKernel) kernel(op string, request map[string]json.RawMessage) (any, string) {
	k.mu.Lock()
	defer k.mu.Unlock()
	if k.calls == nil {
		k.calls = map[string]int{}
	}
	k.calls[op]++
	if refusal := k.refuse[op]; refusal != "" {
		return nil, refusal
	}
	switch op {
	case "prepare":
		result := map[string]any{"body": request["body"]}
		for key, value := range k.prepare {
			result[key] = value
		}
		return result, ""
	case "overflow":
		if k.overflow == nil {
			return map[string]any{"segments": []any{}}, ""
		}
		return k.overflow, ""
	case "tool":
		if k.tool == nil {
			return map[string]any{"ok": false, "feedback": "refused by the worker"}, ""
		}
		return k.tool, ""
	}
	return nil, ""
}

func (k *decisionKernel) count(op string) int {
	k.mu.Lock()
	defer k.mu.Unlock()
	return k.calls[op]
}

// decisionTurn sends one ordinary chat turn through the public executor entry
// and returns both the plugin and what the executor answered, so a caller can
// check the turn's own result separately from the row it published. A row that
// says "ok" while the turn failed, or the reverse, is not one observation.
func decisionTurn(t *testing.T, kernel *decisionKernel, host *decisionHost) (*plugin, *rpcError) {
	t.Helper()
	p := newPlugin(host.call)
	t.Cleanup(p.shutdown)
	p.startEngine = func(context.Context, context.Context) (engine, error) {
		return lifecycleWorker(t, kernel.kernel), nil
	}
	_, failure := p.execute(telemetryRequest(chat, telemetryChatBody, false, "decision-session", nil))
	return p, failure
}

func decisionFinishes(t *testing.T, p *plugin) decisionRow {
	t.Helper()
	waitTelemetry(t, p, "the decision row", func(s telemetrySnapshot) bool { return s.Finished == 1 })
	return decisionLastRow(t, p)
}

// One model answer that calls compress inline is only counted as saved when the
// worker confirmed the fold. The two answers differ in one field of the worker's
// own reply, and that is the boundary this checks.
func TestTelemetryInlineFoldFollowsWorkerConfirmation(t *testing.T) {
	for _, tc := range []struct {
		name   string
		tool   any
		fold   string
		status string
	}{
		{name: "saved", tool: map[string]any{"ok": true, "feedback": "Compressed m00001–m00002 → 1 block(s).", "marker": "[ACP] saved"}, fold: "inline_saved"},
		{name: "rejected", tool: map[string]any{"ok": false, "feedback": "This range includes user messages."}, fold: "inline_rejected"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			kernel := &decisionKernel{tool: tc.tool}
			host := &decisionHost{responses: []hostModelResponse{
				{StatusCode: http.StatusOK, Body: []byte(decisionCompressBody)},
				{StatusCode: http.StatusOK, Body: []byte(decisionAnswer)},
			}}
			p, failure := decisionTurn(t, kernel, host)
			if failure != nil {
				t.Fatalf("turn = %+v", failure)
			}
			row := decisionFinishes(t, p)
			if row.Decision != "inline" {
				t.Fatalf("decision = %q, want inline", row.Decision)
			}
			if row.Folds[tc.fold] != 1 {
				t.Fatalf("folds = %+v, want %s", row.Folds, tc.fold)
			}
			// One worker answer is one inline outcome: a rejected fold that also
			// counted a save would leave the operator with two contradicting facts
			// about the same call.
			for _, other := range []string{"inline_saved", "inline_rejected", "inline_uncertain"} {
				if other != tc.fold && row.Folds[other] != 0 {
					t.Fatalf("folds = %+v, want only %s", row.Folds, tc.fold)
				}
			}
			if kernel.count("tool") != 1 {
				t.Fatalf("worker tool calls = %d, want 1", kernel.count("tool"))
			}
			if len(host.sends()) != 2 || row.MainCalls != 2 {
				t.Fatalf("main sends = %d callbacks, %d counted", len(host.sends()), row.MainCalls)
			}
			if row.SummaryCalls != 0 {
				t.Fatalf("an inline fold claimed a summary call: %+v", row)
			}
			// A refused fold still leaves a successful chat: the two outcomes are
			// separate observations and neither is inferred from the other.
			if row.Outcome != "ok" {
				t.Fatalf("outcome = %q, want ok", row.Outcome)
			}
		})
	}
}

// A dedicated summarizer's four answers are four different observations. Only a
// confirming tool answer is a saved fold; a refusal, an empty plan and a broken
// worker channel stay apart, and none of them is reported as the others. An
// empty plan is also the one outcome that costs no auxiliary send at all.
func TestTelemetryAdvisoryFoldOutcomes(t *testing.T) {
	segment := map[string]any{"segments": []any{map[string]any{"startId": "m00001", "endId": "m00002", "content": "first answer"}}, "maxSummaryLength": 20000}
	for _, tc := range []struct {
		name         string
		kernel       *decisionKernel
		fold         string
		outcome      string
		mainSends    int
		summarySends int
	}{
		{
			name:         "saved",
			kernel:       &decisionKernel{prepare: map[string]any{"foldRecommended": true, "summaryModel": "summary-alias"}, overflow: segment, tool: map[string]any{"ok": true, "feedback": "Compressed m00001–m00002 → 1 block(s)."}},
			fold:         "advisory_saved",
			outcome:      "ok",
			mainSends:    1,
			summarySends: 1,
		},
		{
			name:         "rejected",
			kernel:       &decisionKernel{prepare: map[string]any{"foldRecommended": true, "summaryModel": "summary-alias"}, overflow: segment, tool: map[string]any{"ok": false, "feedback": "The proposed summary did not reduce the measured context."}},
			fold:         "advisory_rejected",
			outcome:      "ok",
			mainSends:    1,
			summarySends: 1,
		},
		{
			name:         "empty",
			kernel:       &decisionKernel{prepare: map[string]any{"foldRecommended": true, "summaryModel": "summary-alias"}, overflow: map[string]any{"segments": []any{}}},
			fold:         "advisory_empty",
			outcome:      "ok",
			mainSends:    1,
			summarySends: 0,
		},
		{
			name:         "uncertain",
			kernel:       &decisionKernel{prepare: map[string]any{"foldRecommended": true, "summaryModel": "summary-alias"}, refuse: map[string]string{"overflow": "Kernel operation failed"}},
			fold:         "advisory_uncertain",
			outcome:      "other_error",
			mainSends:    0,
			summarySends: 0,
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			host := &decisionHost{responses: []hostModelResponse{
				{StatusCode: http.StatusOK, Body: []byte(decisionAnswer)},
			}}
			p, failure := decisionTurn(t, tc.kernel, host)
			row := decisionFinishes(t, p)
			if row.Decision != "advisory" {
				t.Fatalf("decision = %q, want advisory", row.Decision)
			}
			if row.Folds[tc.fold] != 1 {
				t.Fatalf("folds = %+v, want %s", row.Folds, tc.fold)
			}
			for _, other := range []string{"advisory_saved", "advisory_rejected", "advisory_empty", "advisory_uncertain"} {
				if other != tc.fold && row.Folds[other] != 0 {
					t.Fatalf("folds = %+v, want only %s", row.Folds, tc.fold)
				}
			}
			// The turn's own answer and its published outcome are two separate
			// observations of one execution, and they must agree.
			if row.Outcome == "ok" {
				if failure != nil {
					t.Fatalf("the row reported ok for a refused turn: %+v (%+v)", row, failure)
				}
			} else if failure == nil {
				t.Fatalf("the row reported %q for a successful turn: %+v", row.Outcome, row)
			}
			if row.Outcome != tc.outcome {
				t.Fatalf("outcome = %q, want %q (%+v)", row.Outcome, tc.outcome, row)
			}
			if row.MainCalls != tc.mainSends || row.SummaryCalls != tc.summarySends {
				t.Fatalf("sends = %d main, %d summary; want %d/%d", row.MainCalls, row.SummaryCalls, tc.mainSends, tc.summarySends)
			}
			// Every counted send has one callback behind it: the counters are not
			// inferred from the outcome.
			if got := len(host.sends()); got != tc.mainSends+tc.summarySends {
				t.Fatalf("model callbacks = %d, want %d", got, tc.mainSends+tc.summarySends)
			}
		})
	}
}

// A real context rejection spends the required plan. Its saved fold is a
// required_saved, not an advisory one, and the retry it enables is counted as a
// second main send rather than hidden inside the first.
func TestTelemetryRequiredFoldAfterOverflow(t *testing.T) {
	segment := map[string]any{"segments": []any{map[string]any{"startId": "m00001", "endId": "m00002", "content": "first answer"}}, "maxSummaryLength": 20000}
	kernel := &decisionKernel{overflow: segment, tool: map[string]any{"ok": true, "feedback": "Compressed m00001–m00002 → 1 block(s)."}}
	host := &decisionHost{responses: []hostModelResponse{
		{StatusCode: http.StatusBadRequest, Body: []byte(`{"error":{"code":"context_length_exceeded","message":"This model's maximum context length is exceeded"}}`)},
		{StatusCode: http.StatusOK, Body: []byte(decisionAnswer)},
	}}
	p, failure := decisionTurn(t, kernel, host)
	if failure != nil {
		t.Fatalf("turn = %+v", failure)
	}
	row := decisionFinishes(t, p)
	if row.Decision != "required" {
		t.Fatalf("decision = %q, want required", row.Decision)
	}
	if row.Folds["required_saved"] != 1 || row.Folds["advisory_saved"] != 0 {
		t.Fatalf("folds = %+v, want one required save", row.Folds)
	}
	if row.Outcome != "ok" {
		t.Fatalf("outcome = %q, want ok after the fold", row.Outcome)
	}
	if row.MainCalls != 2 || row.SummaryCalls != 1 {
		t.Fatalf("sends = %d main, %d summary, want 2/1", row.MainCalls, row.SummaryCalls)
	}
	// The two main sends are the rejected draft and the retry; the summary send is
	// the auxiliary call that produced the fold. All three reached the receiver.
	if got := len(host.sends()); got != 3 {
		t.Fatalf("model callbacks = %d, want 3", got)
	}
}

// The main and the summary slice of the cache are separate observations. One
// measured pair on each side is counted once on that side; silence on either
// stays unknown instead of borrowing the other's numbers.
func TestTelemetryCacheSplitsMainAndSummary(t *testing.T) {
	const measuredBody = `{"choices":[{"index":0,"message":{"role":"assistant","content":"answer"},"finish_reason":"stop"}],"usage":{"prompt_tokens":900,"prompt_tokens_details":{"cached_tokens":800}}}`
	summary := map[string]any{"segments": []any{map[string]any{"startId": "m00001", "endId": "m00002", "content": "first answer"}}, "maxSummaryLength": 20000}
	for _, tc := range []struct {
		name        string
		kernel      *decisionKernel
		answer      string
		mainWanted  int
		sumWanted   int
		mainHits    int64
		summaryHits int64
	}{
		{
			name:       "both measured",
			kernel:     &decisionKernel{prepare: map[string]any{"foldRecommended": true, "summaryModel": "summary-alias"}, overflow: summary, tool: map[string]any{"ok": true, "feedback": "Compressed m00001–m00002 → 1 block(s)."}},
			answer:     measuredBody,
			mainWanted: 1, sumWanted: 1, mainHits: 800, summaryHits: 800,
		},
		{
			name:       "main only measured",
			kernel:     &decisionKernel{prepare: map[string]any{"foldRecommended": false}},
			answer:     measuredBody,
			mainWanted: 1, sumWanted: 0, mainHits: 800, summaryHits: 0,
		},
		{
			name:       "nothing measured",
			kernel:     &decisionKernel{prepare: map[string]any{"foldRecommended": false}},
			answer:     decisionAnswer,
			mainWanted: 0, sumWanted: 0, mainHits: 0, summaryHits: 0,
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			host := &decisionHost{responses: []hostModelResponse{
				{StatusCode: http.StatusOK, Body: []byte(tc.answer)},
				{StatusCode: http.StatusOK, Body: []byte(tc.answer)},
			}}
			p, failure := decisionTurn(t, tc.kernel, host)
			if failure != nil {
				t.Fatalf("turn = %+v", failure)
			}
			row := decisionFinishes(t, p)
			if row.MainCache.Measured != tc.mainWanted || row.SummaryCache.Measured != tc.sumWanted {
				t.Fatalf("measured = %d main, %d summary; want %d/%d", row.MainCache.Measured, row.SummaryCache.Measured, tc.mainWanted, tc.sumWanted)
			}
			if row.MainCache.Hits != tc.mainHits || row.SummaryCache.Hits != tc.summaryHits {
				t.Fatalf("hits = %d main, %d summary; want %d/%d", row.MainCache.Hits, row.SummaryCache.Hits, tc.mainHits, tc.summaryHits)
			}
			if row.Cache.Measured != tc.mainWanted+tc.sumWanted {
				t.Fatalf("total measured = %d, want %d", row.Cache.Measured, tc.mainWanted+tc.sumWanted)
			}
			// A slice that measured nothing must stay unknown, not a measured zero.
			if tc.sumWanted == 0 && (row.SummaryCache.Hits != 0 || row.SummaryCache.Misses != 0) {
				t.Fatalf("an unmeasured summary slice reported %+v", row.SummaryCache)
			}
		})
	}
}

// The four non-fold decisions are distinct: a protected replay, a plan the
// worker did not recommend, a client that declared the tool itself, and a turn
// that fails before any plan. Each is read from the published row, so the
// operator sees why no fold was attempted rather than only that none happened.
func TestTelemetryDecisionTransitions(t *testing.T) {
	for _, tc := range []struct {
		name     string
		format   protocol
		body     string
		session  string
		prepare  map[string]any
		kernel   *decisionKernel
		decision string
	}{
		{
			name:     "protected",
			format:   responses,
			body:     protectedFixture,
			session:  "protected-session",
			prepare:  map[string]any{"foldRecommended": true},
			decision: "protected",
		},
		{
			name:     "not recommended",
			format:   chat,
			body:     telemetryChatBody,
			session:  "plain-session",
			prepare:  map[string]any{"foldRecommended": false},
			decision: "not_recommended",
		},
		{
			name:     "private tools",
			format:   chat,
			body:     `{"model":"alias-model","messages":[{"role":"user","content":"fold this conversation"}],"tools":[{"type":"function","function":{"name":"compress","parameters":{"type":"object"}}}]}`,
			session:  "private-tools-session",
			prepare:  map[string]any{"foldRecommended": true, "summaryModel": "summary-alias"},
			decision: "private_tools",
		},
		{
			name:     "replay changed",
			format:   chat,
			body:     telemetryChatBody,
			session:  "changed-session",
			prepare:  map[string]any{"untrackedReplay": true},
			decision: "replay_changed",
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			kernel := tc.kernel
			if kernel == nil {
				kernel = &decisionKernel{prepare: tc.prepare}
			}
			host := &decisionHost{responses: []hostModelResponse{
				{StatusCode: http.StatusOK, Body: []byte(decisionAnswer)},
			}}
			p := newPlugin(host.call)
			t.Cleanup(p.shutdown)
			p.startEngine = func(context.Context, context.Context) (engine, error) {
				return lifecycleWorker(t, kernel.kernel), nil
			}
			if _, failure := p.execute(telemetryRequest(tc.format, tc.body, false, tc.session, nil)); failure != nil {
				t.Fatalf("turn = %+v", failure)
			}
			row := decisionFinishes(t, p)
			if row.Decision != tc.decision {
				t.Fatalf("decision = %q, want %q (%+v)", row.Decision, tc.decision, row)
			}
			// None of these is a fold decision, so no fold counter may claim one.
			if len(row.Folds) != 0 {
				t.Fatalf("folds = %+v, want none for %q", row.Folds, tc.decision)
			}
		})
	}
}

// An inline fold the client did not ask for still belongs to the turn. This is
// the same decision as a confirmed inline fold, checked against the worker's
// refusal so the counter proves the outcome rather than the attempt.
func TestTelemetryInlineFoldUncertainWhenWorkerBreaks(t *testing.T) {
	host := &decisionHost{responses: []hostModelResponse{
		{StatusCode: http.StatusOK, Body: []byte(decisionCompressBody)},
	}}
	kernel := &decisionKernel{refuse: map[string]string{"tool": "Kernel operation failed"}}
	p, failure := decisionTurn(t, kernel, host)
	if failure == nil {
		t.Fatal("a broken worker channel returned a successful turn")
	}
	row := decisionFinishes(t, p)
	if row.Decision != "inline" {
		t.Fatalf("decision = %q, want inline", row.Decision)
	}
	if row.Folds["inline_uncertain"] != 1 || row.Folds["inline_saved"] != 0 || row.Folds["inline_rejected"] != 0 {
		t.Fatalf("folds = %+v, want one uncertain inline fold", row.Folds)
	}
	if row.Outcome == "ok" {
		t.Fatalf("a broken worker channel reported a successful turn: %+v", row)
	}
}
