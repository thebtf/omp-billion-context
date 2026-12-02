package main

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"strings"
	"testing"
)

// groupedTurn drives the required recovery path through the production turn: the
// worker reports no advisory fold, the conversation model refuses once with a
// context-length error, and the required plan then carries the grouping.
func groupedTurn(t *testing.T, host *hostTrace, ops map[string]int, summaries *[]map[string]any, plan func(proactive bool) ([]overflowSection, []int)) *kernelTurn {
	t.Helper()
	plug := newPlugin(host.call)
	t.Cleanup(plug.shutdown)
	plug.startEngine = func(context.Context, context.Context) (engine, error) {
		return lifecycleWorker(t, func(op string, request map[string]json.RawMessage) (any, string) {
			ops[op]++
			switch op {
			case "prepare":
				return map[string]any{"body": json.RawMessage(`{"model":"conversation-model","messages":[{"role":"user","content":"prepared-safe-turn"}]}`), "summaryModel": "summary-alias"}, ""
			case "overflow":
				var proactive bool
				_ = json.Unmarshal(request["proactive"], &proactive)
				segments, sizes := plan(proactive)
				result := map[string]any{"segments": segments, "maxSummaryLength": 20_000, "requiredRefs": host.requiredRefs, "sourceTokens": 50_000}
				if len(sizes) > 0 {
					result["groupSizes"] = sizes
				}
				return result, ""
			case "validateSummaryPart":
				var text string
				var refs []string
				var parts []struct {
					Summary      string
					RequiredRefs []string `json:"requiredRefs"`
				}
				_ = json.Unmarshal(request["summary"], &text)
				_ = json.Unmarshal(request["requiredRefs"], &refs)
				grouped := json.Unmarshal(request["parts"], &parts) == nil && len(parts) > 0
				feedback := ""
				if host.partFeedback != nil {
					if grouped {
						for _, part := range parts {
							if feedback = host.partFeedback(part.Summary, part.RequiredRefs); feedback != "" {
								break
							}
						}
					} else {
						feedback = host.partFeedback(text, refs)
					}
				}
				if !grouped && text == "" {
					t.Error("a singleton validation call carried no part text")
				}
				return map[string]any{"ok": feedback == "", "feedback": feedback, "usedTokens": 100}, ""
			case "tool":
				return map[string]any{"ok": true, "feedback": "Compressed older assistant work into 1 block(s).", "marker": "[ACP] Compressed older assistant work into 1 block(s)."}, ""
			case "summaryAttempt":
				var model, outcome string
				var reason summaryRejection
				_ = json.Unmarshal(request["model"], &model)
				_ = json.Unmarshal(request["outcome"], &outcome)
				_ = json.Unmarshal(request["rejection"], &reason)
				*summaries = append(*summaries, map[string]any{"model": model, "outcome": outcome, "rejection": reason})
				return map[string]any{}, ""
			default:
				return map[string]any{}, ""
			}
		}), nil
	}
	return &kernelTurn{
		p:        plug,
		req:      executorRequest{Model: "conversation-model", Format: chat, SourceFormat: chat, HostCallbackID: "cb", Headers: http.Header{"Authorization": {"Bearer caller"}}, Metadata: map[string]any{"caller_scope": "owner", "request_path": paths[chat]}},
		session:  strings.Repeat("a", 64),
		client:   map[string]bool{},
		original: []byte(`{"model":"conversation-model","messages":[{"role":"user","content":"caller-private-turn"}]}`),
	}
}

