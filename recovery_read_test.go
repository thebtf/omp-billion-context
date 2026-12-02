package main

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"strings"
	"testing"
)

// readHarness answers one conversation turn with a scripted sequence of model
// rounds and records every provider body the conversation model received.
type readHarness struct {
	bodies   [][]byte
	rounds   []string
	answer   map[string]json.RawMessage
	ops      []string
	tools    []string
	readArgs []map[string]any
	readErr  string
	reads    []string
	// summaryModel makes prepare report a dedicated summarizer, the shape where
	// a queued read can no longer be attached to the conversation model's send.
	summaryModel string
}

// recoveryTurn builds one chat turn whose worker announces prepare and answers
// the read tools with prepared helper text.
func recoveryTurn(t *testing.T, h *readHarness, original string, client map[string]bool) *kernelTurn {
	t.Helper()
	p := newPlugin(func(method string, payload, into any) *rpcError {
		switch method {
		case hostModelExecute:
			req := payload.(hostModelRequest)
			h.bodies = append(h.bodies, bytes.Clone(req.Body))
			if len(h.bodies) > len(h.rounds) {
				t.Fatalf("more model calls than scripted rounds: %d", len(h.bodies))
			}
			*into.(*hostModelResponse) = hostModelResponse{StatusCode: http.StatusOK, Body: []byte(h.rounds[len(h.bodies)-1])}
		}
		return nil
	})
	t.Cleanup(p.shutdown)
	p.startEngine = func(context.Context, context.Context) (engine, error) {
		return lifecycleWorker(t, func(op string, request map[string]json.RawMessage) (any, string) {
			h.ops = append(h.ops, op)
			switch op {
			case "boundary":
				return map[string]any{"count": 1, "revision": "base"}, ""
			case "prepare":
				result := map[string]any{"body": json.RawMessage(request["body"])}
				if h.summaryModel != "" {
					result["summaryModel"] = h.summaryModel
				}
				return result, ""
			case "tool":
				var name string
				var args map[string]any
				_ = json.Unmarshal(request["name"], &name)
				_ = json.Unmarshal(request["args"], &args)
				h.tools = append(h.tools, name)
				h.readArgs = append(h.readArgs, args)
				if h.readErr != "" {
					return map[string]any{"ok": false, "feedback": h.readErr}, ""
				}
				feedback := `{"status":"matches","blockId":"b1","source":"original","matches":[]}`
				h.reads = append(h.reads, feedback)
				return map[string]any{"ok": true, "feedback": feedback}, ""
			}
			return map[string]any{}, ""
		}), nil
	}
	body := []byte(original)
	session := requestSessionOrFixture(t, body)
	return &kernelTurn{p: p, req: executorRequest{Model: "fixture", Format: chat, SourceFormat: chat, Metadata: map[string]any{"request_path": paths[chat], "caller_scope": "fixture"}}, session: session, client: client, original: body}
}

func requestSessionOrFixture(t *testing.T, body []byte) string {
	t.Helper()
	session, _ := requestSession("fixture", chat, http.Header{"X-Session-Id": {"read-fixture"}}, map[string]any{"request_path": paths[chat], "caller_scope": "fixture"}, body)
	if session == "" {
		t.Fatal("fixture request did not map to a session")
	}
	return session
}

// readBody is one prepared projection with the recovery tools advertised, the
// shape the worker emits once it decides a session may be read.
const readBody = `{"model":"fixture","messages":[{"role":"user","content":"resume work"}],"tools":[{"type":"function","function":{"name":"compress","parameters":{"type":"object"}}},{"type":"function","function":{"name":"search_context","parameters":{"type":"object"}}},{"type":"function","function":{"name":"decompress","parameters":{"type":"object"}}}]}`

func readCall(name, args string) string {
	return `{"choices":[{"message":{"role":"assistant","tool_calls":[{"id":"call-1","function":{"name":"` + name + `","arguments":` + args + `}}]},"finish_reason":"tool_calls"}]}`
}

const readFinal = `{"choices":[{"message":{"role":"assistant","content":"found it"},"finish_reason":"stop"}]}`

// readStreamBody is the same advertisement on the streaming shape, so a turn
// whose transport is a stream binds without changing it.
var readStreamBody = strings.Replace(readBody, `{"model":"fixture"`, `{"model":"fixture","stream":true`, 1)

