package main

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/url"
	"strings"
	"testing"
)

// hostTrace records every model call a stand-in CPA receives, so a test can
// prove which model each request went to instead of trusting a marker.
type hostTrace struct {
	requests     []hostModelRequest
	titleSegment string
	requiredRefs map[string][]string
	partFeedback func(summary string, refs []string) string
	answer       func(req hostModelRequest) hostModelResponse
}

func (h *hostTrace) call(method string, payload any, into any) *rpcError {
	if method != hostModelExecute && method != hostModelExecuteStream {
		return nil
	}
	req := payload.(hostModelRequest)
	h.requests = append(h.requests, req)
	*into.(*hostModelResponse) = h.answer(req)
	return nil
}

func (h *hostTrace) models() []string {
	out := make([]string, 0, len(h.requests))
	for _, req := range h.requests {
		out = append(out, req.Model)
	}
	return out
}

func chatAnswer(content string) hostModelResponse {
	body, _ := json.Marshal(map[string]any{"choices": []any{map[string]any{
		"message":       map[string]any{"role": "assistant", "content": content},
		"finish_reason": "stop",
	}}})
	return hostModelResponse{StatusCode: http.StatusOK, Body: body}
}

func summaryTurn(t *testing.T, host *hostTrace, ops map[string]int, summaries *[]map[string]any, prepare map[string]any, segments []overflowSection) *kernelTurn {
	return planTurn(t, host, ops, summaries, prepare, func(bool) []overflowSection { return segments })
}

// planTurn is summaryTurn with a per-call segment plan: the function sees which
// mode asked (advisory before the draft, required after a real rejection) and
// returns the ranges that attempt plans to fold.
func planTurn(t *testing.T, host *hostTrace, ops map[string]int, summaries *[]map[string]any, prepare map[string]any, plan func(proactive bool) []overflowSection) *kernelTurn {
	t.Helper()
	plug := newPlugin(host.call)
	t.Cleanup(plug.shutdown)
	plug.startEngine = func(context.Context, context.Context) (engine, error) {
		return lifecycleWorker(t, func(op string, request map[string]json.RawMessage) (any, string) {
			ops[op]++
			switch op {
			case "prepare":
				return prepare, ""
			case "overflow":
				var proactive bool
				_ = json.Unmarshal(request["proactive"], &proactive)
				return map[string]any{"segments": plan(proactive), "titleSegment": host.titleSegment, "maxSummaryLength": 20_000, "requiredRefs": host.requiredRefs, "sourceTokens": 50_000}, ""
			case "validateSummaryPart":
				var text string
				var refs []string
				_ = json.Unmarshal(request["summary"], &text)
				_ = json.Unmarshal(request["requiredRefs"], &refs)
				feedback := host.partFeedback(text, refs)
				return map[string]any{"ok": feedback == "", "feedback": feedback, "usedTokens": 100}, ""
			case "tool":
				return map[string]any{"ok": true, "feedback": "Compressed m00001-m00002 into 1 block(s).", "marker": "[ACP] Compressed m00001-m00002 into 1 block(s)."}, ""
			case "summaryAttempt":
				var model, outcome string
				var reason summaryRejection
				_ = json.Unmarshal(request["model"], &model)
				_ = json.Unmarshal(request["outcome"], &outcome)
				_ = json.Unmarshal(request["rejection"], &reason)
				if _, present := request["summary"]; present {
					t.Error("a rejected answer must not be copied into diagnostics")
				}
				*summaries = append(*summaries, map[string]any{"model": model, "outcome": outcome, "rejection": reason})
				return map[string]any{}, ""
			default:
				return map[string]any{}, ""
			}
		}), nil
	}
	original := []byte(`{"model":"conversation-model","messages":[{"role":"user","content":"caller-private-turn"}]}`)
	return &kernelTurn{
		p:        plug,
		req:      executorRequest{Model: "conversation-model", Format: chat, SourceFormat: chat, HostCallbackID: "cb", Headers: http.Header{"Authorization": {"Bearer caller"}}, Metadata: map[string]any{"caller_scope": "owner", "request_path": paths[chat]}},
		session:  strings.Repeat("a", 64),
		client:   map[string]bool{},
		original: original,
	}
}

