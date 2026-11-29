package main

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"strings"
	"testing"
)

const protectedFixture = `{"reasoning":{"context":"current_turn"},"input":[{"role":"user","content":"first"},{"type":"reasoning","id":"rs_1","summary":[],"encrypted_content":"opaque"},{"type":"function_call","id":"fc_1","name":"lookup","call_id":"call_1","arguments":"{}"},{"type":"function_call_output","call_id":"call_1","output":"ok"},{"role":"user","content":"continue"}],"prompt_cache_key":"family"}`

func TestClassifyReportsActionableBypassReasons(t *testing.T) {
	headers := func(pairs ...string) http.Header {
		h := http.Header{}
		for i := 0; i+1 < len(pairs); i += 2 {
			h[pairs[i]] = append(h[pairs[i]], pairs[i+1])
		}
		return h
	}
	scope := map[string]any{"caller_scope": "owner", "request_path": paths[chat]}
	responsesScope := map[string]any{"caller_scope": "owner", "request_path": paths[responses]}
	for _, tc := range []struct {
		name     string
		format   protocol
		metadata map[string]any
		headers  http.Header
		payload  string
		want     skipReason
	}{
		{"eligible chat", chat, scope, headers("X-Acp-Session", "s"), `{"messages":[{"role":"user","content":"hi"}]}`, compressible},
		{"no caller scope", chat, map[string]any{"request_path": paths[chat]}, headers("X-Acp-Session", "s"), `{"messages":[{"role":"user","content":"hi"}]}`, missingCallerScope},
		{"no session", chat, scope, headers(), `{"messages":[{"role":"user","content":"hi"}]}`, compressible},
		{"conflicting session", chat, scope, headers("X-Acp-Session", "a", "X-Session-Id", "b"), `{"messages":[{"role":"user","content":"hi"}]}`, ambiguousSessionID},
		{"unusable session", chat, scope, headers("X-Acp-Session", "has space"), `{"messages":[{"role":"user","content":"hi"}]}`, compressible},
		{"no opening turn", chat, scope, headers(), `{"messages":[{"role":"tool","content":"x"}]}`, unusableSessionID},
		{"other endpoint", responses, scope, headers("X-Acp-Session", "s"), `{"input":"hi"}`, otherEndpoint},
		{"websocket", responses, responsesScope, headers("Upgrade", "websocket"), `{"input":"hi","prompt_cache_key":"c"}`, websocketUpgrade},
		{"nested callback", chat, map[string]any{"caller_scope": "owner", "request_path": paths[chat], "source": "plugin_host_model_callback"}, headers("X-Acp-Session", "s"), `{"messages":[{"role":"user","content":"hi"}]}`, nestedCallback},
		{"opaque", responses, responsesScope, headers(), `{"input":"hi","previous_response_id":"x","prompt_cache_key":"c"}`, previousResponse},
		{"server conversation", responses, responsesScope, headers(), `{"input":"hello","conversation":{"id":"server"}}`, serverConversation},
		{"background", responses, responsesScope, headers(), `{"input":"hello","background":true}`, backgroundRequest},
		{"reference", responses, responsesScope, headers(), `{"input":[{"type":"item_reference","id":"item_1"}]}`, itemReference},
		{"compaction", responses, responsesScope, headers(), `{"input":[{"type":"compaction","encrypted_content":"opaque"}]}`, compactInput},
		{"default reasoning mode", responses, responsesScope, headers("X-Session-Id", "s"), strings.Replace(protectedFixture, "current_turn", "auto", 1), reasoningContext},
		{"all-turns reasoning", responses, responsesScope, headers("X-Session-Id", "s"), strings.Replace(protectedFixture, "current_turn", "all_turns", 1), reasoningContext},
		{"active tool round", responses, responsesScope, headers("X-Session-Id", "s"), strings.Replace(protectedFixture, `,{"role":"user","content":"continue"}`, "", 1), activeReasoning},
		{"complete protected group", responses, responsesScope, headers("X-Session-Id", "s"), protectedFixture, compressible},
		{"unnamed protected group", responses, responsesScope, headers(), protectedFixture, protectedNeedsID},
		{"encrypted", responses, responsesScope, headers(), `{"input":[{"type":"reasoning","encrypted_content":"x"}],"prompt_cache_key":"c"}`, encryptedReasoning},
		{"empty chat", chat, scope, headers("X-Acp-Session", "s"), `{"messages":[]}`, emptyConversation},
		{"invalid payload", chat, scope, headers("X-Acp-Session", "s"), `not json`, invalidPayload},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if got, _, _ := classify("model", tc.format, tc.headers, tc.metadata, []byte(tc.payload)); got != tc.want {
				t.Fatalf("classify = %q, want %q", got, tc.want)
			}
		})
	}
}