func TestServedToolsKeepsClientDecompressOnAStoredSend(t *testing.T) {
	// A stored single-response request suppresses folds with a fake client map
	// and passes allowReads=false. A caller's own decompress must not be captured.
	foldClient := map[string]bool{"compress": true, "acp_status": true, "search_context": true, "decompress": true}
	served := servedTools([]byte(readBody), foldClient, map[string]bool{}, false)
	for name := range served {
		if recoveryRead(name) {
			t.Fatalf("a stored send captured %q", name)
		}
	}
	// The same body on an ordinary send offers the read instead.
	open := servedTools([]byte(readBody), map[string]bool{}, map[string]bool{}, true)
	if !open["search_context"] || !open["decompress"] {
		t.Fatalf("an ordinary send did not offer its reads: %v", open)
	}
	// A caller-owned decompress is never captured, whatever the shape.
	owned := servedTools([]byte(readBody), map[string]bool{}, map[string]bool{"decompress": true}, true)
	if owned["decompress"] {
		t.Fatal("a caller-owned decompress was captured as private")
	}
	// A dedicated summarizer still refuses the conversation model's compress.
	if !servedTools([]byte(readBody), map[string]bool{}, map[string]bool{}, true)["compress"] {
		t.Fatal("the fold channel lost its fail-closed refusal")
	}
}

func TestUndeliverableReadTailEndsTheTurn(t *testing.T) {
	// A read answered on a non-dedicated round leaves a queued tail. If the next
	// prepare turns dedicated, that tail can no longer be attached, and resending
	// the same prompt would spend the model twice for the same question.
	search := readCall("search_context", `"{\"query\":\"deploy\"}"`)
	h := &readHarness{rounds: []string{search, readFinal}, summaryModel: "summary-alias"}
	turn := recoveryTurn(t, h, readBody, map[string]bool{})
	// The worker reports a dedicated summarizer, so the queued read can no
	// longer be attached to the body this turn would send.
	turn.readReplies = []recoveryReadReply{{Call: kernelToolCall{Name: "search_context", Args: json.RawMessage(`{"query":"deploy"}`), ID: "call-1"}, Feedback: `{"status":"matches"}`}}
	if _, failure := turn.run(context.Background(), nil); failure == nil || failure.Code != "context_read_undeliverable" {
		t.Fatalf("failure = %+v", failure)
	}
	if len(h.bodies) != 0 {
		t.Fatalf("the turn spent a model call on an undelivered read: %d", len(h.bodies))
	}
}

func TestDeclaredReadToolIsAnsweredAsNativeTail(t *testing.T) {
	h := &readHarness{rounds: []string{readCall("search_context", `"{\"query\":\"deploy\"}"`), readFinal}}
	turn := recoveryTurn(t, h, readBody, map[string]bool{})
	if _, failure := turn.run(context.Background(), nil); failure != nil {
		t.Fatal(failure)
	}
	if len(h.bodies) != 2 {
		t.Fatalf("model calls = %d", len(h.bodies))
	}
	if got := strings.Join(h.tools, ","); got != "search_context" {
		t.Fatalf("worker read calls = %q", got)
	}
	second := string(h.bodies[1])
	if !strings.Contains(second, `"role":"tool"`) || !strings.Contains(second, `"tool_call_id":"call-1"`) {
		t.Fatalf("the read answer did not ride a tool result: %s", second)
	}
	// The prefix the worker verified is intact: only the tail is new.
	if !strings.Contains(second, `{"role":"user","content":"resume work"},{"role":"assistant","tool_calls"`) {
		t.Fatalf("the prepared history prefix was rewritten: %s", second)
	}
}

func TestInventedAndClientOwnedReadNamesStayWithTheConversation(t *testing.T) {
	for _, tc := range []struct{ name, body string }{
		{"invented name", `{"model":"fixture","messages":[{"role":"user","content":"resume work"}]}`},
		{"caller-owned name", readBody},
	} {
		t.Run(tc.name, func(t *testing.T) {
			client := map[string]bool{}
			if tc.name == "caller-owned name" {
				client["search_context"] = true
			}
			h := &readHarness{rounds: []string{readCall("search_context", `"{\"query\":\"deploy\"}"`)}}
			turn := recoveryTurn(t, h, tc.body, client)
			payload, failure := turn.run(context.Background(), nil)
			if failure != nil {
				t.Fatal(failure)
			}
			if len(h.tools) != 0 {
				t.Fatalf("a %s reached the worker: %v", tc.name, h.tools)
			}
			if len(h.bodies) != 1 || !strings.Contains(string(payload), `"search_context"`) {
				t.Fatalf("the conversation call was not left to the client: %s", payload)
			}
		})
	}
}