// pairReply answers one excerpt request the way the standalone responder does:
// with the first fragment ID of every source array. The reply names only IDs, so
// it can only refer to text the caller itself supplied.
func pairReply(req hostModelRequest) (hostModelResponse, bool) {
	var body struct {
		Messages []struct{ Content string }
	}
	if json.Unmarshal(req.Body, &body) != nil || len(body.Messages) == 0 {
		return hostModelResponse{}, false
	}
	content := body.Messages[len(body.Messages)-1].Content
	if !strings.HasPrefix(content, excerptPromptPrefix) {
		return hostModelResponse{}, false
	}
	var parts [][]excerptFragment
	if json.Unmarshal([]byte(strings.TrimPrefix(content, excerptPromptPrefix)), &parts) != nil {
		return hostModelResponse{}, false
	}
	keep := make([][]string, len(parts))
	for side, fragments := range parts {
		keep[side] = []string{fragments[0].ID}
	}
	answer, _ := json.Marshal(map[string][][]string{"keep": keep})
	return chatAnswer(string(answer)), true
}

func overflowRefusal() hostModelResponse {
	return hostModelResponse{StatusCode: http.StatusBadRequest, Body: []byte(`{"error":{"code":"context_length_exceeded","message":"prompt is too long"}}`)}
}

// userContent reads the prompt an auxiliary body carries, so an assertion sees
// the text the provider saw rather than its JSON escaping. The standalone form
// keeps its instruction in a separate field, and both belong to the request.
func userContent(t *testing.T, req hostModelRequest) string {
	t.Helper()
	var body struct {
		Messages []struct {
			Role    string
			Content string
		}
	}
	if json.Unmarshal(req.Body, &body) == nil && len(body.Messages) > 0 {
		var b strings.Builder
		for _, message := range body.Messages {
			b.WriteString(message.Content)
			b.WriteString("\n")
		}
		return b.String()
	}
	var single struct{ System, Input, Instructions string }
	if json.Unmarshal(req.Body, &single) == nil {
		return single.System + single.Instructions + single.Input
	}
	t.Fatalf("unreadable auxiliary body: %s", req.Body)
	return ""
}

func rangeSegments(count int, body string) []overflowSection {
	segments := make([]overflowSection, count)
	for i := range segments {
		id := fmt.Sprintf("m%05d", 2*(i+1))
		segments[i] = overflowSection{id, id, body}
	}
	return segments
}

func TestGroupedRequiredPlanPacksTwoRangesIntoOnePaidRequest(t *testing.T) {
	first := strings.Repeat("STORED_HISTORY_1 ", 400)
	second := strings.Repeat("STORED_HISTORY_3 ", 400)
	third := "the third range keeps its own decision"
	segments := []overflowSection{{"m00002", "m00002", first}, {"m00004", "m00004", second}, {"m00006", "m00006", third}}
	main := 0
	host := &hostTrace{answer: func(req hostModelRequest) hostModelResponse {
		if req.Model == "conversation-model" {
			if main++; main == 1 {
				return overflowRefusal()
			}
			return chatAnswer("ordinary answer")
		}
		if reply, ok := pairReply(req); ok {
			return reply
		}
		if bytes.Contains(req.Body, []byte(third)) {
			return chatAnswer("Facts: the third range kept its decision.")
		}
		t.Fatalf("unexpected auxiliary request: %s", req.Body)
		return chatAnswer("")
	}}
	ops, summaries := map[string]int{}, []map[string]any{}
	turn := groupedTurn(t, host, ops, &summaries, func(proactive bool) ([]overflowSection, []int) {
		if proactive {
			return nil, nil
		}
		return segments, []int{2, 1}
	})
	payload, failure := turn.run(context.Background(), nil)
	if failure != nil {
		t.Fatal(failure)
	}
	// One grouped request for the first two ranges, one singleton for the third,
	// and the conversation model twice: the refusal and the recovered answer.
	if got := strings.Join(host.models(), ","); got != "conversation-model,summary-alias,summary-alias,conversation-model" {
		t.Fatalf("model order = %s", got)
	}
	grouped := host.requests[1]
	prompt := userContent(t, grouped)
	if !strings.Contains(prompt, excerptPromptPrefix) || !strings.Contains(prompt, "STORED_HISTORY_1 ") || !strings.Contains(prompt, "STORED_HISTORY_3 ") {
		t.Fatalf("the grouped request did not carry its two ranges: %s", prompt)
	}
	if bytes.Contains(grouped.Body, []byte(third)) {
		t.Fatalf("the grouped request carried a range from another group: %s", grouped.Body)
	}
	alone := userContent(t, host.requests[2])
	if strings.HasPrefix(alone, excerptPromptPrefix) || !strings.Contains(alone, third) || !strings.Contains(alone, "Facts:") {
		t.Fatalf("the singleton request was not the ordinary summary form: %s", alone)
	}
	// The grouped job is validated once as a whole; the final singleton range has
	// nothing left pending, so it goes straight into the fold request.
	if ops["tool"] != 1 || ops["validateSummaryPart"] != 1 {
		t.Fatalf("the grouped job was not validated exactly once: %v", ops)
	}
	if !bytes.Contains(payload, []byte("[ACP] Compressed older assistant work into 1 block(s).")) {
		t.Fatalf("the confirmed fold was not announced: %s", payload)
	}
	if len(summaries) != 1 || summaries[0]["outcome"] != "saved" {
		t.Fatalf("summary record = %v", summaries)
	}
}