func TestAuxiliaryCallIsolatesTheChosenAlias(t *testing.T) {
	turn := kernelTurn{req: executorRequest{
		Model:          "conversation-model",
		Format:         chat,
		SourceFormat:   chat,
		HostCallbackID: "cb",
		Headers: http.Header{
			"Authorization":     {"Bearer caller"},
			"X-Api-Key":         {"caller-key"},
			"Anthropic-Version": {"2023-06-01"},
			"X-Stainless-Lang":  {"js"},
		},
		Query:    url.Values{"provider": {"caller-choice"}},
		Alt:      "alternate",
		Metadata: map[string]any{"caller_scope": "scope-a", "request_path": paths[chat]},
	}}
	req := turn.auxiliaryRequest(turn.summaryBody("summary-alias", "old segment", false, false), "summary-alias", false)
	if req.Model != "summary-alias" || req.CallerScope != "scope-a" || req.Path != paths[chat] {
		t.Fatalf("wrong target: %+v", req)
	}
	if len(req.Query) != 0 || req.Alt != "" {
		t.Fatalf("provider targeting followed the alias: %v %q", req.Query, req.Alt)
	}
	if req.Headers.Get("Authorization") != "" || req.Headers.Get("X-Api-Key") != "" || req.Headers.Get("X-Stainless-Lang") != "" {
		t.Fatalf("caller model credentials reached the alias: %v", req.Headers)
	}
	if req.Headers.Get("Anthropic-Version") != "2023-06-01" {
		t.Fatalf("required protocol metadata was dropped: %v", req.Headers)
	}
	for _, banned := range []string{`"prompt_cache_key"`, `"tools"`, `"cache_control"`, "conversation-model"} {
		if bytes.Contains(req.Body, []byte(banned)) {
			t.Fatalf("auxiliary body carries %q: %s", banned, req.Body)
		}
	}
	if !bytes.Contains(req.Body, []byte(`"model":"summary-alias"`)) || !bytes.Contains(req.Body, []byte("Open work:")) {
		t.Fatalf("auxiliary body is not the standalone summary request: %s", req.Body)
	}
	// The alternate stream form must carry the same alias in the payload and in
	// the outer callback, not only in the non-streaming attempt.
	stream := turn.auxiliaryRequest(turn.summaryBody("summary-alias", "old segment", true, false), "summary-alias", true)
	if stream.Model != "summary-alias" || !stream.Stream || !bytes.Contains(stream.Body, []byte(`"model":"summary-alias"`)) || !bytes.Contains(stream.Body, []byte(`"stream":true`)) {
		t.Fatalf("streaming auxiliary request lost the alias: %+v %s", stream.Model, stream.Body)
	}
	if stream.Headers.Get("Authorization") != "" || len(stream.Query) != 0 {
		t.Fatalf("caller targeting survived the stream variant: %v %v", stream.Headers, stream.Query)
	}
}

func TestDedicatedSummaryModelFoldsBeforeTheConversationModel(t *testing.T) {
	host := &hostTrace{answer: func(req hostModelRequest) hostModelResponse {
		if req.Model == "summary-alias" {
			return chatAnswer("Decisions: keep the fold.")
		}
		return chatAnswer("final answer")
	}}
	ops, summaries := map[string]int{}, []map[string]any{}
	turn := summaryTurn(t, host, ops, &summaries, map[string]any{"body": json.RawMessage(`{"model":"conversation-model","messages":[{"role":"user","content":"hi"}]}`), "foldRecommended": true, "summaryModel": "summary-alias"}, []overflowSection{{"m00001", "m00002", "old segment"}})
	payload, failure := turn.run(context.Background(), nil)
	if failure != nil {
		t.Fatal(failure)
	}
	if got := strings.Join(host.models(), ","); got != "summary-alias,conversation-model" {
		t.Fatalf("model order = %s", got)
	}
	if ops["tool"] != 1 || ops["summaryAttempt"] != 1 {
		t.Fatalf("kernel ops = %v", ops)
	}
	if len(summaries) != 1 || summaries[0]["model"] != "summary-alias" || summaries[0]["outcome"] != "saved" {
		t.Fatalf("summary record = %v", summaries)
	}
	if !bytes.Contains(payload, []byte("final answer")) || !bytes.Contains(payload, []byte("[ACP] Compressed m00001-m00002 into 1 block(s).")) {
		t.Fatalf("answer or confirmed fold marker missing: %s", payload)
	}
	aux := host.requests[0]
	if !bytes.Contains(aux.Body, []byte("old segment")) || bytes.Contains(aux.Body, []byte("caller-private-turn")) {
		t.Fatalf("the auxiliary request carried the wrong data: %s", aux.Body)
	}
}

