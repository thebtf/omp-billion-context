package main

import (
	"context"
	"encoding/json"
	"net/http"
	"strings"
	"testing"
)

// assertReceiptCall checks one call against the agreed shape: an absent field
// means the provider did not report a believable number for it.
func assertReceiptCall(t *testing.T, value foldReceiptCall, input, output, bound int64) {
	t.Helper()
	for _, field := range []struct {
		name string
		got  *int64
		want int64
	}{
		{"inputTokens", value.InputTokens, input},
		{"outputTokens", value.OutputTokens, output},
		{"inputLowerBound", value.InputLowerBound, bound},
	} {
		if field.want < 0 {
			if field.got != nil {
				t.Fatalf("%s = %d, want absent", field.name, *field.got)
			}
			continue
		}
		if field.got == nil || *field.got != field.want {
			t.Fatalf("%s = %v, want %d", field.name, field.got, field.want)
		}
	}
}

func countPtr(value int64) *int64 { return &value }

// One provider record, read once, per protocol. Claude reports its uncached
// input separately, so a partial record proves a lower bound and never a total;
// a translator that synthesizes input_tokens: 0 and output_tokens: 0 for a
// missing record must not become a measured zero.
func TestFoldReceiptParsesProviderUsage(t *testing.T) {
	for _, tc := range []struct {
		name   string
		format protocol
		body   string
		input  int64
		output int64
		bound  int64
	}{
		{"chat exact", chat, `{"usage":{"prompt_tokens":500,"completion_tokens":24}}`, 500, 24, -1},
		{"chat total with cached detail", chat, `{"usage":{"prompt_tokens":500,"completion_tokens":24,"prompt_tokens_details":{"cached_tokens":400}}}`, 500, 24, -1},
		{"responses exact", responses, `{"usage":{"input_tokens":250,"output_tokens":40}}`, 250, 40, -1},
		{"claude three buckets", claude, `{"type":"message_start","message":{"usage":{"input_tokens":20,"cache_read_input_tokens":75,"cache_creation_input_tokens":5}}}`, 100, -1, -1},
		{"claude uncached only", claude, `{"type":"message_start","message":{"usage":{"input_tokens":20}}}`, -1, -1, 20},
		{"claude two known buckets", claude, `{"type":"message_start","message":{"usage":{"input_tokens":20,"cache_creation_input_tokens":5}}}`, -1, -1, 25},
		{"claude synthesized zeros", claude, `{"type":"message","usage":{"input_tokens":0,"output_tokens":0}}`, -1, -1, -1},
		{"chat synthesized zeros", chat, `{"usage":{"prompt_tokens":0,"completion_tokens":0}}`, -1, -1, -1},
		{"no usage at all", chat, `{"choices":[]}`, -1, -1, -1},
		{"negative input", chat, `{"usage":{"prompt_tokens":-5,"completion_tokens":9}}`, -1, 9, -1},
		{"fractional output", chat, `{"usage":{"prompt_tokens":10,"completion_tokens":1.5}}`, 10, -1, -1},
		{"duplicate key", chat, `{"usage":{"prompt_tokens":10,"prompt_tokens":11}}`, -1, -1, -1},
		{"contradictory spellings", chat, `{"usage":{"output_tokens":5,"completion_tokens":6}}`, -1, -1, -1},
		{"beyond exact range", responses, `{"usage":{"input_tokens":9007199254740993}}`, -1, -1, -1},
		{"claude unreadable bucket", claude, `{"type":"message_start","message":{"usage":{"input_tokens":20,"cache_read_input_tokens":"lots"}}}`, -1, -1, -1},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var u wireUsage
			u.fold = true
			u.record([]byte(tc.body))
			u.finish()
			assertReceiptCall(t, u.receiptCall(tc.format), tc.input, tc.output, tc.bound)
		})
	}
}

// CPA may deliver a stream in arbitrary pieces; one byte at a time is the worst
// case and must read the same counts as the whole body.
func TestFoldReceiptReadsFragmentedStreams(t *testing.T) {
	for _, tc := range []struct {
		name   string
		format protocol
		stream string
		input  int64
		output int64
	}{
		{
			name: "chat", format: chat,
			stream: "data: {\"choices\":[{\"delta\":{\"content\":\"hi\"}}]}\n\n" +
				"data: {\"choices\":[{\"delta\":{},\"finish_reason\":\"stop\"}],\"usage\":{\"prompt_tokens\":300,\"completion_tokens\":12}}\n\n" +
				"data: [DONE]\n\n",
			input: 300, output: 12,
		},
		{
			name: "claude", format: claude,
			stream: "event: message_start\ndata: {\"type\":\"message_start\",\"message\":{\"usage\":{\"input_tokens\":20,\"cache_read_input_tokens\":75,\"cache_creation_input_tokens\":5}}}\n\n" +
				"event: message_delta\ndata: {\"type\":\"message_delta\",\"usage\":{\"output_tokens\":90}}\n\n",
			input: 100, output: 90,
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var u wireUsage
			u.fold = true
			for _, b := range []byte(tc.stream) {
				u.record([]byte{b})
			}
			u.finish()
			assertReceiptCall(t, u.receiptCall(tc.format), tc.input, tc.output, -1)
		})
	}
}