func TestGroupedReplyFromAnotherRangeCommitsNothing(t *testing.T) {
	segments := []overflowSection{
		{"m00002", "m00002", strings.Repeat("STORED_HISTORY_1 ", 400)},
		{"m00004", "m00004", strings.Repeat("STORED_HISTORY_3 ", 400)},
	}
	host := &hostTrace{answer: func(req hostModelRequest) hostModelResponse {
		if req.Model == "conversation-model" {
			return overflowRefusal()
		}
		// Both IDs exist in the request; only the order makes them range-specific.
		if _, ok := pairReply(req); ok {
			return chatAnswer(`{"keep":[["b0"],["a0"]]}`)
		}
		return chatAnswer("Facts: retained.")
	}}
	ops, summaries := map[string]int{}, []map[string]any{}
	turn := groupedTurn(t, host, ops, &summaries, func(proactive bool) ([]overflowSection, []int) {
		if proactive {
			return nil, nil
		}
		return segments, []int{2}
	})
	if _, failure := turn.run(context.Background(), nil); failure == nil || failure.Code != "summary_unavailable" || failure.HTTPStatus != http.StatusRequestEntityTooLarge {
		t.Fatalf("a cross-range reply did not refuse: %+v", failure)
	}
	if len(host.requests) != 2 || host.requests[1].Model != "summary-alias" {
		t.Fatalf("a cross-range reply was retried or replaced: %v", host.models())
	}
	if ops["tool"] != 0 || ops["validateSummaryPart"] != 0 {
		t.Fatalf("a cross-range reply reached the fold: %v", ops)
	}
	for _, record := range summaries {
		if record["outcome"] == "saved" {
			t.Fatalf("a cross-range reply claimed a fold: %v", record)
		}
	}
}

func TestGroupedJobIsRefusedBeforePaymentWhenItCannotBeRepresented(t *testing.T) {
	segments := []overflowSection{
		{"m00002", "m00002", strings.Repeat(`"`, 60000)},
		{"m00004", "m00004", strings.Repeat("STORED_HISTORY_3 ", 400)},
	}
	host := &hostTrace{answer: func(req hostModelRequest) hostModelResponse {
		if req.Model == "conversation-model" {
			return overflowRefusal()
		}
		t.Fatalf("an unrepresentable group still reached the provider: %s", req.Body)
		return chatAnswer("")
	}}
	ops, summaries := map[string]int{}, []map[string]any{}
	turn := groupedTurn(t, host, ops, &summaries, func(proactive bool) ([]overflowSection, []int) {
		if proactive {
			return nil, nil
		}
		return segments, []int{2}
	})
	if _, failure := turn.run(context.Background(), nil); failure == nil || failure.HTTPStatus != http.StatusRequestEntityTooLarge {
		t.Fatalf("an unrepresentable group did not refuse: %+v", failure)
	}
	if len(host.requests) != 1 || ops["tool"] != 0 || ops["validateSummaryPart"] != 0 {
		t.Fatalf("an unrepresentable group was paid for: %v %v", host.models(), ops)
	}
}