func TestFailedDedicatedSummaryKeepsThePreparedBodyAndDoesNotFold(t *testing.T) {
	const prepared = `{"model":"conversation-model","messages":[{"role":"user","content":"prepared-safe-turn"}]}`
	host := &hostTrace{answer: func(req hostModelRequest) hostModelResponse {
		if req.Model == "summary-alias" {
			return hostModelResponse{StatusCode: http.StatusInternalServerError, Body: []byte(`{"error":{"message":"synthetic"}}`)}
		}
		return chatAnswer("ordinary answer")
	}}
	ops, summaries := map[string]int{}, []map[string]any{}
	turn := summaryTurn(t, host, ops, &summaries, map[string]any{"body": json.RawMessage(prepared), "foldRecommended": true, "summaryModel": "summary-alias"}, []overflowSection{{"m00001", "m00002", "old segment"}})
	payload, failure := turn.run(context.Background(), nil)
	if failure != nil {
		t.Fatal(failure)
	}
	if got := strings.Join(host.models(), ","); got != "summary-alias,conversation-model" {
		t.Fatalf("a failed summary was retried or replaced: %s", got)
	}
	if ops["tool"] != 0 || ops["overflow"] != 1 {
		t.Fatalf("a failed summary still folded: %v", ops)
	}
	// The worker's prepared body is already the safe request; restoring the
	// original would revive earlier folded blocks and change the cache identity.
	if !bytes.Equal(host.requests[1].Body, []byte(prepared)) {
		t.Fatalf("the conversation model did not receive the prepared safe body: %s", host.requests[1].Body)
	}
	if bytes.Contains(payload, []byte("[ACP]")) {
		t.Fatalf("a failed summary announced a fold: %s", payload)
	}
	if len(summaries) != 1 || summaries[0]["outcome"] != "failed" || summaries[0]["model"] != "summary-alias" {
		t.Fatalf("summary record = %v", summaries)
	}
	if !bytes.Contains(payload, []byte("ordinary answer")) {
		t.Fatalf("answer missing: %s", payload)
	}
}

func TestDedicatedModeEndsOnAnUndeclaredCompressWithoutASecondMainCall(t *testing.T) {
	host := &hostTrace{answer: func(req hostModelRequest) hostModelResponse {
		if req.Model == "summary-alias" {
			return chatAnswer("Decisions: keep the fold.")
		}
		call := map[string]any{"choices": []any{map[string]any{
			"message": map[string]any{"role": "assistant", "tool_calls": []any{map[string]any{
				"id":       "own-call",
				"function": map[string]any{"name": "compress", "arguments": `{"content":[{"startId":"m00001","endId":"m00002","summary":"self summary"}]}`},
			}}},
			"finish_reason": "tool_calls",
		}}}
		body, _ := json.Marshal(call)
		return hostModelResponse{StatusCode: http.StatusOK, Body: body}
	}}
	ops, summaries := map[string]int{}, []map[string]any{}
	turn := summaryTurn(t, host, ops, &summaries, map[string]any{"body": json.RawMessage(`{"model":"conversation-model","messages":[{"role":"user","content":"caller-private-turn"}]}`), "summaryModel": "summary-alias"}, []overflowSection{{"m00001", "m00002", "old segment"}})
	payload, failure := turn.run(context.Background(), nil)
	if failure == nil || failure.Code != "compression_refused" || failure.HTTPStatus != http.StatusUnprocessableEntity {
		t.Fatalf("failure = %+v", failure)
	}
	// One main request, no worker write, no retry: a second main call would carry
	// the same prompt without the tool and cost the conversation model again.
	if got := strings.Join(host.models(), ","); got != "conversation-model" {
		t.Fatalf("a refused compress caused another model call: %s", got)
	}
	if ops["tool"] != 0 || ops["overflow"] != 0 {
		t.Fatalf("an undeclared compress still wrote through the worker: %v", ops)
	}
	if len(summaries) != 0 {
		t.Fatalf("an undeclared compress claimed a summary attempt: %v", summaries)
	}
	if len(payload) != 0 {
		t.Fatalf("a refused compress leaked a payload: %s", payload)
	}
	if strings.Contains(failure.Message, "self summary") {
		t.Fatalf("the refusal echoed the model's own summary: %s", failure.Message)
	}
}

func TestTitleAloneCannotCommitADedicatedFold(t *testing.T) {
	host := &hostTrace{titleSegment: "m00001", answer: func(req hostModelRequest) hostModelResponse {
		if req.Model == "summary-alias" {
			return chatAnswer("Session title: Friday release checks")
		}
		return chatAnswer("ordinary answer")
	}}
	ops, summaries := map[string]int{}, []map[string]any{}
	turn := summaryTurn(t, host, ops, &summaries, map[string]any{"body": json.RawMessage(`{"model":"conversation-model","messages":[{"role":"user","content":"hello"}]}`), "foldRecommended": true, "summaryModel": "summary-alias"}, []overflowSection{{"m00001", "m00002", "older discussion"}})
	payload, failure := turn.run(context.Background(), nil)
	if failure != nil || ops["tool"] != 0 || ops["validateSummaryPart"] != 0 || ops["summaryAttempt"] != 1 || !bytes.Contains(payload, []byte("ordinary answer")) || strings.Join(host.models(), ",") != "summary-alias,conversation-model" {
		t.Fatalf("title-only reply changed or blocked the turn: %v %v %s %v", failure, ops, payload, host.models())
	}
	if len(summaries) != 1 || summaries[0]["outcome"] != "failed" || summaries[0]["rejection"] != summaryNoVisibleText {
		t.Fatalf("summary attempt = %v", summaries)
	}
}