func TestUnsupportedReadArgumentIsRefusedWithoutEcho(t *testing.T) {
	h := &readHarness{rounds: []string{readCall("decompress", "\"{\\\"blockId\\\":\\\"b1\\\",\\\"toFile\\\":\\\"C:/secret/path\\\"}\""), readFinal}}
	turn := recoveryTurn(t, h, readBody, map[string]bool{})
	if _, failure := turn.run(context.Background(), nil); failure != nil {
		t.Fatal(failure)
	}
	if len(h.tools) != 0 {
		t.Fatalf("an unsupported argument reached the worker: %v", h.tools)
	}
	if len(turn.readReplies) != 1 {
		t.Fatalf("refusal queue = %+v", turn.readReplies)
	}
	refusal := turn.readReplies[0].Feedback
	var parsed readRefusal
	if json.Unmarshal([]byte(refusal), &parsed) != nil || parsed.Status != "unavailable" || parsed.Reason != "unsupported_argument" {
		t.Fatalf("refusal = %q", refusal)
	}
	if strings.Join(parsed.Arguments, ",") != "toFile" || strings.Contains(refusal, "C:/secret/path") || strings.Contains(refusal, "b1") {
		t.Fatalf("the refusal echoed the rejected call: %q", refusal)
	}
	// The reply is still a normal tool result on the next send.
	if !strings.Contains(string(h.bodies[1]), `"tool_call_id":"call-1"`) {
		t.Fatalf("the refusal did not ride a tool result: %s", h.bodies[1])
	}
}

func TestNonObjectReadDeliversRefusal(t *testing.T) {
	for _, args := range []string{`"[]"`, `"null"`} {
		h := &readHarness{rounds: []string{readCall("search_context", args), readFinal}}
		turn := recoveryTurn(t, h, readBody, map[string]bool{})
		out, failure := turn.run(context.Background(), nil)
		if failure != nil || !bytes.Contains(out, []byte("found it")) || len(h.tools) != 0 || len(h.bodies) != 2 || !bytes.Contains(h.bodies[1], []byte("invalid_arguments")) {
			t.Fatalf("%s: tools=%v failure=%v", args, h.tools, failure)
		}
	}
}

func TestRepeatedIdenticalReadEndsTheTurnWithoutPayingTwice(t *testing.T) {
	call := readCall("search_context", `"{\"query\":\"deploy\"}"`)
	h := &readHarness{rounds: []string{call, call, readFinal}}
	turn := recoveryTurn(t, h, readBody, map[string]bool{})
	_, failure := turn.run(context.Background(), nil)
	if failure == nil || failure.Code != "duplicate_context_read" || failure.HTTPStatus != http.StatusUnprocessableEntity {
		t.Fatalf("failure = %+v", failure)
	}
	if len(h.tools) != 1 {
		t.Fatalf("an identical repeat was paid for twice: %v", h.tools)
	}
	// The long result is not copied to a second call id: only the two sends that
	// carried the real read happened.
	if len(h.bodies) != 2 {
		t.Fatalf("the turn spent another model call on a duplicate: %d", len(h.bodies))
	}
}

func TestReadTailCarriesTheWitnessedGeneration(t *testing.T) {
	h := &readHarness{rounds: []string{readFinal}}
	turn := recoveryTurn(t, h, readBody, map[string]bool{})
	if _, failure := turn.run(context.Background(), nil); failure != nil {
		t.Fatal(failure)
	}
	if turn.witness.Full == "" || turn.revision == "" {
		t.Fatal("the turn recorded no witness")
	}
	if _, ok := turn.readProof(); !ok {
		t.Fatal("the proved branch produced no read proof")
	}
	// A history that no longer matches the proved digest is refused before a read.
	turn.original = []byte(strings.Replace(readBody, "resume work", "someone else", 1))
	if _, ok := turn.readProof(); ok {
		t.Fatal("a changed branch still produced a read proof")
	}
}

func TestFinalReadRoundDeliversResultWithoutOpeningAnotherLoop(t *testing.T) {
	for _, final := range []bool{false, true} {
		h := &readHarness{}
		for i := 0; i < 8; i++ {
			id := string(rune('a' + i))
			h.rounds = append(h.rounds, strings.Replace(readCall("search_context", `"{\"query\":\"`+id+`\"}"`), "call-1", id, 1))
		}
		last := readFinal
		if !final {
			last = readCall("decompress", `"{\"blockId\":\"b1\"}"`)
		}
		h.rounds = append(h.rounds, last)
		turn := recoveryTurn(t, h, readBody, map[string]bool{})
		out, f := turn.run(context.Background(), nil)
		if len(h.bodies) != 9 || len(h.tools) != 8 || !bytes.Contains(h.bodies[8], []byte(`"tool_call_id":"h"`)) {
			t.Fatalf("sends=%d reads=%d", len(h.bodies), len(h.tools))
		}
		if final && (f != nil || !bytes.Contains(out, []byte("found it"))) || !final && (f == nil || f.Code != "context_read_limit") {
			t.Fatalf("final=%t failure=%v", final, f)
		}
	}
}

