package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"strings"
)

type kernelToolCall struct {
	Name string
	Args json.RawMessage
	ID   string
}
type kernelRound struct {
	Calls        []kernelToolCall
	External     bool
	Visible      bool
	OutputTokens *int64
	Answer       *handoffAnswer
}

func privateTool(name string, client map[string]bool) bool {
	return (name == "compress" || name == "acp_status") && !client[name]
}

func toolNames(body []byte) map[string]bool {
	var b struct {
		Tools []struct {
			Name     string
			Function struct{ Name string }
		}
	}
	_ = json.Unmarshal(body, &b)
	names := make(map[string]bool, len(b.Tools))
	for _, t := range b.Tools {
		if t.Function.Name != "" {
			names[t.Function.Name] = true
		} else {
			names[t.Name] = true
		}
	}
	return names
}

func toolArgs(raw any) json.RawMessage {
	if s, ok := raw.(string); ok {
		if json.Valid([]byte(s)) {
			return json.RawMessage(s)
		}
		return json.RawMessage(`{}`)
	}
	b, _ := json.Marshal(raw)
	return b
}

var errUnfinishedPrivate = errors.New("provider did not complete the private tool call")

func kernelJSON(format protocol, data []byte, client map[string]bool, marker string, opt ...bool) (kernelRound, []byte, error) {
	var msg map[string]any
	dec := json.NewDecoder(bytes.NewReader(data))
	dec.UseNumber()
	if dec.Decode(&msg) != nil || msg == nil {
		return kernelRound{}, nil, errors.New("invalid provider response")
	}
	r := kernelRound{}
	// Capture is opt-in: a turn without a saved tail copies no answer text. It
	// runs before any visibility marker is added, so the copy is the provider's
	// own visible output.
	var answer handoffAnswer
	capture := len(opt) > 0 && opt[0]
	if capture {
		answer.read(format, msg)
	}
	changed := false
	unfinished := false
	str := func(o map[string]any, key string) string { s, _ := o[key].(string); return s }
	prefix := func(o map[string]any, key string) {
		if text, ok := o[key].(string); ok && text != "" {
			r.Visible = true
			if marker != "" {
				o[key] = marker + "\n" + text
				marker = ""
				changed = true
			}
		}
	}
	filter := func(items []any, kind protocol) []any {
		out := make([]any, 0, len(items))
		for _, item := range items {
			o, _ := item.(map[string]any)
			name, id, args := "", "", any(nil)
			switch kind {
			case chat:
				fn, _ := o["function"].(map[string]any)
				name, id, args = str(fn, "name"), str(o, "id"), fn["arguments"]
			case claude:
				if str(o, "type") == "tool_use" {
					name, id, args = str(o, "name"), str(o, "id"), o["input"]
				} else if str(o, "type") == "text" {
					prefix(o, "text")
				}
			case responses:
				if str(o, "type") == "function_call" {
					name, id, args = str(o, "name"), str(o, "call_id"), o["arguments"]
				} else if str(o, "type") == "message" {
					parts, _ := o["content"].([]any)
					for _, part := range parts {
						p, _ := part.(map[string]any)
						if str(p, "type") == "output_text" {
							prefix(p, "text")
						}
					}
				}
			}
			if privateTool(name, client) {
				if kind == responses && (str(msg, "status") != "completed" || (str(o, "status") != "" && str(o, "status") != "completed")) {
					unfinished = true
				}
				r.Calls = append(r.Calls, kernelToolCall{name, toolArgs(args), id})
				changed = true
				continue
			}
			if name != "" {
				r.External = true
			}
			out = append(out, item)
		}
		return out
	}
	switch format {
	case chat:
		choices, _ := msg["choices"].([]any)
		for _, choice := range choices {
			o, _ := choice.(map[string]any)
			m, _ := o["message"].(map[string]any)
			prefix(m, "content")
			if calls, ok := m["tool_calls"].([]any); ok {
				before := len(r.Calls)
				m["tool_calls"] = filter(calls, chat)
				if len(r.Calls) > before && str(o, "finish_reason") != "tool_calls" {
					unfinished = true
				}
			}
		}
	case claude:
		if content, ok := msg["content"].([]any); ok {
			msg["content"] = filter(content, claude)
			if len(r.Calls) > 0 && str(msg, "stop_reason") != "tool_use" {
				unfinished = true
			}
		}
	case responses:
		if output, ok := msg["output"].([]any); ok {
			msg["output"] = filter(output, responses)
		}
	}
	if unfinished {
		return kernelRound{}, nil, errUnfinishedPrivate
	}
	if capture {
		answer.finish(format, handoffStopReason(format, msg), r.External)
		r.Answer = &answer
	}
	if !changed {
		return r, data, nil
	}
	b, err := json.Marshal(msg)
	return r, b, err
}