func TestSessionTitleIsSeparateFromTheFold(t *testing.T) {
	for _, tc := range []struct{ input, summary, title string }{
		{"Facts: the job finished", "Facts: the job finished", ""},
		{"Session title: Проверка обновления\r\nFacts: passed", "Facts: passed", "Проверка обновления"},
		{"Session title: " + strings.Repeat("界", 121) + "\nFacts: retained", "Facts: retained", ""},
		{"Session title: no\ttabs\nFacts: retained", "Facts: retained", ""},
		{"Session title: Only a title", "", "Only a title"},
	} {
		summary, title := splitSummaryTitle(tc.input)
		if summary != tc.summary || title != tc.title {
			t.Fatalf("got summary %q, title %q", summary, title)
		}
	}
}

func TestOnlyDedicatedSummaryRequestsCarryConfiguredEffort(t *testing.T) {
	for _, format := range []protocol{chat, claude, responses} {
		for _, stream := range []bool{false, true} {
			for _, model := range []string{"", "separate"} {
				turn := kernelTurn{req: executorRequest{Format: format, Model: "chat"}, summaryModel: model, summaryEffort: "low", original: json.RawMessage(`{"reasoning_effort":"xhigh"}`)}
				data := turn.summaryBody(model, "old segment", stream, false)
				var got struct {
					Flat      string `json:"reasoning_effort"`
					Reasoning struct{ Effort string }
					Output    struct{ Effort string } `json:"output_config"`
				}
				if err := json.Unmarshal(data, &got); err != nil {
					t.Fatal(err)
				}
				var flat, reasoning, output string
				if model != "" {
					switch format {
					case chat:
						flat = "low"
					case responses:
						reasoning = "low"
					case claude:
						output = "low"
					}
				}
				if got.Flat != flat || got.Reasoning.Effort != reasoning || got.Output.Effort != output || bytes.Contains(data, []byte("xhigh")) {
					t.Fatalf("%s dedicated=%q stream=%t: unexpected effort %+v", format, model, stream, got)
				}
			}
		}
	}
}

func TestSummaryBodyIsStandaloneInEveryProtocol(t *testing.T) {
	for _, tc := range []struct {
		format protocol
		want   []string
	}{
		{chat, []string{`"messages"`, `"role":"system"`, `"role":"user"`}},
		{claude, []string{`"system"`, `"max_tokens":1600`, `"role":"user"`}},
		{responses, []string{`"instructions"`, `"max_output_tokens":1600`, `"store":false`, `"input"`}},
	} {
		t.Run(string(tc.format), func(t *testing.T) {
			turn := kernelTurn{req: executorRequest{Model: "conversation-model", Format: tc.format, SourceFormat: tc.format}}
			body := turn.summaryBody("summary-alias", "old segment", false, false)
			for _, want := range append(tc.want, `"model":"summary-alias"`, "old segment") {
				if !bytes.Contains(body, []byte(want)) {
					t.Fatalf("%s body lacks %s: %s", tc.format, want, body)
				}
			}
			for _, banned := range []string{`"tools"`, `"stream":true`, `conversation-model`} {
				if bytes.Contains(body, []byte(banned)) {
					t.Fatalf("%s body carries %s: %s", tc.format, banned, body)
				}
			}
		})
	}
}

