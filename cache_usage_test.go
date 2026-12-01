package main

import (
	"context"
	"encoding/json"
	"net/http"
	"reflect"
	"strings"
	"testing"
)

func TestProviderCacheUsagePreservesUnknownAndExplicitZero(t *testing.T) {
	var u wireUsage
	u.record([]byte(`{"usage":{"prompt_tokens":900}}`))
	if s := u.sample(chat); s.Read != nil || *s.Input != 900 {
		t.Fatal(s)
	}
	u.record([]byte(`{"usage":{"prompt_tokens_details":{"cached_tokens":0}}}`))
	if s := u.sample(chat); s.Read == nil || *s.Read != 0 || s.Write != nil {
		t.Fatal(s)
	}
}

func TestAnthropicCacheDenominatorIncludesCreationAndRead(t *testing.T) {
	var u wireUsage
	u.record([]byte("event: message_start\ndata: {\"message\":{\"usage\":{\"input_tokens\":20,\"cache_read_input_tokens\":75,\"cache_creation_input_tokens\":5}}}\n\n"))
	u.record([]byte(`{"type":"message_delta","usage":{"output_tokens":90}}`))
	if s := u.sample(claude); s.Input == nil || *s.Input != 100 || *s.Read != 75 || *s.Write != 5 {
		t.Fatal(s)
	}
}

func TestResponsesCacheUsesFinalCumulativeUsage(t *testing.T) {
	var u wireUsage
	u.record([]byte(`{"type":"response.completed","response":{"usage":{"input_tokens":250,"input_tokens_details":{"cached_tokens":128}}}}`))
	u.record([]byte(`{"response":{"usage":{"input_tokens":250,"input_tokens_details":{"cached_tokens":128}}}}`))
	if s := u.sample(responses); s.Input == nil || *s.Input != 250 || *s.Read != 128 {
		t.Fatal(s)
	}
}

func TestResponsesCacheWriteAbsentZeroAndMeasured(t *testing.T) {
	for _, tc := range []struct {
		detail string
		want   int64
	}{{`{}`, -1}, {`{"cache_write_tokens":0}`, 0}, {`{"cache_write_tokens":64}`, 64}} {
		var u wireUsage
		u.record([]byte(`{"usage":{"input_tokens":100,"input_tokens_details":` + tc.detail + `}}`))
		got := u.sample(responses).Write
		if tc.want < 0 {
			if got != nil {
				t.Fatal(*got)
			}
		} else if got == nil || *got != tc.want {
			t.Fatal(tc.detail, got)
		}
	}
}

func TestRejectedStreamOpenRecordsOneCacheObservation(t *testing.T) {
	for _, tc := range []struct {
		status   int
		id, body string
		zero     bool
	}{
		{http.StatusTooManyRequests, "", `{}`, false}, {http.StatusBadGateway, "unused", `{"usage":{"prompt_tokens":4,"prompt_tokens_details":{"cached_tokens":0}}}`, true}, {http.StatusOK, "", `{}`, false},
	} {
		var observations []providerCacheUsage
		p := newPlugin(nil)
		p.startEngine = func(context.Context, context.Context) (engine, error) {
			return lifecycleWorker(t, func(op string, req map[string]json.RawMessage) (any, string) {
				if op == "cache" {
					var sample providerCacheUsage
					if err := json.Unmarshal(req["usage"], &sample); err != nil {
						return nil, err.Error()
					}
					observations = append(observations, sample)
				}
				return nil, ""
			}), nil
		}
		t.Cleanup(p.shutdown)
		op := newFoldOperation()
		observe, _ := p.cacheObserved(context.Background(), strings.Repeat("a", 64), chat, "auxiliary", "", nil, op, func(method string, _ any, into any) *rpcError {
			if method == hostModelExecuteStream {
				*into.(*hostModelResponse) = hostModelResponse{StatusCode: tc.status, StreamID: tc.id, Body: []byte(tc.body)}
			}
			return nil
		})
		var reply hostModelResponse
		observe(hostModelExecuteStream, nil, &reply)
		if len(observations) != 1 {
			t.Fatalf("status %d: no immediate observation", tc.status)
		}
		if tc.status == http.StatusBadGateway {
			receipt := op.receipt()
			if receipt == nil || len(receipt.Calls) != 1 || receipt.Calls[0].InputTokens == nil || *receipt.Calls[0].InputTokens != 4 {
				t.Fatal("the rejected stream open lost the usage in its HTTP response", receipt)
			}
		}
		read := observations[0].Read
		if (read != nil) != tc.zero || (read != nil && *read != 0) {
			t.Fatal("unknown and zero confused", read)
		}
		observe(hostModelStreamClose, nil, nil)
		if len(observations) != 1 {
			t.Fatal("double-counted request")
		}
	}
}