func kernelError(code, message string, status int) *rpcError {
	return &rpcError{Code: code, Message: message, HTTPStatus: status}
}

func isOverflow(f *rpcError) bool {
	if f == nil {
		return false
	}
	s := strings.ToLower(f.Code + " " + f.Message)
	return (f.HTTPStatus == 400 || f.HTTPStatus == 413 || f.HTTPStatus == 422) && (strings.Contains(s, "context_length") || strings.Contains(s, "context window") || strings.Contains(s, "context length") || strings.Contains(s, "context_window") || strings.Contains(s, "prompt is too long"))
}

type kernelTurn struct {
	p        *plugin
	req      executorRequest
	session  string
	groups   protectedGroups
	client   map[string]bool
	original json.RawMessage
	revision string
	// summaryModel is the alias the worker reports for the summary, empty when
	// the conversation's own model writes it. marker is the worker's own
	// confirmation of a fold it just applied.
	summaryModel  string
	summaryEffort string
	marker        string
}

func (t *kernelTurn) request(body []byte, stream bool) hostModelRequest {
	path, _ := t.req.Metadata["request_path"].(string)
	scope, _ := t.req.Metadata["caller_scope"].(string)
	return hostModelRequest{EntryProtocol: t.req.SourceFormat, ExitProtocol: t.req.Format, Model: t.req.Model, Headers: t.req.Headers, Query: t.req.Query, Alt: t.req.Alt, Path: path, CallerScope: scope, HostCallbackID: t.req.HostCallbackID, Body: body, Stream: stream}
}

// auxiliaryHeaders are the only caller headers an auxiliary model call keeps.
// CPA chooses the provider and its credentials for every requested model
// (docs/UPSTREAM.md), so the caller's own key, provider hints, session identity
// and hardening headers stay with the conversation's model and never follow the
// summary alias to another provider.
var auxiliaryHeaders = []string{"Content-Type", "Accept", "Anthropic-Version", "Anthropic-Beta"}

// auxiliaryRequest retargets one call to another model while keeping the
// conversation's protocol, endpoint and caller scope. The query and the
// alternate selector are dropped so provider targeting and cache identity stay
// with the caller's own model.
func (t *kernelTurn) auxiliaryRequest(body []byte, model string, stream bool) hostModelRequest {
	req := t.request(body, stream)
	req.Model = model
	req.Query = nil
	req.Alt = ""
	headers := make(http.Header, len(auxiliaryHeaders))
	for name, values := range t.req.Headers {
		for _, allowed := range auxiliaryHeaders {
			if strings.EqualFold(name, allowed) && len(values) > 0 {
				headers[allowed] = append([]string(nil), values...)
			}
		}
	}
	req.Headers = headers
	return req
}