// An empty segment plan is what the worker returns when its own filter rejected
// every proposed range. The turn must stay ordinary: the conversation model gets
// the prepared bytes it got before, no summarizer runs and no fold is announced.
func TestFilteredSegmentPlanKeepsEveryRepeatOnTheWorkingModel(t *testing.T) {
	const prepared = `{"model":"conversation-model","messages":[{"role":"user","content":"prepared-safe-turn"}]}`
	host := &hostTrace{answer: func(hostModelRequest) hostModelResponse { return chatAnswer("ordinary answer") }}
	ops, summaries := map[string]int{}, []map[string]any{}
	base := summaryTurn(t, host, ops, &summaries, map[string]any{"body": json.RawMessage(prepared), "foldRecommended": true, "summaryModel": "summary-alias"}, nil)
	for i := 1; i <= 3; i++ {
		turn := *base
		payload, failure := turn.run(context.Background(), nil)
		if failure != nil {
			t.Fatalf("request %d failed: %+v", i, failure)
		}
		if len(host.requests) != i {
			t.Fatalf("request %d made %d model calls", i, len(host.requests))
		}
		if last := host.requests[i-1]; last.Model != "conversation-model" || !bytes.Equal(last.Body, []byte(prepared)) {
			t.Fatalf("request %d reached %s with %s", i, last.Model, last.Body)
		}
		if !bytes.Contains(payload, []byte("ordinary answer")) || bytes.Contains(payload, []byte("[ACP]")) {
			t.Fatalf("request %d answered with %s", i, payload)
		}
		for _, record := range summaries {
			if record["outcome"] == "saved" {
				t.Fatalf("request %d claimed a fold without a segment: %v", i, record)
			}
		}
	}
	if ops["tool"] != 0 {
		t.Fatalf("an empty segment plan still reached the compress tool: %v", ops)
	}

	// A real overflow after a filtered plan tries the required plan once with
	// that same empty range, then answers with the provider's own refusal. No
	// summarizer runs, so the observable error is unchanged.
	overflowHost := &hostTrace{answer: func(hostModelRequest) hostModelResponse {
		return hostModelResponse{StatusCode: http.StatusBadRequest, Body: []byte(`{"error":{"code":"context_length_exceeded","message":"prompt is too long"}}`)}
	}}
	overflowOps, overflowSummaries := map[string]int{}, []map[string]any{}
	overflowTurn := summaryTurn(t, overflowHost, overflowOps, &overflowSummaries, map[string]any{"body": json.RawMessage(prepared), "foldRecommended": true, "summaryModel": "summary-alias"}, nil)
	_, failure := overflowTurn.run(context.Background(), nil)
	if failure == nil || failure.Code != "context_length_exceeded" || failure.HTTPStatus != http.StatusBadRequest {
		t.Fatalf("failure = %+v", failure)
	}
	if len(overflowHost.requests) != 1 || overflowHost.requests[0].Model != "conversation-model" {
		t.Fatalf("an overflow after a filtered plan was retried: %v", overflowHost.models())
	}
	if overflowOps["overflow"] != 2 {
		t.Fatalf("the required plan was not tried once after the empty advisory one: %v", overflowOps)
	}
	if overflowOps["tool"] != 0 {
		t.Fatalf("an overflow after a filtered plan still reached the compress tool: %v", overflowOps)
	}
	for _, record := range overflowSummaries {
		if record["outcome"] == "saved" {
			t.Fatalf("an overflow after a filtered plan claimed a fold: %v", record)
		}
	}
}

func TestInvalidSummaryStopsBeforeSecondPaidPart(t *testing.T) {
	const prepared = `{"model":"conversation-model","messages":[{"role":"user","content":"resume"}]}`
	for _, tc := range []struct {
		name     string
		text     string
		feedback string
		ok       bool
		local    bool
		reason   summaryRejection
	}{
		{name: "UTF-16 exact bound plus a separate title", text: strings.Repeat("😀", 10_000), ok: true, local: true},
		{name: "UTF-16 one unit over", text: strings.Repeat("😀", 10_000) + "a", reason: summaryOverLimit},
		{name: "escaped BMP text at bound", text: `"` + strings.Repeat("界\\", 9_999) + `"`, ok: true, local: true},
		{name: "first part below minimum after title extraction", text: strings.Repeat("x", 49), feedback: "Summary too short", local: true},
		{name: "first part loses required identifier", text: "Facts: the build failed under the same previous configuration.", feedback: "The summary omitted a concrete identifier", local: true},
		{name: "first part exhausts the whole batch estimate", text: strings.Repeat("決", 3000), feedback: "The summaries already use at least as much context", local: true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			aux, main := 0, 0
			host := &hostTrace{titleSegment: "m00001", requiredRefs: map[string][]string{"m00001": {"E_BUILD_FAILED"}}, answer: func(req hostModelRequest) hostModelResponse {
				if req.Model == "summary-alias" {
					aux++
					if aux == 1 {
						return chatAnswer("Session title: Check published artifacts\n" + tc.text)
					}
					return chatAnswer("Facts: the second segment retained the relevant decisions.")
				}
				main++
				if main == 1 {
					return hostModelResponse{StatusCode: http.StatusBadRequest, Body: []byte(`{"error":{"code":"context_length_exceeded","message":"prompt is too long"}}`)}
				}
				return chatAnswer("Continue using the confirmed fold.")
			}}
			host.partFeedback = func(text string, refs []string) string {
				if text != tc.text || strings.Join(refs, ",") != "E_BUILD_FAILED" {
					t.Errorf("the validator did not receive the original part after title extraction and the plan's literals")
				}
				return tc.feedback
			}
			ops, summaries := map[string]int{}, []map[string]any{}
			turn := summaryTurn(t, host, ops, &summaries, map[string]any{"body": json.RawMessage(prepared), "summaryModel": "summary-alias"}, []overflowSection{{"m00001", "m00002", "first segment"}, {"m00003", "m00004", "second segment"}})
			body, failure := turn.run(context.Background(), nil)
			if (ops["validateSummaryPart"] == 1) != tc.local || ops["validateSummaryPart"] > 1 {
				t.Fatalf("unexpected local checks: %v", ops)
			}
			if tc.ok {
				if failure != nil || aux != 2 || main != 2 || ops["tool"] != 1 || !bytes.Contains(body, []byte("confirmed fold")) {
					t.Fatalf("valid plan did not replay: failure=%+v calls=%v ops=%v body=%s", failure, host.models(), ops, body)
				}
				return
			}
			if failure == nil || failure.Code != "summary_unavailable" || aux != 1 || main != 1 || ops["tool"] != 0 || len(summaries) != 1 || summaries[0]["outcome"] != "failed" || summaries[0]["rejection"] != tc.reason {
				t.Fatalf("unusable part spent extra quota or wrote a fold: failure=%+v calls=%v ops=%v outcomes=%v", failure, host.models(), ops, summaries)
			}
		})
	}
}