func TestLastMixedRoundsDeliverReadAndKeepClientHandoff(t *testing.T) {
	for _, external := range []bool{false, true} {
		h := &readHarness{}
		for i := 0; i < 8; i++ {
			id := string(rune('a' + i))
			round := strings.Replace(readCall("search_context", `"{\"query\":\"`+id+`\"}"`), "call-1", id, 1)
			if i == 7 {
				round = strings.Replace(round, `"tool_calls":[`, `"tool_calls":[{"id":"status","function":{"name":"acp_status","arguments":"{}"}},`, 1)
			}
			h.rounds = append(h.rounds, round)
		}
		last := readFinal
		if external {
			last = strings.Replace(readCall("decompress", `"{\"blockId\":\"b1\"}"`), `"tool_calls":[`, `"tool_calls":[{"id":"ext","function":{"name":"lookup","arguments":"{}"}},`, 1)
		}
		h.rounds = append(h.rounds, last)
		turn := recoveryTurn(t, h, readBody, map[string]bool{"lookup": true})
		out, fail := turn.run(context.Background(), nil)
		if fail != nil || len(h.bodies) != 9 || !bytes.Contains(h.bodies[8], []byte(`"tool_call_id":"h"`)) {
			t.Fatalf("external=%v sends=%d failure=%v", external, len(h.bodies), fail)
		}
		if external && (!strings.Contains(strings.Join(h.ops, ","), "deferRead") || !bytes.Contains(out, []byte("lookup")) || bytes.Contains(out, []byte("decompress"))) {
			t.Fatalf("external handoff lost: %s ops=%v", out, h.ops)
		}
	}
}

func TestRepeatedReadRefusalStillAllowsAnAnswer(t *testing.T) {
	for _, rejected := range []string{`"[]"`, `"{\"blockId\":\"b99\"}"`} {
		first := readCall("decompress", rejected)
		h := &readHarness{readErr: `{"status":"unavailable","reason":"unknown_block"}`, rounds: []string{first, strings.Replace(first, "call-1", "call-2", 1), readFinal}}
		turn := recoveryTurn(t, h, readBody, map[string]bool{})
		out, f := turn.run(context.Background(), nil)
		if f != nil || !bytes.Contains(out, []byte("found it")) || len(h.bodies) != 3 || !bytes.Contains(h.bodies[2], []byte(`"tool_call_id":"call-2"`)) {
			t.Fatalf("%s sends=%d failure=%v", rejected, len(h.bodies), f)
		}
	}
}

func TestReadBudgetAllowsTheModelToFinish(t *testing.T) {
	const envelope = `{"status":"exact","text":"`
	padded := envelope + strings.Repeat("x", maxReadBytes-len(envelope)-2) + `"}`
	h := &readHarness{readErr: padded}
	for i := 0; i < 5; i++ {
		id := string(rune('a' + i))
		h.rounds = append(h.rounds, strings.Replace(readCall("search_context", `"{\"query\":\"`+id+`\"}"`), "call-1", id, 1))
	}
	h.rounds = append(h.rounds, readFinal)
	turn := recoveryTurn(t, h, readBody, map[string]bool{})
	out, failure := turn.run(context.Background(), nil)
	if failure != nil || !bytes.Contains(out, []byte("found it")) {
		t.Fatalf("model cannot finish: %s %v", out, failure)
	}
	if len(h.tools) != 4 || len(turn.readReplies) != 5 || turn.readBytes > readBudget {
		t.Fatalf("reads=%d, replies=%d, bytes=%d", len(h.tools), len(turn.readReplies), turn.readBytes)
	}
	for i, reply := range turn.readReplies {
		if i < 3 && reply.Feedback != padded || i >= 3 && !strings.Contains(reply.Feedback, "budget_exhausted") {
			t.Fatalf("unexpected reply %d", i)
		}
	}
}

func TestMixedContextReadIsDeferredBeforeReturningClientCall(t *testing.T) {
	mixed := strings.Replace(readCall("decompress", `"{\"blockId\":\"b1\"}"`), `"tool_calls":[`, `"tool_calls":[{"id":"client-1","function":{"name":"client_lookup","arguments":"{}"}},`, 1)
	h := &readHarness{rounds: []string{mixed}}
	turn := recoveryTurn(t, h, readBody, map[string]bool{"client_lookup": true})
	out, failure := turn.run(context.Background(), nil)
	if failure != nil || len(h.bodies) != 1 || len(h.tools) != 0 || !strings.Contains(strings.Join(h.ops, ","), "deferRead") || !bytes.Contains(out, []byte("client_lookup")) || bytes.Contains(out, []byte("decompress")) {
		t.Fatalf("ops=%v payload=%s failure=%v", h.ops, out, failure)
	}
}