func TestPaybackRequiresAValidProtocolResponse(t *testing.T) {
	for _, tc := range []struct {
		name, frame       string
		stream, eof, want bool
	}{
		{"terminal before EOF", "data: {\"choices\":[],\"usage\":{\"prompt_tokens\":900,\"prompt_tokens_details\":{\"cached_tokens\":800}}}\n\ndata: [DONE]\n\n", true, false, true},
		{"EOF before terminal", `{"choices":[],"usage":{"prompt_tokens":900,"prompt_tokens_details":{"cached_tokens":800}}}`, true, true, false},
		{"completed JSON", `{"choices":[{"message":{"content":"done"},"finish_reason":"stop"}],"usage":{"prompt_tokens":900,"prompt_tokens_details":{"cached_tokens":800}}}`, false, false, true},
		{"incomplete private tool in HTTP 200", `{"choices":[{"message":{"tool_calls":[{"id":"fold","function":{"name":"compress","arguments":"{}"}}]},"finish_reason":"length"}],"usage":{"prompt_tokens":900,"prompt_tokens_details":{"cached_tokens":800}}}`, false, false, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			p := newPlugin(func(method string, _ any, into any) *rpcError {
				switch method {
				case hostModelExecute:
					*into.(*hostModelResponse) = hostModelResponse{StatusCode: 200, Body: []byte(tc.frame)}
				case hostModelExecuteStream:
					*into.(*hostModelResponse) = hostModelResponse{StatusCode: 200, StreamID: "fixture"}
				case hostModelStreamRead:
					*into.(*hostModelStreamChunk) = hostModelStreamChunk{Payload: []byte(tc.frame), Done: tc.eof}
				}
				return nil
			})
			t.Cleanup(p.shutdown)
			body, err := json.Marshal(map[string]any{"model": "fixture", "messages": []map[string]string{{"role": "user", "content": "next"}}, "stream": tc.stream})
			if err != nil {
				t.Fatal(err)
			}
			var seen []map[string]json.RawMessage
			p.startEngine = func(context.Context, context.Context) (engine, error) {
				return lifecycleWorker(t, func(op string, fields map[string]json.RawMessage) (any, string) {
					if op == "prepare" {
						return map[string]any{"body": json.RawMessage(body), "projection": "b1"}, ""
					}
					if op == "cache" {
						seen = append(seen, fields)
					}
					return map[string]any{}, ""
				}), nil
			}
			turn := kernelTurn{p: p, req: executorRequest{Model: "fixture", Stream: tc.stream, Format: chat, SourceFormat: chat}, original: body, session: strings.Repeat("a", 64)}
			_, f := turn.run(context.Background(), func([]byte) error { return nil })
			if (f == nil) != tc.want || len(seen) != 1 {
				t.Fatalf("failure %v, observations %d", f, len(seen))
			}
			var usage providerCacheUsage
			if json.Unmarshal(seen[0]["usage"], &usage) != nil || usage.Read == nil || *usage.Read != 800 || string(seen[0]["projection"]) != `"b1"` || (string(seen[0]["completed"]) == "true") != tc.want {
				t.Fatalf("observation: %s", seen[0])
			}
		})
	}
}