func TestResponsesDiagnosticWriteFailureDoesNotBlockThePreparedTurn(t *testing.T) {
	const original = `{"model":"fixture","stream":true,"store":true,"input":"original unused context"}`
	const prepared = `{"model":"fixture","stream":true,"store":true,"input":"prepared route","prompt_cache_key":"keep","tools":[{"type":"function","name":"lookup","parameters":{"type":"object"}}]}`
	const empty = `{"status":"completed","output":[{"type":"message","content":[{"type":"refusal","refusal":"cannot summarize"}]}]}`
	for _, tc := range []struct {
		name     string
		answer   string
		status   int
		required bool
		reason   summaryRejection
	}{
		{name: "refusal-only output", answer: empty, reason: summaryNoVisibleText},
		{name: "oversized output", answer: `{"status":"completed","output":[{"type":"message","content":[{"type":"output_text","text":"` + strings.Repeat("😀", 30) + `a"}]}]}`, reason: summaryOverLimit},
		{name: "missing commit acknowledgement", answer: `{"status":"completed","output":[{"type":"message","content":[{"type":"output_text","text":"` + strings.Repeat("x", 60) + `"}]}]}`, status: 503},
		{name: "required refusal", answer: empty, required: true, status: 422, reason: summaryNoVisibleText},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var aux, main, diagnostics, commits int
			frames := answerEvents()
			p := newPlugin(func(method string, payload, into any) *rpcError {
				switch method {
				case hostModelExecute:
					aux++
					body := payload.(hostModelRequest).Body
					if !bytes.Contains(body, []byte(`"store":false`)) || bytes.Contains(body, []byte("prepared route")) {
						t.Errorf("the summary carried caller state")
					}
					*into.(*hostModelResponse) = hostModelResponse{StatusCode: 200, Body: []byte(tc.answer)}
				case hostModelExecuteStream:
					main++
					if got := payload.(hostModelRequest).Body; !bytes.Equal(got, []byte(prepared)) {
						t.Errorf("first main call lost prepared history or cache identity: %s", got)
					}
					if tc.required {
						*into.(*hostModelResponse) = hostModelResponse{StatusCode: 400, Body: []byte(`{"error":{"code":"context_length_exceeded"}}`)}
					} else {
						*into.(*hostModelResponse) = hostModelResponse{StatusCode: 200, StreamID: "main"}
					}
				case hostModelStreamRead:
					*into.(*hostModelStreamChunk) = hostModelStreamChunk{Payload: frames[0], Done: len(frames) == 1}
					frames = frames[1:]
				}
				return nil
			})
			t.Cleanup(p.shutdown)
			p.startEngine = func(context.Context, context.Context) (engine, error) {
				return lifecycleWorker(t, func(op string, fields map[string]json.RawMessage) (any, string) {
					switch op {
					case "prepare":
						return map[string]any{"body": json.RawMessage(prepared), "foldRecommended": !tc.required}, ""
					case "overflow":
						return map[string]any{"segments": []overflowSection{{"m00001", "m00002", "older report"}}, "maxSummaryLength": 60}, ""
					case "summaryAttempt", "validateSummaryPart":
						if tc.reason != "" && string(fields["rejection"]) == `"`+string(tc.reason)+`"` {
							diagnostics++
							if fields["model"] != nil || fields["summary"] != nil {
								t.Error("caller-model diagnostics must not ship a model alias or text")
							}
							// Additive: the operation's own receipt still names what
							// this failed attempt actually sent.
							if fields["foldReceipt"] == nil {
								t.Error("a failed caller-model summary reported no receipt")
							}
							return nil, "cannot persist the diagnostic"
						}
					case "tool":
						commits++
						return nil, "commit acknowledgement lost"
					}
					return map[string]any{}, ""
				}), nil
			}
			turn := kernelTurn{p: p, req: executorRequest{Model: "fixture", Format: responses, SourceFormat: responses, Stream: true}, session: strings.Repeat("a", 64), original: []byte(original)}
			var visible bytes.Buffer
			_, failure := turn.run(context.Background(), func(b []byte) error { _, err := visible.Write(b); return err })
			if aux != 1 {
				t.Fatalf("got %d auxiliary calls", aux)
			}
			if tc.status == 0 {
				if failure != nil || main != 1 || commits != 0 || diagnostics != 1 || !bytes.Contains(visible.Bytes(), []byte("resp_protected")) {
					t.Fatalf("working turn not delivered: err=%+v main=%d commits=%d diagnostics=%d visible=%q", failure, main, commits, diagnostics, visible.Bytes())
				}
			} else if failure == nil || failure.HTTPStatus != tc.status || tc.required && (main != 1 || commits != 0 || diagnostics != 1) || !tc.required && (main != 0 || commits != 1 || diagnostics != 0) {
				t.Fatalf("incorrect error route: failure=%+v main=%d commits=%d diagnostics=%d", failure, main, commits, diagnostics)
			}
		})
	}
}

