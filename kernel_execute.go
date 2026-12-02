package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"sort"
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

// privateNames are the tool names this build can answer itself. A name is
// intercepted only when the worker put it in the body it actually sent, so a
// caller's own tool of the same name and a name the model invented both stay
// with the conversation instead of being treated as ours.
var privateNames = map[string]bool{"compress": true, "acp_status": true, "search_context": true, "decompress": true}

// recoveryRead names are answered with a conversation read rather than a fold.
func recoveryRead(name string) bool { return name == "search_context" || name == "decompress" }

// servedTools is the set of private names this send may answer. foldClient is
// the caller's declared tools plus whatever the worker suppressed for this
// shape, so a stored single-response request keeps its no-private-tool contract.
// readClient is always the caller's real declaration: a caller tool named
// decompress is never captured merely because this turn suppressed folds.
// allowReads is false for the shapes that must stay private-tool free.
func servedTools(body []byte, foldClient, readClient map[string]bool, allowReads bool) map[string]bool {
	served := map[string]bool{}
	for name := range toolNames(body) {
		if allowReads && recoveryRead(name) && !readClient[name] {
			served[name] = true
		}
	}
	for _, name := range []string{"compress", "acp_status"} {
		if !foldClient[name] {
			served[name] = true
		}
	}
	return served
}

func privateTool(name string, served map[string]bool) bool { return served[name] }

// readTailFailure is the one way a queued read can lose the turn. The refusal
// names no query, block id or content: only the transport failed.
func readTailFailure(detail string) *rpcError {
	return kernelError("context_read_undeliverable", detail+"; no further model request was sent", 409)
}

// readRefusal is the one shape a refused private read returns. It is JSON so it
// can ride the same tool-result channel as a real answer, and it names the
// offending argument keys only: a rejected query or block id is never echoed.
type readRefusal struct {
	Status    string   `json:"status"`
	Reason    string   `json:"reason"`
	Arguments []string `json:"arguments,omitempty"`
	Detail    string   `json:"detail,omitempty"`
}

func refusalJSON(reason string, arguments []string, detail string) string {
	b, _ := json.Marshal(readRefusal{Status: "unavailable", Reason: reason, Arguments: arguments, Detail: detail})
	return string(b)
}