// An interrupted dispatch keeps its place in the list with unknown usage. A
// complete HTTP error response that reports usage keeps those positive fields,
// because the provider answered and said what it counted.
func TestFoldReceiptDistinguishesInterruptedDispatchFromCompleteError(t *testing.T) {
	for _, tc := range []struct {
		name  string
		base  hostCall
		input int64
		out   int64
	}{
		{
			name: "interrupted",
			base: func(method string, payload, into any) *rpcError {
				return kernelError("upstream_stream", "The provider stream failed", 502)
			},
			input: -1, out: -1,
		},
		{
			name: "complete error with usage",
			base: func(method string, payload, into any) *rpcError {
				if method == hostModelExecute {
					*into.(*hostModelResponse) = hostModelResponse{StatusCode: http.StatusBadRequest, Body: []byte(`{"usage":{"prompt_tokens":120,"completion_tokens":3}}`)}
				}
				return nil
			},
			input: 120, out: 3,
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			op := newFoldOperation()
			observe, settle := observedCall(t, op, tc.base)
			var reply hostModelResponse
			observe(hostModelExecute, hostModelRequest{}, &reply)
			settle(false)
			receipt := op.receipt()
			if receipt == nil || len(receipt.Calls) != 1 {
				t.Fatalf("a dispatch that entered the host left the receipt: %+v", receipt)
			}
			assertReceiptCall(t, receipt.Calls[0], tc.input, tc.out, -1)
		})
	}
}

// A slot is reserved before its call is sent, so the list follows the sends even
// when the callbacks settle in the other order.
func TestFoldReceiptFollowsDispatchOrderNotSettlementOrder(t *testing.T) {
	op := newFoldOperation()
	answer := func(input, output int) hostCall {
		return func(method string, payload, into any) *rpcError {
			if method == hostModelExecute {
				body, _ := json.Marshal(map[string]any{"usage": map[string]any{"prompt_tokens": input, "completion_tokens": output}})
				*into.(*hostModelResponse) = hostModelResponse{StatusCode: http.StatusOK, Body: body}
			}
			return nil
		}
	}
	first, settleFirst := observedCall(t, op, answer(500, 24))
	second, settleSecond := observedCall(t, op, answer(700, 30))
	var a, b hostModelResponse
	first(hostModelExecute, hostModelRequest{}, &a)
	second(hostModelExecute, hostModelRequest{}, &b)
	settleSecond(true)
	settleFirst(true)
	receipt := op.receipt()
	if receipt == nil || len(receipt.Calls) != 2 {
		t.Fatalf("receipt = %+v", receipt)
	}
	assertReceiptCall(t, receipt.Calls[0], 500, 24, -1)
	assertReceiptCall(t, receipt.Calls[1], 700, 30, -1)
}

// The id names one operation and is distinct from another's. A list longer than
// the contract allows is dropped whole rather than truncated into a lie.
func TestFoldOperationIdentityAndCallCap(t *testing.T) {
	first, second := newFoldOperation(), newFoldOperation()
	if len(first.id) != 32 || strings.Trim(first.id, "0123456789abcdef") != "" {
		t.Fatalf("id = %q, want 32 lowercase hex characters", first.id)
	}
	if first.id == second.id {
		t.Fatal("two operations shared one id")
	}
	if first.receipt() != nil {
		t.Fatal("an operation that sent nothing reported a receipt")
	}
	for i := range maxFoldReceiptCalls {
		index := first.reserve()
		if index != i {
			t.Fatalf("slot %d = %d", i, index)
		}
		first.set(index, foldReceiptCall{OutputTokens: countPtr(int64(i + 1))})
	}
	if receipt := first.receipt(); receipt == nil || len(receipt.Calls) != maxFoldReceiptCalls {
		t.Fatalf("receipt = %+v", receipt)
	}
	if index := first.reserve(); index != -1 {
		t.Fatalf("a call past the cap took slot %d", index)
	}
	if first.receipt() != nil {
		t.Fatal("a truncated list was reported as the whole operation")
	}
}

// observedCall wires one cacheObserved callback over a stand-in worker that
// answers nothing, so the test reads only the receipt the relay records.
func observedCall(t *testing.T, op *foldOperation, base hostCall) (hostCall, func(bool)) {
	t.Helper()
	p := newPlugin(nil)
	p.startEngine = func(context.Context, context.Context) (engine, error) {
		return lifecycleWorker(t, func(string, map[string]json.RawMessage) (any, string) { return nil, "" }), nil
	}
	t.Cleanup(p.shutdown)
	return p.cacheObserved(context.Background(), strings.Repeat("a", 64), chat, "auxiliary", "", nil, op, base)
}