func TestCallerOwnedCompressPreservesTheOriginalOverflow(t *testing.T) {
	const body = `{"model":"conversation-model","messages":[{"role":"user","content":"resume"}],"tools":[{"type":"function","function":{"name":"compress","parameters":{"type":"object"}}}]}`
	for _, model := range []string{"", "summary-alias"} {
		for _, recommended := range []bool{false, true} {
			provider := hostModelResponse{StatusCode: http.StatusBadRequest, Body: []byte(`{"error":{"code":"context_length_exceeded","message":"prompt is too long"}}`)}
			host := &hostTrace{answer: func(req hostModelRequest) hostModelResponse { return provider }}
			ops, summaries := map[string]int{}, []map[string]any{}
			turn := summaryTurn(t, host, ops, &summaries, map[string]any{"body": json.RawMessage(body), "summaryModel": model, "foldRecommended": recommended}, []overflowSection{{"m00001", "m00002", "old history"}})
			turn.original = []byte(body)
			turn.client = toolNames(turn.original)
			_, failure := turn.run(context.Background(), nil)
			expected := providerFailure(provider)
			if failure == nil || failure.Code != expected.Code || failure.HTTPStatus != expected.HTTPStatus || failure.Message != expected.Message || len(host.requests) != 1 || ops["overflow"] != 0 || ops["tool"] != 0 {
				t.Fatalf("caller-owned compress changed the original failure: summaryModel=%q recommendation=%v failure=%+v calls=%v ops=%v", model, recommended, failure, host.models(), ops)
			}
		}
	}
}

func TestRealOverflowWithoutADedicatedFoldRefusesWithoutRetrying(t *testing.T) {
	host := &hostTrace{answer: func(req hostModelRequest) hostModelResponse {
		if req.Model == "summary-alias" {
			return hostModelResponse{StatusCode: http.StatusBadGateway, Body: []byte(`{"error":{"message":"synthetic"}}`)}
		}
		return hostModelResponse{StatusCode: http.StatusBadRequest, Body: []byte(`{"error":{"code":"context_length_exceeded","message":"prompt is too long"}}`)}
	}}
	ops, summaries := map[string]int{}, []map[string]any{}
	turn := summaryTurn(t, host, ops, &summaries, map[string]any{"body": json.RawMessage(`{"model":"conversation-model","messages":[{"role":"user","content":"hi"}]}`), "foldRecommended": false, "summaryModel": "summary-alias"}, []overflowSection{{"m00001", "m00002", "old segment"}})
	_, failure := turn.run(context.Background(), nil)
	if failure == nil || failure.HTTPStatus != http.StatusRequestEntityTooLarge || failure.Code != "summary_unavailable" {
		t.Fatalf("failure = %+v", failure)
	}
	if got := strings.Join(host.models(), ","); got != "conversation-model,summary-alias" {
		t.Fatalf("an overflow retried summary or substituted the model: %s", got)
	}
	if ops["tool"] != 0 {
		t.Fatalf("a refused summary recorded a block: %v", ops)
	}
	if len(summaries) != 1 || summaries[0]["outcome"] != "failed" {
		t.Fatalf("summary record = %v", summaries)
	}
}