func (t *kernelTurn) run(ctx context.Context, emit func([]byte) error) ([]byte, *rpcError) {
	proof, err := t.replayProof(ctx)
	if err != nil {
		return nil, engineFailure(err)
	}
	if proof == nil {
		return t.forwardReplay(ctx, emit, "")
	}
	output := continuationStream{format: t.req.Format, emit: emit}
	feedback, marker, phase := "", "", "turn"
	failures := map[string]bool{}
	// Each planning mode is attempted at most once. An advisory fold runs before
	// the conversation model writes a draft; a required plan answers a real
	// context rejection, so an advisory attempt that found no safe range must not
	// spend it, and no advisory attempt starts after the required one.
	advisoryTried, requiredTried := false, false
	// advisoryEmpty records that the advisory plan found no safe range. A real
	// overflow that follows still spends the required plan once.
	advisoryEmpty := false
	// summaryLost records that the selected summarizer produced no fold, so a
	// later real overflow is answered without asking the conversation model.
	summaryLost := false
	turn := ""
	var options struct {
		Store *bool `json:"store"`
	}
	singleResponse := false
	if t.req.Stream && t.req.Format == responses {
		_ = json.Unmarshal(t.original, &options)
		singleResponse = options.Store == nil || *options.Store
	}
	clientTools := t.client
	if singleResponse {
		clientTools = map[string]bool{"compress": true, "acp_status": true}
	}
	var unsentTicket string
	releaseUnsent := func() {
		if unsentTicket == "" {
			return
		}
		reportCtx, cancel := context.WithTimeout(t.p.ctx, handoffReportTimeout)
		defer cancel()
		_ = t.p.kernelCall(reportCtx, "releaseReplay", map[string]any{"session": t.session, "ticket": unsentTicket}, nil)
		unsentTicket = ""
	}
	defer releaseUnsent()
	for loop := 0; loop < 8; loop++ {
		releaseUnsent()
		if ctx.Err() != nil {
			return nil, sidecarFailure(ctx.Err())
		}
		fields := map[string]any{"session": t.session, "format": t.req.Format, "body": t.original, "feedback": feedback}
		if loop == 0 {
			fields["proof"] = proof
		} else {
			fields["revision"] = t.revision
			fields["summaryModel"] = t.summaryModel
			fields["summaryEffort"] = t.summaryEffort
		}
		if singleResponse {
			fields["singleResponse"] = true
		}
		var prepared struct {
			Body              json.RawMessage
			FoldRecommended   bool
			UntrackedReplay   bool
			Projection        string
			FirstReplayTicket string
			HandoffTurn       string
			SummaryModel      string
			SummaryEffort     string
		}
		if err := t.p.kernelCall(ctx, "prepare", fields, &prepared); err != nil {
			if loop == 0 && errors.Is(err, errKernelRequestTooLarge) {
				return t.forwardReplay(ctx, emit, "")
			}
			return nil, engineFailure(err)
		}
		unsentTicket = prepared.FirstReplayTicket
		if prepared.UntrackedReplay {
			if loop != 0 {
				return nil, kernelError("replay_changed", "The conversation changed during compression. No further model request was sent.", 409)
			}
			return t.forwardReplay(ctx, emit, prepared.HandoffTurn)
		}
		// The worker hands out a token only for a tail it saved for this very
		// request; a round without one copies nothing and keeps no earlier text.
		turn = prepared.HandoffTurn
		capture := turn != ""
		if loop == 0 {
			t.summaryModel = strings.TrimSpace(prepared.SummaryModel)
			t.summaryEffort = prepared.SummaryEffort
		}
		dedicated := t.summaryModel != ""
		// A dedicated summarizer folds before the conversation model is asked for
		// a draft, so the expensive model never writes the summary itself.
		if prepared.FoldRecommended && !advisoryTried && !requiredTried && len(t.groups) == 0 && !t.client["compress"] && (singleResponse || dedicated) {
			advisoryTried = true
			applied, f := t.recoverOverflow(ctx, false)
			switch {
			case applied:
				phase = "after_fold"
				if dedicated {
					marker = t.marker
				}
				continue
			case f == nil && dedicated:
				// The selected summarizer folded nothing. The worker's own prepared
				// body is already the safe request without private tools, so it stays
				// as it is: restoring the original would bring back earlier folded
				// blocks and change the conversation's cache identity. No fold is
				// claimed and the summary is not retried.
				summaryLost = true
			case f != nil && f.Code == noSafeRange:
				// Nothing safe existed to fold, so the round stays ordinary. A real
				// overflow still spends the required plan once, and an empty plan
				// there answers with the provider's own refusal.
				advisoryEmpty = true
			case f != nil:
				return nil, f
			}
			// noSafeRange is not a summarizer failure and must not end the turn.
		}
		fallback := len(t.groups) > 0 && !t.groups.intact(prepared.Body)
		if fallback {
			prepared.Body = t.original
			prepared.Projection = ""
			t.p.protectedFallbacks.Add(1)
		}
		bound, stream, err := bindModelBody(prepared.Body, t.req.Model)
		if err != nil || stream != t.req.Stream {
			return nil, kernelError("invalid_projection", "Compression changed the request transport", 502)
		}
		if err := ctx.Err(); err != nil {
			return nil, sidecarFailure(err)
		}
		var receipt *firstReplayReceipt
		if prepared.FirstReplayTicket != "" {
			receipt = &firstReplayReceipt{Ticket: prepared.FirstReplayTicket}
			if prepared.Projection != "" {
				receipt.Boundary = firstReplayBoundary(t.req.Format, t.original, bound)
			}
		}
		call, settleUsage := t.p.cacheObserved(ctx, t.session, t.req.Format, phase, prepared.Projection, receipt, t.p.call)
		unsentTicket = ""
		req := t.request(bound, stream)
		var res hostModelResponse
		var round kernelRound
		var payload []byte
		var failure *rpcError
		if stream {
			failure = call(hostModelExecuteStream, req, &res)
			if failure == nil && res.StreamID != "" && res.StatusCode >= 200 && res.StatusCode < 300 {
				deliver := output.begin()
				round, failure = readKernelStream(ctx, t.req.Format, clientTools, call, res.StreamID, func(frame []byte) error {
					if marker != "" {
						var used bool
						frame, used = withStreamMarker(t.req.Format, frame, marker)
						if used {
							marker = ""
						}
					}
					return deliver(frame)
				}, capture)
			} else if failure == nil {
				failure = providerFailure(res)
			}
		} else {
			failure = call(hostModelExecute, req, &res)
			if failure == nil && (res.StatusCode < 200 || res.StatusCode >= 300) {
				failure = providerFailure(res)
			}
			if failure == nil {
				round, payload, err = kernelJSON(t.req.Format, res.Body, t.client, marker, capture)
				if err != nil {
					if errors.Is(err, errUnfinishedPrivate) {
						failure = kernelError("incomplete_tool_call", "The provider did not complete the compression call; no fold was saved", 422)
					} else {
						failure = kernelError("invalid_response", "CPA returned an invalid model response", 502)
					}
				}
			}
		}
		settleUsage(failure == nil)
		if err := ctx.Err(); err != nil {
			return nil, sidecarFailure(err)
		}
		if failure != nil {
			if !summaryLost && !requiredTried && !t.client["compress"] && !round.Visible && !fallback && len(t.groups) == 0 && isOverflow(failure) {
				requiredTried = true
				applied, f := t.recoverOverflow(ctx, true)
				if f != nil {
					// An empty required plan after an empty advisory one leaves the
					// provider's own rejection as the answer, so a filtered plan that
					// already refused once keeps its observable error.
					if advisoryEmpty && f.Code == noSafeRange {
						return nil, failure
					}
					return nil, f
				}
				if !applied {
					return nil, failure
				}
				feedback = "Continue the user's task using the saved context."
				phase = "after_fold"
				if dedicated {
					marker = t.marker
				}
				continue
			}
			if summaryLost && isOverflow(failure) {
				return nil, kernelError("summary_unavailable", "The conversation did not fit and the selected summary model produced no fold; no fallback summarizer was used", 413)
			}
			return nil, failure
		}
		// Only the round that ends the turn is answered: its token names the saved
		// tail it belongs to, and an earlier round's text is never glued to it.
		var answer handoffAnswer
		if round.Answer != nil {
			answer = *round.Answer
		}
		if len(round.Calls) == 0 {
			t.reportHandoff(ctx, turn, &answer)
			return payload, nil
		}
		if fallback {
			return nil, kernelError("protected_replay", "Cannot apply a fold to an untracked or protected replay", 409)
		}
		if len(round.Calls) > 8 {
			return nil, kernelError("compression_limit", "Too many compression operations in one response", 422)
		}
		var receipts []string
		phase = "turn"
		for _, cmd := range round.Calls {
			if dedicated && cmd.Name == "compress" {
				// The conversation model is not the summarizer here. Its compress
				// never reaches the worker, no fold is announced, and the turn ends
				// now: a second main call would only resend the same prompt without
				// the tool, so the refusal itself is the error.
				return nil, kernelError("compression_refused", "A separate summary model is configured; compression from the conversation model is not applied", 422)
			}
			fields := map[string]any{"session": t.session, "format": t.req.Format, "body": t.original, "name": cmd.Name, "args": cmd.Args, "summaryModel": t.summaryModel, "summaryEffort": t.summaryEffort, "revision": t.revision}
			// The selected summarizer is named on every fold call so the core can
			// require a net-positive, structurally valid fold of its summary.
			if dedicated {
				fields["dedicated"] = true
			}
			var reply struct {
				OK               bool
				Feedback, Marker string
			}
			if err := t.p.kernelCall(ctx, "tool", fields, &reply); err != nil {
				return nil, engineFailure(err)
			}
			if !reply.OK {
				k := cmd.Name + string(cmd.Args)
				if failures[k] {
					return nil, kernelError("compression_refused", reply.Feedback, 422)
				}
				failures[k] = true
			} else if cmd.Name == "compress" {
				phase = "after_fold"
				marker = reply.Marker
			}
			receipts = append(receipts, reply.Feedback)
		}
		if round.External {
			t.reportHandoff(ctx, turn, &answer)
			return payload, nil
		}
		feedback = strings.Join(receipts, "\n")
		if stream && t.req.Format == claude {
			output.addClaudeUsage(round.OutputTokens)
		}
		if stream && output.started {
			feedback += " Continue your answer after the text already shown to the user; do not repeat the preamble."
		}
	}
	return nil, kernelError("compression_limit", "Compression did not converge; no further model request was sent", 422)
}