// readArgs validates the advertisement of one recovery tool. A key the tool does
// not serve is refused by name instead of being forwarded, and no value is ever
// copied into the refusal.
func readArgs(name string, raw json.RawMessage) (map[string]any, string, []string) {
	var args map[string]any
	dec := json.NewDecoder(bytes.NewReader(raw))
	dec.UseNumber()
	if dec.Decode(&args) != nil || args == nil {
		return nil, "invalid_arguments", nil
	}
	allowed := map[string]bool{"query": true, "limit": true, "planAware": true}
	if name == "decompress" {
		allowed = map[string]bool{"blockId": true, "full": true}
	}
	unknown := make([]string, 0, len(args))
	for key := range args {
		if !allowed[key] {
			unknown = append(unknown, key)
		}
	}
	sort.Strings(unknown)
	if len(unknown) > 0 {
		return nil, "unsupported_argument", unknown
	}
	return args, "", nil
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

// legacyServed keeps the older call shape: every private name this build knows
// counts as ours unless the caller declared it. A turn always passes the set it
// read from the body the worker actually sent.
func legacyServed(client map[string]bool) map[string]bool {
	served := make(map[string]bool, len(privateNames))
	for name := range privateNames {
		if !client[name] {
			served[name] = true
		}
	}
	return served
}

func kernelJSON(format protocol, data []byte, client map[string]bool, marker string, opt ...bool) (kernelRound, []byte, error) {
	return kernelJSONServed(format, data, legacyServed(client), marker, opt...)
}

func kernelJSONServed(format protocol, data []byte, served map[string]bool, marker string, opt ...bool) (kernelRound, []byte, error) {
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
			if privateTool(name, served) {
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
	// readReplies is the unacknowledged recovery tail for the next working send
	// within this turn only. readSeen remembers which reads this revision already
	// answered so an identical repeat is refused instead of paid for twice.
	readReplies   []recoveryReadReply
	readSeen      map[string]bool
	readBytes     int
	readExhausted bool
	// witness is the count and digest of the replay this turn proved. A read
	// carries them so the worker can bind its answer to the same revision, and
	// the turn re-derives them before every read instead of trusting the model.
	witness replayProof
}

// readProof re-derives the witnessed digests from the request the conversation
// model is about to send. A read may only answer for the branch this turn
// proved: a changed history, a different count or a lost revision refuses the
// read instead of reading a branch nobody verified.
func (t *kernelTurn) readProof() (map[string]any, bool) {
	if t.witness.Full == "" || t.revision == "" {
		return nil, false
	}
	count, _, full, ok := replayDigests(t.req.Format, t.req.OriginalRequest, t.original, t.witness.Count)
	if !ok || count != t.witness.Count || full != t.witness.Full {
		return nil, false
	}
	return map[string]any{"full": full, "count": count, "revision": t.revision}, true
}

// readBudget is the whole round of combined readouts the model may receive in
// one turn. A single read is additionally capped by the worker at 8192 bytes.
const (
	readBudget   = 32 << 10
	maxReadBytes = 8192
	// maxReadTails matches the queue ceiling appendRecoveryReadTail enforces, so
	// a full queue is refused here instead of failing after a paid worker read.
	maxReadTails = 8
)

// sameRead is the identity of one read within the current revision: the tool
// name and its arguments. JSON marshaling sorts object keys, so key order in
// the model's call cannot make the same read look new.
func sameRead(cmd kernelToolCall) string {
	var args map[string]any
	dec := json.NewDecoder(bytes.NewReader(cmd.Args))
	dec.UseNumber()
	if dec.Decode(&args) != nil || args == nil {
		return cmd.Name + "\x00" + string(cmd.Args)
	}
	canonical, err := json.Marshal(args)
	if err != nil {
		return cmd.Name + "\x00" + string(cmd.Args)
	}
	return cmd.Name + "\x00" + string(canonical)
}

// answerRead asks the worker for one bounded read and turns its answer into a
// native tool result. Nothing here touches the fold, the projection or the
// cached prefix: the reply only joins the tail of the next working send. A read
// this revision already answered is not paid for again and its long result is
// not copied to another call id: the turn ends instead, because the model has
// nothing new to act on.
func (t *kernelTurn) answerRead(ctx context.Context, cmd kernelToolCall) (feedback string, failure *rpcError) {
	const exhausted = `{"status":"unavailable","reason":"budget_exhausted"}`
	if len(t.readReplies) >= maxReadTails || len(cmd.Args) > 4096 {
		return "", readTailFailure("The next context read exceeds the transport limit")
	}
	key := sameRead(cmd)
	if t.readSeen[key] {
		return "", kernelError("duplicate_context_read", "This turn already answered that exact read; no further model request was sent", 422)
	}
	if t.readSeen == nil {
		t.readSeen = map[string]bool{}
	}
	delivered := false
	// Reserve one small terminal refusal for every call the remaining slots can admit.
	available := readBudget - t.readBytes - (maxReadTails-len(t.readReplies)-1)*len(exhausted)
	defer func() {
		if failure != nil {
			return
		}
		if len(feedback) > available || len(feedback) > maxReadBytes {
			feedback = exhausted
			t.readExhausted = true
			delivered = false
		}
		t.readBytes += len(feedback)
		if delivered {
			t.readSeen[key] = true
		}
	}()
	if t.readExhausted || available <= len(exhausted) {
		return exhausted, nil
	}
	args, reason, unsupported := readArgs(cmd.Name, cmd.Args)
	if reason != "" {
		return refusalJSON(reason, unsupported, "This read was refused before anything was read."), nil
	}
	proof, ok := t.readProof()
	if !ok {
		return refusalJSON("stale_revision", nil, "The verified branch changed before this read; nothing was read."), nil
	}
	fields := map[string]any{
		"session": t.session, "format": t.req.Format, "body": t.original, "name": cmd.Name,
		"args": args, "revision": t.revision, "summaryModel": t.summaryModel, "summaryEffort": t.summaryEffort,
		"readProof": proof,
	}
	var reply struct{ Feedback string }
	traceFrom(ctx).read()
	if err := t.p.kernelCall(ctx, "tool", fields, &reply); err != nil {
		return "", engineFailure(err)
	}
	var result struct{ Status string }
	if json.Unmarshal([]byte(reply.Feedback), &result) != nil || result.Status == "" {
		return refusalJSON("worker_refused", nil, "The context worker returned no readable result."), nil
	}
	delivered = result.Status != "unavailable"
	return reply.Feedback, nil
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
		var startup *engineStartupError
		if errors.As(err, &startup) && startup.stage == "storage" && errors.Is(startup, errSessionStore) {
			return t.storageFailure(ctx, emit, startup)
		}
		return nil, engineFailure(err)
	}
	if proof == nil {
		traceFrom(ctx).decide("passthrough")
		return t.forwardReplay(ctx, emit, "")
	}
	t.witness = *proof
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
	// A paid advisory refusal consumes that opportunity. Unlike an empty plan,
	// it must not ask the summarizer again after a later context rejection.
	advisoryRejected := false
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
		// The release survives the caller's deadline, so it runs on the plugin's
		// lifetime. It is still this turn's worker work: keep the trace so the
		// call is timed and staged like every other kernel call of the turn.
		reportParent := t.p.ctx
		if tr := traceFrom(ctx); tr != nil {
			reportParent = context.WithValue(reportParent, traceContextKey{}, tr)
		}
		reportCtx, cancel := context.WithTimeout(reportParent, handoffReportTimeout)
		defer cancel()
		_ = t.p.kernelCall(reportCtx, "releaseReplay", map[string]any{"session": t.session, "ticket": unsentTicket}, nil)
		unsentTicket = ""
	}
	defer releaseUnsent()
	const workLimit = 8
	allowFinalReadReply := false
	for loop := 0; loop < workLimit || allowFinalReadReply; loop++ {
		finalReadReply := loop == workLimit
		allowFinalReadReply = false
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
				traceFrom(ctx).decide("passthrough")
				return t.forwardReplay(ctx, emit, "")
			}
			return nil, engineFailure(err)
		}
		unsentTicket = prepared.FirstReplayTicket
		if prepared.UntrackedReplay {
			traceFrom(ctx).decide("replay_changed")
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
		if loop == 0 {
			switch {
			case len(t.groups) > 0:
				traceFrom(ctx).decide("protected")
			case !prepared.FoldRecommended:
				traceFrom(ctx).decide("not_recommended")
			case t.client["compress"] || (!dedicated && !singleResponse):
				traceFrom(ctx).decide("private_tools")
			default:
				traceFrom(ctx).decide("managed")
			}
		}
		// A dedicated summarizer folds before the conversation model is asked for
		// a draft, so the expensive model never writes the summary itself.
		if prepared.FoldRecommended && !advisoryTried && !requiredTried && len(t.groups) == 0 && !t.client["compress"] && (singleResponse || dedicated) {
			advisoryTried = true
			attempt, failure := t.recoverOverflow(ctx, false, singleResponse)
			if failure != nil {
				return nil, failure
			}
			switch attempt {
			case foldApplied:
				phase = "after_fold"
				if dedicated {
					marker = t.marker
				}
				continue
			case foldRejected:
				// No fold committed. Keep the prepared history and its cache identity.
				advisoryRejected = true
			case foldEmpty:
				advisoryEmpty = true
			}
		}
		fallback := len(t.groups) > 0 && !t.groups.intact(prepared.Body)
		if fallback {
			prepared.Body = t.original
			prepared.Projection = ""
			t.p.protectedFallbacks.Add(1)
		}
		// A read answer joins the tail of this one working send only. The queue is
		// cumulative: every round re-splices the whole chain onto the worker's
		// projection, so the next body keeps the earlier search result as a strict
		// prefix instead of replacing it. A queue that cannot be attached ends the
		// turn here: sending the same prompt again without the result would only
		// spend the conversation model twice for the same question.
		if len(t.readReplies) > 0 {
			if dedicated || fallback {
				return nil, readTailFailure("The verified read cannot be attached to this projection")
			}
			tailed, tailErr := appendRecoveryReadTail(t.req.Format, prepared.Body, t.readReplies)
			if tailErr != nil {
				return nil, readTailFailure("The verified read could not be attached to the next request")
			}
			prepared.Body = tailed
		}
		bound, stream, err := bindModelBody(prepared.Body, t.req.Model)
		if err != nil || stream != t.req.Stream {
			return nil, kernelError("invalid_projection", "Compression changed the request transport", 502)
		}
		// Only names present in the body that actually goes to the provider are
		// ours to answer. A caller's tool of the same name and a name the model
		// invented stay with the conversation. A stored single-response send
		// advertises no private tool at all, reads included.
		served := servedTools(bound, clientTools, t.client, !singleResponse)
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
		call, settleUsage := t.p.cacheObserved(ctx, t.session, t.req.Format, phase, prepared.Projection, receipt, nil, t.p.call)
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
				round, failure = readKernelStreamServed(ctx, t.req.Format, served, call, res.StreamID, func(frame []byte) error {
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
				round, payload, err = kernelJSONServed(t.req.Format, res.Body, served, marker, capture)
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
			if !finalReadReply && !advisoryRejected && !requiredTried && !t.client["compress"] && !round.Visible && !fallback && len(t.groups) == 0 && isOverflow(failure) {
				requiredTried = true
				attempt, f := t.recoverOverflow(ctx, true, singleResponse)
				if f != nil {
					return nil, f
				}
				if attempt == foldEmpty && !advisoryEmpty {
					return nil, kernelError("no_compressible_range", "No safe older range is available for a bounded summary", 413)
				}
				if attempt != foldApplied {
					return nil, failure
				}
				feedback = recoveryFeedback
				phase = "after_fold"
				if dedicated {
					marker = t.marker
				}
				continue
			}
			if advisoryRejected && dedicated && isOverflow(failure) {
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
		if finalReadReply && !round.External {
			return nil, kernelError("context_read_limit", "The final context read was delivered; no further private calls are available this turn", 422)
		}
		if fallback {
			return nil, kernelError("protected_replay", "Cannot apply a fold to an untracked or protected replay", 409)
		}
		if len(round.Calls) > 8 {
			return nil, kernelError("compression_limit", "Too many compression operations in one response", 422)
		}
		var receipts []string
		hasRead := false
		deferred := false
		phase = "turn"
		for _, cmd := range round.Calls {
			if recoveryRead(cmd.Name) {
				if round.External {
					if !deferred {
						if err := t.p.kernelCall(ctx, "deferRead", map[string]any{"session": t.session, "revision": t.revision}, nil); err != nil {
							return nil, engineFailure(err)
						}
						deferred = true
					}
					continue
				}
				hasRead = true
				feedbackText, failure := t.answerRead(ctx, cmd)
				if failure != nil {
					return nil, failure
				}
				// Protocol allows one result per call id. Reusing an id would mean
				// rewriting a pair already handed over, so it ends the turn instead.
				for _, prior := range t.readReplies {
					if prior.Call.ID == cmd.ID {
						return nil, kernelError("duplicate_context_read", "The model reused a private call id this turn already answered; no further model request was sent", 422)
					}
				}
				// The wire needs an object even when the original read was rejected for passing a scalar or array.
				if args := bytes.TrimSpace(cmd.Args); len(args) == 0 || args[0] != '{' {
					cmd.Args = json.RawMessage(`{}`)
				}
				t.readReplies = append(t.readReplies, recoveryReadReply{Call: cmd, Feedback: feedbackText, Round: loop, Resume: stream && round.Visible})
				continue
			}
			if finalReadReply {
				// This is an external handoff. No new private work starts on the last delivery.
				continue
			}
			if dedicated && cmd.Name == "compress" {
				traceFrom(ctx).decide("inline")
				traceFrom(ctx).fold("inline", foldRejected)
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
			err := t.p.kernelCall(ctx, "tool", fields, &reply)
			if cmd.Name == "compress" {
				tr := traceFrom(ctx)
				tr.decide("inline")
				status := foldRejected
				if err != nil {
					status = foldUndecided
				} else if reply.OK {
					status = foldApplied
				}
				tr.fold("inline", status)
			}
			if err != nil {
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
		if stream && t.req.Format == claude {
			output.addClaudeUsage(round.OutputTokens)
		}
		allowFinalReadReply = hasRead && loop+1 == workLimit
		if hasRead && len(receipts) == 0 {
			continue
		}
		feedback = strings.Join(receipts, "\n")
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