func TestFirstReplayTicketOnTransportFailure(t *testing.T) {
	for _, cancelDuringCall := range []bool{false, true} {
		ctx, cancel := context.WithCancel(context.Background())
		p := newPlugin(func(string, any, any) *rpcError {
			cancel()
			return &rpcError{Code: "cancelled"}
		})
		body := json.RawMessage(`{"model":"fixture","messages":[{"role":"user","content":"next"}]}`)
		var report string
		p.startEngine = func(context.Context, context.Context) (engine, error) {
			return lifecycleWorker(t, func(op string, fields map[string]json.RawMessage) (any, string) {
				switch op {
				case "prepare":
					return map[string]any{"body": map[string]any{"model": "fixture", "messages": []string{"next"}, "stream": !cancelDuringCall}, "projection": "b1", "firstReplayTicket": "one"}, ""
				case "releaseReplay":
					report = op + string(fields["ticket"])
				case "cache":
					var receipt firstReplayReceipt
					if json.Unmarshal(fields["firstReplay"], &receipt) == nil {
						report = op + receipt.Ticket + string(fields["completed"])
					}
				}
				return map[string]any{}, ""
			}), nil
		}
		turn := kernelTurn{p: p, req: executorRequest{Model: "fixture", Format: chat, SourceFormat: chat}, original: body, session: strings.Repeat("a", 64)}
		_, failure := turn.run(ctx, func([]byte) error { return nil })
		cancel()
		p.shutdown()
		want := `releaseReplay"one"`
		if cancelDuringCall {
			want = "cacheonefalse"
		}
		if failure == nil || report != want {
			t.Fatalf("cancel during call=%v: failure=%v report=%q, want %q", cancelDuringCall, failure, report, want)
		}
	}
}

func sampleJSON(t *testing.T, format protocol, body string) map[string]any {
	t.Helper()
	var u wireUsage
	u.record([]byte(body))
	encoded, err := json.Marshal(u.sample(format))
	if err != nil {
		t.Fatal(err)
	}
	var got map[string]any
	if err := json.Unmarshal(encoded, &got); err != nil {
		t.Fatal(err)
	}
	return got
}

func TestCachePairRequiresProofOfBothHalves(t *testing.T) {
	for _, tc := range []struct {
		name, body, want string
	}{
		{"missing total", `{"usage":{"prompt_tokens_details":{"cached_tokens":900}}}`, `{"readTokens":900}`},
		{"translated zero is not a full miss", `{"usage":{"prompt_tokens_details":{"cached_tokens":0}}}`, `{"readTokens":0}`},
		{"openai positive read with total", `{"usage":{"prompt_tokens":100,"prompt_tokens_details":{"cached_tokens":80}}}`, `{"readTokens":80,"inputTokens":100,"missTokens":20}`},
		{"deepseek explicit pair", `{"usage":{"prompt_cache_hit_tokens":80,"prompt_cache_miss_tokens":20}}`, `{"readTokens":80,"inputTokens":100,"missTokens":20}`},
		{"deepseek full miss", `{"usage":{"prompt_tokens":100,"prompt_cache_hit_tokens":0,"prompt_cache_miss_tokens":100}}`, `{"readTokens":0,"inputTokens":100,"missTokens":100}`},
		{"deepseek explicit zero hit with total", `{"usage":{"prompt_tokens":100,"prompt_cache_hit_tokens":0}}`, `{"readTokens":0,"inputTokens":100,"missTokens":100}`},
		{"deepseek hit with total", `{"usage":{"prompt_tokens":100,"prompt_cache_hit_tokens":80}}`, `{"readTokens":80,"inputTokens":100,"missTokens":20}`},
		{"deepseek miss with total", `{"usage":{"prompt_tokens":100,"prompt_cache_miss_tokens":20}}`, `{"readTokens":80,"inputTokens":100,"missTokens":20}`},
		{"hit plus miss disagrees with total", `{"usage":{"prompt_tokens":110,"prompt_cache_hit_tokens":80,"prompt_cache_miss_tokens":20}}`, `{"inputTokens":110}`},
		{"hit plus miss disagrees with cached", `{"usage":{"prompt_tokens_details":{"cached_tokens":60},"prompt_cache_hit_tokens":80,"prompt_cache_miss_tokens":20}}`, `{}`},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var want, got any
			if err := json.Unmarshal([]byte(tc.want), &want); err != nil {
				t.Fatal(err)
			}
			encoded, _ := json.Marshal(sampleJSON(t, chat, tc.body))
			if err := json.Unmarshal(encoded, &got); err != nil {
				t.Fatal(err)
			}
			if !reflect.DeepEqual(got, want) {
				t.Fatalf("%s: got %s want %s", tc.name, encoded, tc.want)
			}
		})
	}
}