func TestRouteLeavesContextManagementWithTheProvider(t *testing.T) {
	const input = `"input":[{"role":"user","content":"explain compaction"}]`
	const messages = `"messages":[{"role":"user","content":"explain compaction"}]`
	for _, tc := range []struct {
		name     string
		format   protocol
		fields   string
		eligible bool
	}{
		{"responses strategy", responses, input + `,"context_management":[{"type":"compaction"}]`, false},
		{"future strategy", responses, input + `,"context_management":[{"type":"future"}]`, false},
		{"empty strategy and store", responses, input + `,"context_management":[  ],"store":true`, true},
		{"duplicate declaration", responses, input + `,"context_management":[{}],"context_management":[]`, false},
		{"unknown item", responses, `"input":[{"type":"future"}]`, false},
		{"ambiguous discriminator", responses, `"input":[{"type":"compaction","type":"message","role":"user","content":"hello"}]`, false},
		{"unknown message part", responses, `"input":[{"role":"assistant","content":[{"type":"future"}]}]`, false},
		{"unknown role", responses, `"input":[{"role":"future","content":"hello"}]`, false},
		{"messages compaction", claude, messages + `,"context_management":{"edits":[{"type":"compact_20260112"}]}`, false},
		{"messages tool clearing", claude, messages + `,"context_management":{"edits":[{"type":"clear_tool_uses_20250919"}]}`, false},
		{"messages empty edits", claude, messages + `,"context_management":{"edits":[]}`, true},
		{"unknown editing field", claude, messages + `,"context_management":{"future":true,"edits":[]}`, false},
		{"duplicate edits", claude, messages + `,"context_management":{"edits":[{}],"edits":[]}`, false},
		{"messages checkpoint", claude, `"messages":[{"role":"assistant","content":[{"type":"text","text":"before"},{"type":"compaction","content":"native summary"}]}]`, false},
		{"unknown block", claude, `"messages":[{"role":"assistant","content":[{"type":"future"}]}]`, false},
		{"tool data is not a directive", claude, `"messages":[{"role":"assistant","content":[{"type":"tool_use","id":"t1","name":"lookup","input":{"type":"compaction"}}]},{"role":"user","content":[{"type":"tool_result","tool_use_id":"t1","content":"compaction"}]}]`, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			p := newPlugin(nil)
			t.Cleanup(p.shutdown)
			body, err := json.Marshal(routeRequest{RequestedModel: "model", SourceFormat: tc.format, Headers: http.Header{"X-Session-Id": {"s"}}, Metadata: map[string]any{"caller_scope": "fixture", "request_path": paths[tc.format]}, Body: []byte("{" + tc.fields + "}")})
			if err != nil {
				t.Fatal(err)
			}
			result, failure := p.handle("model.route", body)
			if failure != nil || result.(routeResponse).Handled != tc.eligible {
				t.Fatalf("route returned %+v, %+v; eligible=%v", result, failure, tc.eligible)
			}
		})
	}
}

func TestIncompatibleNativeExecutionDoesNotDispatch(t *testing.T) {
	for _, tc := range []struct {
		format        protocol
		plain, native string
	}{
		{responses, `{"input":"question"}`, `{"input":"question","context_management":[{"type":"compaction"}]}`},
		{claude, `{"messages":[{"role":"user","content":"question"}]}`, `{"messages":[{"role":"assistant","content":[{"type":"compaction","content":"checkpoint"}]}]}`},
	} {
		t.Run(string(tc.format), func(t *testing.T) {
			p := newPlugin(func(method string, _ any, _ any) *rpcError {
				t.Errorf("unexpected host callback %s", method)
				return &rpcError{Code: "unexpected"}
			})
			t.Cleanup(p.shutdown)
			p.startEngine = func(context.Context, context.Context) (engine, error) {
				t.Error("unexpected worker start")
				return engine{}, errors.New("unexpected worker")
			}
			for _, pair := range [][2]string{{tc.plain, tc.native}, {tc.native, tc.plain}, {"", tc.native}} {
				for _, stream := range []bool{false, true} {
					_, failure := p.execute(executorRequest{Model: "model", SourceFormat: tc.format, Format: tc.format, Stream: stream, Headers: http.Header{"X-Session-Id": {"s"}}, Metadata: map[string]any{"caller_scope": "fixture", "request_path": paths[tc.format]}, OriginalRequest: []byte(pair[0]), Payload: []byte(pair[1])})
					if failure == nil || failure.Code != "unsupported_request" || failure.HTTPStatus != http.StatusBadRequest {
						t.Fatalf("stream=%t: unexpected result %+v", stream, failure)
					}
				}
			}
		})
	}
}

func TestClassifyReturnsSessionForTheSameEligibleRequest(t *testing.T) {
	metadata := map[string]any{"caller_scope": "owner", "request_path": paths[chat]}
	payload := []byte(`{"messages":[{"role":"user","content":"hi"}],"session_id":"body-session"}`)
	reason, session, _ := classify("model", chat, http.Header{}, metadata, payload)
	if reason != compressible || session != "body-session" {
		t.Fatalf("classify = (%q, %q)", reason, session)
	}
	if session, _ := requestSession("model", chat, http.Header{}, metadata, payload); session == "" {
		t.Fatal("requestSession rejected an eligible request")
	}
}

func TestOnlyActionableReasonsAreLogged(t *testing.T) {
	for reason := range silentReasons {
		if !silentReasons[reason] {
			t.Fatalf("%q is not actionable", reason)
		}
	}
	for _, reason := range []skipReason{otherEndpoint, unsupportedFormat, alternateMode, nestedCallback, websocketUpgrade, invalidPayload, emptyConversation, previousResponse, encryptedReasoning, compressible} {
		if silentReasons[reason] {
			t.Fatalf("%q must stay quiet: it is normal traffic", reason)
		}
	}
}

func TestMultipleChatChoicesStayOnCPARoute(t *testing.T) {
	meta := map[string]any{"caller_scope": "a", "request_path": paths[chat]}
	for _, tc := range []struct {
		n      string
		reason skipReason
	}{{"1", compressible}, {"2", multipleChoices}, {"0", invalidPayload}} {
		body := []byte(`{"model":"m","n":` + tc.n + `,"stream":true,"messages":[{"role":"user","content":"question"}]}`)
		reason, _, _ := classify("m", chat, nil, meta, body)
		if reason != tc.reason {
			t.Errorf("n=%s: got %s, want %s", tc.n, reason, tc.reason)
		}
	}
}