func providerFailure(res hostModelResponse) *rpcError {
	var b struct {
		Error struct{ Code, Message string }
	}
	_ = json.Unmarshal(res.Body, &b)
	f := kernelError("host_model_response", "CPA could not complete the model request", modelStatus(res.StatusCode))
	switch res.StatusCode {
	case 429:
		return kernelError("rate_limit_error", "The CPA model route returned a rate limit (HTTP 429)", 429)
	case 502:
		return kernelError("model_gateway_error", "The CPA model route returned Bad Gateway (HTTP 502)", 502)
	}
	if isOverflow(kernelError(b.Error.Code, b.Error.Message, f.HTTPStatus)) {
		f.Code = "context_length_exceeded"
		f.Message = "The provider rejected the context length"
	}
	return f
}

// Prefix the first client-visible text delta only. IDs and sequence numbers remain the provider's.
func withStreamMarker(format protocol, frame []byte, marker string) ([]byte, bool) {
	data := bytes.TrimSpace(frame)
	var sse sseFrame
	framed := len(data) > 0 && data[0] != '{'
	if framed {
		for _, line := range bytes.Split(data, []byte{'\n'}) {
			sse.add(bytes.TrimSuffix(line, []byte{'\r'}))
		}
		data = sse.data
	}
	if !bytes.Contains(data, []byte(`"text"`)) && !bytes.Contains(data, []byte(`"content"`)) && format != responses {
		return frame, false
	}
	var o map[string]any
	dec := json.NewDecoder(bytes.NewReader(data))
	dec.UseNumber()
	if dec.Decode(&o) != nil {
		return frame, false
	}
	m := o
	k := ""
	switch format {
	case chat:
		choices, _ := o["choices"].([]any)
		if len(choices) == 0 {
			return frame, false
		}
		c, _ := choices[0].(map[string]any)
		m, _ = c["delta"].(map[string]any)
		k = "content"
	case claude:
		m, _ = o["delta"].(map[string]any)
		if m["type"] != "text_delta" {
			return frame, false
		}
		k = "text"
	case responses:
		if o["type"] != "response.output_text.delta" {
			return frame, false
		}
		k = "delta"
	}
	v, _ := m[k].(string)
	if v == "" {
		return frame, false
	}
	m[k] = marker + "\n" + v
	b, _ := json.Marshal(o)
	if framed {
		sse.data = b
		b = sse.eventPayload(sse.event)
	}
	return b, true
}