func TestUnreadableCountsContradictInsteadOfVanishing(t *testing.T) {
	for _, body := range []string{
		`{"usage":{"prompt_tokens":100,"prompt_prompt_cache_hit_tokens":-5,"prompt_cache_hit_tokens":-5,"prompt_cache_miss_tokens":20}}`,
		`{"usage":{"prompt_tokens":100,"prompt_cache_hit_tokens":"80","prompt_cache_miss_tokens":20}}`,
		`{"usage":{"prompt_tokens":100,"prompt_cache_hit_tokens":80.5,"prompt_cache_miss_tokens":20}}`,
		`{"usage":{"prompt_tokens":100,"prompt_cache_hit_tokens":9007199254740992,"prompt_cache_miss_tokens":20}}`,
		`{"usage":{"prompt_tokens":100,"prompt_cache_miss_tokens":-20}}`,
		`{"usage":{"prompt_tokens":"100","prompt_tokens_details":{"cached_tokens":80}}}`,
	} {
		got := sampleJSON(t, chat, body)
		if got["missTokens"] != nil || got["readTokens"] != nil {
			t.Fatalf("%s certified an unreadable record: %v", body, got)
		}
	}
}

func TestCacheWriteBeyondUncachedInputWithdrawsThePair(t *testing.T) {
	got := sampleJSON(t, chat, `{"usage":{"prompt_tokens":100,"prompt_tokens_details":{"cached_tokens":80,"cache_write_tokens":40}}}`)
	if got["missTokens"] != nil || got["writeTokens"] != nil {
		t.Fatalf("write larger than the uncached input was reported: %v", got)
	}
	if got["inputTokens"] != float64(100) {
		t.Fatalf("known total lost: %v", got)
	}
	fits := sampleJSON(t, chat, `{"usage":{"prompt_tokens":100,"prompt_tokens_details":{"cached_tokens":80,"cache_write_tokens":20}}}`)
	if fits["writeTokens"] != float64(20) || fits["missTokens"] != float64(20) {
		t.Fatalf("a fitting write was dropped: %v", fits)
	}
}

func TestAnthropicMissCountsCreationAndUncachedInput(t *testing.T) {
	got := sampleJSON(t, claude, `{"usage":{"input_tokens":8,"cache_read_input_tokens":80,"cache_creation_input_tokens":12}}`)
	want := map[string]any{"readTokens": float64(80), "writeTokens": float64(12), "inputTokens": float64(100), "missTokens": float64(20)}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("got %v want %v", got, want)
	}
	// One absent part leaves the denominator unknown, not partial.
	for _, body := range []string{
		`{"usage":{"input_tokens":8,"cache_read_input_tokens":80}}`,
		`{"usage":{"input_tokens":8,"cache_creation_input_tokens":12}}`,
		`{"usage":{"cache_read_input_tokens":80,"cache_creation_input_tokens":12}}`,
	} {
		got := sampleJSON(t, claude, body)
		if got["inputTokens"] != nil || got["missTokens"] != nil {
			t.Fatalf("%s kept a partial denominator: %v", body, got)
		}
	}
}