// An advisory plan that finds no safe range spends only its own attempt. The
// conversation model's real context rejection then gets the required plan once,
// and only a confirmed commit of that fold allows the single main retry. The
// callback order proves each of those steps happened exactly once.
func TestEmptyAdvisoryPlanLeavesTheRequiredRecoveryForARealOverflow(t *testing.T) {
	const prepared = `{"model":"conversation-model","messages":[{"role":"user","content":"prepared-safe-turn"}]}`
	var calls []string
	mainCalls := 0
	host := &hostTrace{answer: func(req hostModelRequest) hostModelResponse {
		if req.Model == "summary-alias" {
			calls = append(calls, "summary")
			return chatAnswer("Facts: the caller asked for a bounded summary.")
		}
		calls = append(calls, "main")
		mainCalls++
		if mainCalls == 1 {
			return hostModelResponse{StatusCode: http.StatusBadRequest, Body: []byte(`{"error":{"code":"context_length_exceeded","message":"prompt is too long"}}`)}
		}
		return chatAnswer("final answer")
	}}
	ops, summaries := map[string]int{}, []map[string]any{}
	// The first plan is advisory and empty; the required plan has one range.
	turn := planTurn(t, host, ops, &summaries, map[string]any{"body": json.RawMessage(prepared), "foldRecommended": true, "summaryModel": "summary-alias"}, func(proactive bool) []overflowSection {
		if proactive {
			return nil
		}
		return []overflowSection{{"m00001", "m00002", "old segment"}}
	})
	payload, failure := turn.run(context.Background(), nil)
	if failure != nil {
		t.Fatal(failure)
	}
	if got := strings.Join(calls, ","); got != "main,summary,main" {
		t.Fatalf("callback order = %s", got)
	}
	if got := strings.Join(host.models(), ","); got != "conversation-model,summary-alias,conversation-model" {
		t.Fatalf("model order = %s", got)
	}
	if ops["overflow"] != 2 || ops["tool"] != 1 || ops["summaryAttempt"] != 2 {
		t.Fatalf("kernel ops = %v", ops)
	}
	// The empty advisory plan asked no summarizer, so the only records are the
	// worker's own "skipped" note for it and the "saved" fold of the required one.
	if len(summaries) != 2 || summaries[0]["outcome"] != "skipped" || summaries[1]["model"] != "summary-alias" || summaries[1]["outcome"] != "saved" {
		t.Fatalf("summary records = %v", summaries)
	}
	if !bytes.Contains(payload, []byte("final answer")) || !bytes.Contains(payload, []byte("[ACP] Compressed m00001-m00002 into 1 block(s).")) {
		t.Fatalf("answer or confirmed fold marker missing: %s", payload)
	}
	// The empty advisory plan asked no summarizer, so no summary call may be
	// attributed to it.
	if len(host.requests) != 3 || !bytes.Contains(host.requests[1].Body, []byte("old segment")) {
		t.Fatalf("summary did not read the required range: %d", len(host.requests))
	}

	// Now the main retry itself overflows. Both modes are spent, so the provider's
	// rejection is answered as it came: no third plan, no second summary, no
	// second retry.
	exhaustedCalls := 0
	exhausted := &hostTrace{answer: func(req hostModelRequest) hostModelResponse {
		if req.Model == "summary-alias" {
			return chatAnswer("Facts: the caller asked for a bounded summary.")
		}
		exhaustedCalls++
		return hostModelResponse{StatusCode: http.StatusBadRequest, Body: []byte(`{"error":{"code":"context_length_exceeded","message":"prompt is too long"}}`)}
	}}
	exhaustedOps, exhaustedSummaries := map[string]int{}, []map[string]any{}
	exhaustedTurn := planTurn(t, exhausted, exhaustedOps, &exhaustedSummaries, map[string]any{"body": json.RawMessage(prepared), "foldRecommended": true, "summaryModel": "summary-alias"}, func(proactive bool) []overflowSection {
		if proactive {
			return nil
		}
		return []overflowSection{{"m00001", "m00002", "old segment"}}
	})
	_, refusal := exhaustedTurn.run(context.Background(), nil)
	if refusal == nil || refusal.Code != "context_length_exceeded" || refusal.HTTPStatus != http.StatusBadRequest {
		t.Fatalf("failure = %+v", refusal)
	}
	if exhaustedCalls != 2 || len(exhausted.requests) != 3 {
		t.Fatalf("a spent pair of attempts was retried: %d mains, %v", exhaustedCalls, exhausted.models())
	}
	if exhaustedOps["overflow"] != 2 || exhaustedOps["tool"] != 1 {
		t.Fatalf("kernel ops = %v", exhaustedOps)
	}
}