func TestGroupedValidationRefusesAnImpossiblePlanBeforeAnySend(t *testing.T) {
	for name, tc := range map[string]struct {
		ranges int
		sizes  []int
	}{
		"nine groups":                  {9, []int{1, 1, 1, 1, 1, 1, 1, 1, 1}},
		"seventeen parts in one group": {17, []int{17}},
		"sizes that do not cover them": {3, []int{2}},
		"a group of zero parts":        {9, []int{0, 9}},
		"a group past the last range":  {9, []int{1, 9}},
	} {
		t.Run(name, func(t *testing.T) {
			segments := rangeSegments(tc.ranges, "range body")
			sizes := tc.sizes
			host := &hostTrace{answer: func(req hostModelRequest) hostModelResponse {
				if req.Model == "conversation-model" {
					return overflowRefusal()
				}
				t.Fatalf("an invalid grouping reached the provider: %s", req.Body)
				return chatAnswer("")
			}}
			ops, summaries := map[string]int{}, []map[string]any{}
			turn := groupedTurn(t, host, ops, &summaries, func(proactive bool) ([]overflowSection, []int) {
				if proactive {
					return nil, nil
				}
				return segments, sizes
			})
			if _, failure := turn.run(context.Background(), nil); failure == nil || failure.Code != "invalid_projection" || failure.HTTPStatus != http.StatusBadGateway {
				t.Fatalf("an invalid grouping was accepted: %+v", failure)
			}
			if len(host.requests) != 1 || ops["tool"] != 0 {
				t.Fatalf("an invalid grouping was acted on: %v %v", host.models(), ops)
			}
		})
	}
}

func TestUngroupedNineRangePlanStaysRefused(t *testing.T) {
	host := &hostTrace{answer: func(req hostModelRequest) hostModelResponse {
		if req.Model == "conversation-model" {
			return overflowRefusal()
		}
		t.Fatalf("an ungrouped nine-range plan reached the provider: %s", req.Body)
		return chatAnswer("")
	}}
	ops, summaries := map[string]int{}, []map[string]any{}
	turn := groupedTurn(t, host, ops, &summaries, func(proactive bool) ([]overflowSection, []int) {
		if proactive {
			return nil, nil
		}
		return rangeSegments(9, "range body"), nil
	})
	if _, failure := turn.run(context.Background(), nil); failure == nil || failure.Code != "invalid_projection" {
		t.Fatalf("nine ungrouped ranges were not refused: %+v", failure)
	}
	if len(host.requests) != 1 || ops["tool"] != 0 {
		t.Fatalf("nine ungrouped ranges were acted on: %v %v", host.models(), ops)
	}
}

func TestSingletonRequiredPlanKeepsItsOwnShape(t *testing.T) {
	segments := []overflowSection{{"m00002", "m00002", "first body"}, {"m00004", "m00004", "second body"}}
	main := 0
	host := &hostTrace{answer: func(req hostModelRequest) hostModelResponse {
		if req.Model == "conversation-model" {
			if main++; main == 1 {
				return overflowRefusal()
			}
			return chatAnswer("ordinary answer")
		}
		switch {
		case strings.Contains(userContent(t, req), "first body"):
			return chatAnswer("Facts: the first decision was kept.")
		case strings.Contains(userContent(t, req), "second body"):
			return chatAnswer("Facts: the second decision was kept.")
		}
		t.Fatalf("unexpected auxiliary request: %s", req.Body)
		return chatAnswer("")
	}}
	ops, summaries := map[string]int{}, []map[string]any{}
	turn := groupedTurn(t, host, ops, &summaries, func(proactive bool) ([]overflowSection, []int) {
		if proactive {
			return nil, nil
		}
		return segments, nil
	})
	if _, failure := turn.run(context.Background(), nil); failure != nil {
		t.Fatal(failure)
	}
	for _, request := range host.requests[1:] {
		if bytes.Contains(request.Body, []byte(excerptPromptPrefix)) {
			t.Fatalf("an ungrouped plan used the paired prompt: %s", request.Body)
		}
	}
	if ops["validateSummaryPart"] != 1 || ops["tool"] != 1 {
		t.Fatalf("the ungrouped plan changed its validation shape: %v", ops)
	}
}