func TestSplitFramesKeepTheirUsageOnce(t *testing.T) {
	frames := []string{
		`event: message_start` + "\n" + `data: {"message":{"usage":{"input_tokens":8,`,
		`"cache_read_input_tokens":80,"cache_creation_input_tokens":12}}}` + "\n\n",
	}
	var u wireUsage
	for _, frame := range frames {
		for _, piece := range []string{frame[:len(frame)/2], frame[len(frame)/2:]} {
			u.record([]byte(piece))
		}
	}
	u.record([]byte(`{"type":"message_delta","usage":{"output_tokens":90}}` + "\n"))
	u.finish()
	if s := u.sample(claude); s.Input == nil || *s.Input != 100 || s.Read == nil || *s.Read != 80 || s.Write == nil || *s.Write != 12 {
		t.Fatal(s)
	}
}

func TestCumulativeSnapshotsReplaceInsteadOfAccumulate(t *testing.T) {
	var u wireUsage
	for _, part := range []string{
		"data: {\"choices\":[],\"usage\":{\"prompt_tokens\":300,\"prompt_tokens_details\":{\"cached_tokens\":100}}}\n\n",
		"data: {\"choices\":[],\"usage\":{\"prompt_tokens\":300,\"prompt_tokens_details\":{\"cached_tokens\":250}}}\n\n",
		"data: [DONE]\n\n",
	} {
		u.record([]byte(part))
	}
	u.finish()
	if s := u.sample(chat); s.Input == nil || *s.Input != 300 || s.Read == nil || *s.Read != 250 || s.Miss == nil || *s.Miss != 50 {
		t.Fatal(s)
	}
}

func TestUnterminatedFrameIsNotACertainReport(t *testing.T) {
	var u wireUsage
	u.record([]byte("data: {\"choices\":[],\"usage\":{\"prompt_tokens\":100,\"prompt_tokens_details\":{\"cached_tokens\":80}}}\n\n"))
	u.record([]byte("data: {\"choices\":[],\"usage\":{\"prompt_tokens\":100,\"prompt_tokens_det"))
	u.finish()
	if s := u.sample(chat); s.Read == nil || *s.Read != 80 || s.Miss == nil || *s.Miss != 20 {
		t.Fatal(s)
	}
	if s := u.sample(responses); s.Read != nil {
		t.Fatal("a cut frame certified a record", s)
	}
}

func TestStudiedUsageSurvivesWithoutCountingTwice(t *testing.T) {
	var u wireUsage
	body := `{"type":"message","usage":{"input_tokens":8,"cache_read_input_tokens":80,"cache_creation_input_tokens":12}}`
	u.record([]byte(body))
	u.record([]byte("\n"))
	u.finish()
	if s := u.sample(claude); s.Input == nil || *s.Input != 100 || s.Miss == nil || *s.Miss != 20 {
		t.Fatal(s)
	}
}

func TestSnapshotsCannotBorrowCountsFromAnotherPacket(t *testing.T) {
	var u wireUsage
	u.record([]byte(`{"usage":{"prompt_tokens":100,"prompt_tokens_details":{"cached_tokens":80}}}`))
	u.record([]byte(`{"usage":{"prompt_tokens":300}}`))
	if s := u.sample(chat); s.Miss != nil || s.Read != nil || s.Input == nil || *s.Input != 300 {
		t.Fatal(s)
	}
	for _, raw := range []string{
		`{"usage":{"prompt_tokens":100,"prompt_tokens":150,"prompt_tokens_details":{"cached_tokens":80}}}`,
		`{"usage":{"prompt_tokens":100,"prompt_tokens_details":null,"prompt_cache_hit_tokens":80}}`,
		`{"usage":{"prompt_tokens":100,"prompt_tokens_details":{"cached_tokens":80,"cached_creation_tokens":3,"cache_write_tokens":12}}}`,
		`{"usage":{"prompt_tokens":100,"prompt_tokens_details":{"cached_tokens":80,"cache_creation_tokens":4,"cache_write_tokens":12}}}`,
		`{"usage":{"prompt_tokens":100,"prompt_tokens_details":{"cached_tokens":80,"cache_write_tokens":"bad"}}}`,
	} {
		if s := sampleJSON(t, chat, raw); s["missTokens"] != nil {
			t.Fatalf("ambiguous measurement certified: %v", s)
		}
	}
}

func TestReceiptFieldsIgnoreUnrelatedMetadataAndReadEscapedKeys(t *testing.T) {
	got := sampleJSON(t, chat, `{"vendorField":true,"us\u0061ge":{"prompt_tokens":100,"prompt_tokens_details":{"cached_tokens":80,"vendorField":1}}}`)
	if got["missTokens"] != float64(20) {
		t.Fatal(got)
	}
	for _, raw := range []string{`{"usage":{"prompt_cache_hit_tokens":80,"prompt_cache_miss_tokens":20,"cache_write_tokens":40}}`, `{"usage":{"prompt_cache_hit_tokens":80,"prompt_tokens_details":{"cached_tokens":60}}}`} {
		if got := sampleJSON(t, chat, raw); len(got) != 0 {
			t.Fatal(got)
		}
	}
}

func TestCacheRecoversAtSplitCRLFAfterOversize(t *testing.T) {
	var u wireUsage
	u.record([]byte("data:" + strings.Repeat("x", maxSSEFrameBytes) + "\r\n"))
	u.record([]byte("\r"))
	u.record([]byte("\ndata: {\"usage\":{\"prompt_tokens\":100,\"prompt_cache_hit_tokens\":80}}\r\n\r\n"))
	if got := u.sample(chat); got.Miss == nil || *got.Miss != 20 {
		t.Fatal(got)
	}
	u.record([]byte(`{"text":"`))
	u.record([]byte(strings.Repeat("a", maxSSEFrameBytes)))
	u.finish()
	if got := u.sample(chat); got.Miss != nil {
		t.Fatal(got)
	}
}

func TestCacheFrameBoundaries(t *testing.T) {
	const payload = `{"usage":{"prompt_tokens":100,"prompt_tokens_details":{"cached_tokens":80}}}`
	var raw, sse, oversized wireUsage
	for i := range []byte(payload) {
		raw.record([]byte(payload[i : i+1]))
	}
	raw.finish()
	if s := raw.sample(chat); s.Miss == nil || *s.Miss != 20 {
		t.Fatal(s)
	}
	sse.record([]byte("data: " + payload + "\ndata: {"))
	sse.finish()
	if s := sse.sample(chat); s.Miss != nil {
		t.Fatalf("a truncated multi-line frame certified usage: %v", s)
	}
	oversized.record([]byte(`{"text":"`))
	oversized.record([]byte(strings.Repeat("x", maxSSEFrameBytes+1)))
	oversized.record([]byte(`"}`))
	oversized.record([]byte("data: " + payload + "\n\n"))
	oversized.finish()
	if s := oversized.sample(chat); s.Miss == nil || *s.Miss != 20 {
		t.Fatal(s)
	}
}

func TestSessionlessObservationDoesNotStartAnEngine(t *testing.T) {
	started := 0
	p := newPlugin(nil)
	p.startEngine = func(context.Context, context.Context) (engine, error) {
		started++
		return engine{}, nil
	}
	t.Cleanup(p.shutdown)
	observe, settle := p.cacheObserved(context.Background(), "", chat, "passthrough", "", nil, nil, func(method string, _ any, into any) *rpcError {
		if method == hostModelExecute {
			*into.(*hostModelResponse) = hostModelResponse{StatusCode: 200, Body: []byte(`{"usage":{"prompt_tokens":100,"prompt_tokens_details":{"cached_tokens":80}}}`)}
		}
		return nil
	})
	var reply hostModelResponse
	if f := observe(hostModelExecute, nil, &reply); f != nil {
		t.Fatal(f)
	}
	settle(true)
	if started != 0 {
		t.Fatal("a sessionless observation started an engine")
	}
	if reply.StatusCode != 200 {
		t.Fatal(reply)
	}
}