// A Claude answer that arrives empty as JSON costs a second, streamed request.
// That retry is charged, so a recovery that can no longer complete stops instead
// of paying for a run that must end in a refusal anyway.
func TestClaudeEmptyAnswerChargesTheDispatchBudget(t *testing.T) {
	var tracked []string
	streamFrames := [][]byte{
		[]byte(`{"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"{\"keep\":[[\"a0\"],[\"b0\"]]}"}}`),
		[]byte(`{"type":"message_delta","delta":{"stop_reason":"end_turn"}}`),
		[]byte(`{"type":"message_stop"}`),
	}
	streamAt := 0
	p := newPlugin(func(method string, payload, into any) *rpcError {
		switch method {
		case hostModelExecute:
			req := payload.(hostModelRequest)
			tracked = append(tracked, req.Model)
			if req.Model == "conversation-model" {
				*into.(*hostModelResponse) = overflowRefusal()
				return nil
			}
			// A legal Claude body that carries no visible text.
			*into.(*hostModelResponse) = hostModelResponse{StatusCode: http.StatusOK, Body: []byte(`{"stop_reason":"end_turn","content":[]}`)}
			return nil
		case hostModelExecuteStream:
			req := payload.(hostModelRequest)
			tracked = append(tracked, req.Model)
			*into.(*hostModelResponse) = hostModelResponse{StatusCode: http.StatusOK, StreamID: "aux"}
			return nil
		case hostModelStreamRead:
			chunk := into.(*hostModelStreamChunk)
			if streamAt >= len(streamFrames) {
				chunk.Done = true
				return nil
			}
			chunk.Payload = streamFrames[streamAt]
			chunk.Done = streamAt == len(streamFrames)-1
			streamAt++
			return nil
		}
		return nil
	})
	t.Cleanup(p.shutdown)
	p.startEngine = func(context.Context, context.Context) (engine, error) {
		return lifecycleWorker(t, func(op string, request map[string]json.RawMessage) (any, string) {
			switch op {
			case "prepare":
				return map[string]any{"body": json.RawMessage(`{"model":"conversation-model","messages":[{"role":"user","content":"prepared-safe-turn"}]}`), "summaryModel": "summary-alias"}, ""
			case "overflow":
				return map[string]any{"segments": rangeSegments(9, strings.Repeat("range body ", 200)), "groupSizes": []int{2, 1, 1, 1, 1, 1, 1, 1}, "maxSummaryLength": 20_000, "sourceTokens": 50_000}, ""
			case "tool":
				t.Error("an exhausted recovery committed a fold")
			}
			return map[string]any{}, ""
		}), nil
	}
	turn := kernelTurn{
		p:        p,
		req:      executorRequest{Model: "conversation-model", Format: claude, SourceFormat: claude, HostCallbackID: "cb", Metadata: map[string]any{"caller_scope": "owner", "request_path": paths[claude]}},
		session:  strings.Repeat("a", 64),
		original: []byte(`{"model":"conversation-model","messages":[{"role":"user","content":"hi"}]}`),
	}
	_, failure := turn.run(context.Background(), nil)
	// The first group paid for an empty JSON answer. A streamed retry would leave
	// too few sends for the seven jobs still planned, so it is not paid for and
	// no other range is attempted.
	if failure == nil || failure.Code != "summary_unavailable" || failure.HTTPStatus != http.StatusRequestEntityTooLarge {
		t.Fatalf("an exhausted budget did not refuse: %+v", failure)
	}
	if got := strings.Join(tracked, ","); got != "conversation-model,summary-alias" {
		t.Fatalf("a doomed recovery kept paying: %s (failure %+v)", got, failure)
	}
}
