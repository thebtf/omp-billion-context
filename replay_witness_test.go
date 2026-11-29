package main

import (
	"encoding/hex"
	"strings"
	"testing"
)

// witness is the public shape of one evidence calculation. The tests below only
// ever read these four values, so they keep their meaning if the builder inside
// replay_witness.go is rewritten.
type witness struct {
	count  int
	prefix string
	full   string
	safe   bool
}

func replayEvidence(format protocol, original, actual []byte, previousCount int) witness {
	count, prefix, full, safe := replayDigests(format, original, actual, previousCount)
	return witness{count: count, prefix: prefix, full: full, safe: safe}
}

func requireEvidence(t *testing.T, label string, w witness) {
	t.Helper()
	if !w.safe {
		t.Fatalf("%s: refused a request that must be signable", label)
	}
	for _, digest := range []string{w.prefix, w.full} {
		if len(digest) != 2*32 {
			t.Fatalf("%s: digest %q is not a SHA-256 hex string", label, digest)
		}
		if _, err := hex.DecodeString(digest); err != nil {
			t.Fatalf("%s: digest %q is not hex: %v", label, digest, err)
		}
	}
}

// A saved fold may be reused only when this request's prefix is exactly the
// previous request's full. An ordinary append, a reordered root envelope and a
// changed stream flag are the cases that must stay reusable; everything else
// must not be able to announce a stale fold.
func TestReplayDigestsAppendMatchesTheSavedFull(t *testing.T) {
	for _, tc := range []struct {
		name         string
		format       protocol
		prev         string
		next         string
		previousSize int
	}{
		{
			name:         "chat",
			format:       chat,
			prev:         `{"model":"m","stream":false,"messages":[{"role":"user","content":"one"},{"role":"assistant","content":"two"}]}`,
			next:         `{"model":"m","stream":false,"messages":[{"role":"user","content":"one"},{"role":"assistant","content":"two"},{"role":"user","content":"three"}]}`,
			previousSize: 2,
		},
		{
			name:         "messages",
			format:       claude,
			prev:         `{"model":"m","max_tokens":16,"system":"guidance","messages":[{"role":"user","content":"one"},{"role":"assistant","content":[{"type":"text","text":"two"}]}]}`,
			next:         `{"model":"m","max_tokens":16,"system":"guidance","messages":[{"role":"user","content":"one"},{"role":"assistant","content":[{"type":"text","text":"two"}]},{"role":"user","content":"three"}]}`,
			previousSize: 2,
		},
		{
			name:         "responses",
			format:       responses,
			prev:         `{"model":"m","instructions":"guidance","input":[{"type":"message","role":"user","content":"one"},{"type":"message","role":"assistant","content":"two"}]}`,
			next:         `{"model":"m","instructions":"guidance","input":[{"type":"message","role":"user","content":"one"},{"type":"message","role":"assistant","content":"two"},{"type":"message","role":"user","content":"three"}]}`,
			previousSize: 2,
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			saved := replayEvidence(tc.format, nil, []byte(tc.prev), 0)
			requireEvidence(t, "previous", saved)
			if saved.count != tc.previousSize {
				t.Fatalf("count = %d, want %d", saved.count, tc.previousSize)
			}
			appended := replayEvidence(tc.format, nil, []byte(tc.next), saved.count)
			requireEvidence(t, "append", appended)
			if appended.count != saved.count+1 {
				t.Fatalf("count = %d, want %d", appended.count, saved.count+1)
			}
			if appended.prefix != saved.full {
				t.Fatal("the first saved-count items of an append must hash to the saved full")
			}
			if appended.full == saved.full {
				t.Fatal("the appended history must not equal the previous full")
			}
		})
	}
}

func TestReplayDigestsIgnoresTheRootSerializationOrder(t *testing.T) {
	history := `[{"role":"user","content":"one"},{"role":"assistant","content":"two"}]`
	a := []byte(`{"model":"m","stream":false,"temperature":0.2,"messages":` + history + `}`)
	b := []byte(`{"temperature":0.2,"messages":` + history + `,"stream":false,"model":"m"}`)
	first, second := replayEvidence(chat, nil, a, 1), replayEvidence(chat, nil, b, 1)
	requireEvidence(t, "first", first)
	requireEvidence(t, "second", second)
	if first.prefix != second.prefix || first.full != second.full {
		t.Fatal("CPA reserializing the root envelope must not read as a changed conversation")
	}
}

func TestReplayDigestsIgnoresTheStreamTransportFlag(t *testing.T) {
	history := `[{"role":"user","content":"one"},{"role":"assistant","content":"two"}]`
	streamed := replayEvidence(chat, nil, []byte(`{"model":"m","stream":true,"messages":`+history+`}`), 2)
	buffered := replayEvidence(chat, nil, []byte(`{"model":"m","stream":false,"messages":`+history+`}`), 2)
	requireEvidence(t, "stream", streamed)
	requireEvidence(t, "buffered", buffered)
	if streamed.prefix != buffered.prefix || streamed.full != buffered.full {
		t.Fatal("the stream transport flag carries no replay meaning")
	}
}

func TestReplayDigestsSignsTheSameRequestTwiceIdentically(t *testing.T) {
	body := []byte(`{"model":"m","messages":[{"role":"user","content":"one"},{"role":"assistant","content":"two"}]}`)
	first, second := replayEvidence(chat, nil, body, 1), replayEvidence(chat, nil, body, 1)
	requireEvidence(t, "first", first)
	requireEvidence(t, "second", second)
	if first.prefix != second.prefix || first.full != second.full || first.count != second.count {
		t.Fatal("the same bytes and boundary must produce the same evidence")
	}
}

// Every case here must be unable to match the saved full digest. A conservative
// refusal is allowed; reusing the saved fold is not.
func TestReplayDigestsNeverMatchesAChangedConversation(t *testing.T) {
	for _, tc := range []struct {
		name   string
		format protocol
		prev   string
		next   string
	}{
		{
			name:   "reordered history",
			format: chat,
			prev:   `{"model":"m","messages":[{"role":"user","content":"one"},{"role":"assistant","content":"two"}]}`,
			next:   `{"model":"m","messages":[{"role":"assistant","content":"two"},{"role":"user","content":"one"}]}`,
		},
		{
			name:   "shortened history",
			format: chat,
			prev:   `{"model":"m","messages":[{"role":"user","content":"one"},{"role":"assistant","content":"two"}]}`,
			next:   `{"model":"m","messages":[{"role":"assistant","content":"two"}]}`,
		},
		{
			name:   "inserted item",
			format: chat,
			prev:   `{"model":"m","messages":[{"role":"user","content":"one"},{"role":"assistant","content":"two"}]}`,
			next:   `{"model":"m","messages":[{"role":"user","content":"one"},{"role":"user","content":"extra"},{"role":"assistant","content":"two"}]}`,
		},
		{
			name:   "changed tool definitions",
			format: chat,
			prev:   `{"model":"m","messages":[{"role":"user","content":"one"},{"role":"assistant","content":"two"}],"tools":[{"type":"function","function":{"name":"lookup"}}]}`,
			next:   `{"model":"m","messages":[{"role":"user","content":"one"},{"role":"assistant","content":"two"}],"tools":[{"type":"function","function":{"name":"search"}}]}`,
		},
		{
			name:   "changed system prompt",
			format: claude,
			prev:   `{"model":"m","system":"be brief","messages":[{"role":"user","content":"one"},{"role":"assistant","content":"two"}]}`,
			next:   `{"model":"m","system":"be thorough","messages":[{"role":"user","content":"one"},{"role":"assistant","content":"two"}]}`,
		},
		{
			name:   "changed instructions",
			format: responses,
			prev:   `{"model":"m","instructions":"be brief","input":[{"type":"message","role":"user","content":"one"},{"type":"message","role":"assistant","content":"two"}]}`,
			next:   `{"model":"m","instructions":"be thorough","input":[{"type":"message","role":"user","content":"one"},{"type":"message","role":"assistant","content":"two"}]}`,
		},
		{
			name:   "changed structured number",
			format: claude,
			prev:   `{"model":"m","messages":[{"role":"assistant","content":[{"type":"tool_use","id":"t1","name":"lookup","input":{"limit":1}}]}]}`,
			next:   `{"model":"m","messages":[{"role":"assistant","content":[{"type":"tool_use","id":"t1","name":"lookup","input":{"limit":2}}]}]}`,
		},
		{
			name:   "changed tool failure with the same id and text",
			format: claude,
			prev:   `{"model":"m","messages":[{"role":"user","content":"go"},{"role":"assistant","content":[{"type":"tool_use","id":"toolu_1","name":"lookup","input":{"q":"rows"}}]},{"role":"user","content":[{"type":"tool_result","tool_use_id":"toolu_1","content":"quota exceeded","is_error":false}]}]}`,
			next:   `{"model":"m","messages":[{"role":"user","content":"go"},{"role":"assistant","content":[{"type":"tool_use","id":"toolu_1","name":"lookup","input":{"q":"rows"}}]},{"role":"user","content":[{"type":"tool_result","tool_use_id":"toolu_1","content":"quota exceeded","is_error":true}]}]}`,
		},
		{
			name:   "duplicate text in another role",
			format: chat,
			prev:   `{"model":"m","messages":[{"role":"user","content":"same"},{"role":"assistant","content":"same"},{"role":"user","content":"tail"}]}`,
			next:   `{"model":"m","messages":[{"role":"assistant","content":"same"},{"role":"user","content":"same"},{"role":"user","content":"tail"}]}`,
		},
		{
			name:   "scalar versus array history",
			format: responses,
			prev:   `{"model":"m","input":[{"type":"message","role":"user","content":"one"}]}`,
			next:   `{"model":"m","input":"one"}`,
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			saved := replayEvidence(tc.format, nil, []byte(tc.prev), 0)
			requireEvidence(t, "previous", saved)
			if saved.count == 0 {
				t.Fatal("fixture has no history to sign")
			}
			next := replayEvidence(tc.format, nil, []byte(tc.next), saved.count)
			if next.safe && (next.prefix == saved.full || next.full == saved.full) {
				t.Fatal("a changed conversation matched the saved evidence")
			}
		})
	}
}

// An explicitly failed tool result must leave the request unsigned, so the
// caller sends the original bytes once and the model sees the correction. The
// check reads a typed position, which means a JSON-escaped discriminator counts
// as the same block, and a non-boolean flag is malformed rather than success.
func TestReplayDigestsRefusesAnExplicitlyFailedToolResult(t *testing.T) {
	const head = `{"model":"m","messages":[{"role":"user","content":"go"},{"role":"assistant","content":[{"type":"tool_use","id":"toolu_1","name":"lookup","input":{"q":"rows"}}]},{"role":"user","content":[`
	const tail = `]}]}`
	for _, tc := range []struct {
		name string
		body string
		safe bool
	}{
		{"changing an absent flag to true", `{"type":"tool_result","tool_use_id":"toolu_1","content":"quota exceeded","is_error":true}`, false},
		{"escaped discriminator", `{"type":"tool\u005fresult","tool_use_id":"toolu_1","content":"quota exceeded","is_error":true}`, false},
		{"explicit true", `{"type":"tool_result","tool_use_id":"toolu_1","content":"quota exceeded","is_error":true}`, false},
		{"explicit false", `{"type":"tool_result","tool_use_id":"toolu_1","content":"quota exceeded","is_error":false}`, true},
		{"absent flag", `{"type":"tool_result","tool_use_id":"toolu_1","content":"quota exceeded"}`, true},
		{"malformed flag", `{"type":"tool_result","tool_use_id":"toolu_1","content":"quota exceeded","is_error":"yes"}`, false},
		{"plain text block", `{"type":"text","text":"quota exceeded"}`, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			body := []byte(head + tc.body + tail)
			got := replayEvidence(claude, nil, body, 0)
			if got.safe != tc.safe {
				t.Fatalf("safe = %t, want %t", got.safe, tc.safe)
			}
		})
	}
	// The failed and successful variants differ in one flag and nothing else, so
	// a changed failure can never look like the saved success.
	success := replayEvidence(claude, nil, []byte(head+`{"type":"tool_result","tool_use_id":"toolu_1","content":"quota exceeded","is_error":false}`+tail), 0)
	failure := replayEvidence(claude, nil, []byte(head+`{"type":"tool_result","tool_use_id":"toolu_1","content":"quota exceeded","is_error":true}`+tail), success.count)
	requireEvidence(t, "success", success)
	if failure.safe && failure.prefix == success.full {
		t.Fatal("the corrected failure reused the saved success")
	}
}

// A structured number the worker's JSON round trip cannot represent must be
// refused on its first trip. Digits inside a string are text and are signed
// normally.
func TestReplayDigestsRefusesUnrepresentableNumbers(t *testing.T) {
	toolUse := func(input string) []byte {
		return []byte(`{"model":"m","messages":[{"role":"assistant","content":[{"type":"tool_use","id":"t1","name":"lookup","input":` + input + `}]}]}`)
	}
	for _, tc := range []struct {
		name  string
		input string
		safe  bool
	}{
		{"exact double range", `{"limit":9007199254740992}`, true},
		{"small integer", `{"limit":7}`, true},
		{"unrepresentable integer", `{"limit":9007199254740993}`, false},
		{"unrepresentable decimal", `{"limit":9007199254740993.0}`, false},
		{"overflowing exponent", `{"limit":1e400}`, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			got := replayEvidence(claude, nil, toolUse(tc.input), 0)
			if got.safe != tc.safe {
				t.Fatalf("first use: safe = %t, want %t", got.safe, tc.safe)
			}
		})
	}
	t.Run("strings are unaffected", func(t *testing.T) {
		for _, body := range [][]byte{
			[]byte(`{"model":"m","messages":[{"role":"user","content":"limit 9007199254740993"}]}`),
			[]byte(`{"model":"m","messages":[{"role":"user","content":[{"type":"text","text":"9007199254740993.0"}]}]}`),
			[]byte(`{"model":"m","messages":[{"role":"assistant","content":[{"type":"tool_use","id":"t1","name":"lookup","input":{"limit":"9007199254740993"}}]}]}`),
		} {
			requireEvidence(t, "string digits", replayEvidence(claude, nil, body, 0))
		}
	})
	t.Run("changed large number", func(t *testing.T) {
		saved := replayEvidence(claude, nil, toolUse(`{"limit":9007199254740992}`), 0)
		requireEvidence(t, "previous", saved)
		next := replayEvidence(claude, nil, toolUse(`{"limit":9007199254740993}`), saved.count)
		if next.safe && next.full == saved.full {
			t.Fatal("a changed large number matched the saved evidence")
		}
	})
}

func TestReplayDigestsTellsHistoryPresenceFromAnEmptyOne(t *testing.T) {
	present := `{"model":"m","input":[{"type":"message","role":"user","content":"one"}]}`
	absorbed := map[string]witness{
		"present": replayEvidence(responses, nil, []byte(present), 0),
		"empty":   replayEvidence(responses, nil, []byte(`{"model":"m","input":[]}`), 0),
		"null":    replayEvidence(responses, nil, []byte(`{"model":"m","input":null}`), 0),
		"absent":  replayEvidence(responses, nil, []byte(`{"model":"m"}`), 0),
		"scalar":  replayEvidence(responses, nil, []byte(`{"model":"m","input":"one"}`), 0),
	}
	requireEvidence(t, "present", absorbed["present"])
	if absorbed["present"].count != 1 {
		t.Fatalf("count = %d, want 1", absorbed["present"].count)
	}
	// A history with nothing to replay carries no boundary to reuse, so every
	// shape other than a real history stays unsigned.
	for _, shape := range []string{"empty", "null", "absent"} {
		if absorbed[shape].safe {
			t.Fatalf("%s: signed a request with no history", shape)
		}
	}
	// A Responses string history is one item, and it must not collide with the
	// array form that carries the same text.
	requireEvidence(t, "scalar", absorbed["scalar"])
	if absorbed["scalar"].count != 1 {
		t.Fatalf("scalar count = %d, want 1", absorbed["scalar"].count)
	}
	if absorbed["scalar"].full == absorbed["present"].full {
		t.Fatal("a scalar history and an array history must not share a full digest")
	}
}

func TestReplayDigestsRefusesAmbiguousJSON(t *testing.T) {
	for _, tc := range []struct {
		name   string
		format protocol
		body   string
	}{
		{"duplicate history member", chat, `{"model":"m","messages":[{"role":"user","content":"a"}],"messages":[{"role":"user","content":"b"}]}`},
		{"duplicate nested member", chat, `{"model":"m","messages":[{"role":"user","content":"a","meta":{"x":1,"x":2}}]}`},
		{"duplicate inside tool input", claude, `{"model":"m","messages":[{"role":"assistant","content":[{"type":"tool_use","id":"t1","name":"lookup","input":{"q":"a","q":"b"}}]}]}`},
		{"truncated body", chat, `{"model":"m","messages":[{"role":"user","content":"a"}`},
		{"trailing data", chat, `{"model":"m","messages":[{"role":"user","content":"a"}]} {"model":"m"}`},
		{"array root", chat, `[{"role":"user","content":"a"}]`},
		{"empty body", chat, ``},
		{"history object", responses, `{"model":"m","input":{"role":"user","content":"a"}}`},
		{"truncated string", chat, `{"model":"m","messages":[{"role":"user","content":"a}`},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if got := replayEvidence(tc.format, nil, []byte(tc.body), 0); got.safe {
				t.Fatalf("signed an ambiguous body: %+v", got)
			}
		})
	}
}

func TestReplayDigestsBoundsDepthAndSize(t *testing.T) {
	deep := strings.Repeat("[", 5000) + strings.Repeat("]", 5000)
	body := []byte(`{"model":"m","messages":[{"role":"user","content":` + deep + `}]}`)
	if got := replayEvidence(claude, nil, body, 0); got.safe {
		t.Fatal("signed a body nested far past any real request")
	}
	moderate := strings.Repeat("[", 16) + strings.Repeat("]", 16)
	if got := replayEvidence(claude, nil, []byte(`{"model":"m","messages":[{"role":"user","content":`+moderate+`}]}`), 0); !got.safe {
		t.Fatal("refused a shape a real request can carry")
	}
	var history strings.Builder
	history.WriteString(`[{"role":"user","content":"one"}`)
	for i := 0; i < 200; i++ {
		history.WriteString(`,{"role":"assistant","content":"turn"}`)
	}
	history.WriteString(`]`)
	grown := replayEvidence(chat, nil, []byte(`{"model":"m","messages":`+history.String()+`}`), 0)
	requireEvidence(t, "long history", grown)
	if grown.count != 201 {
		t.Fatalf("count = %d, want 201", grown.count)
	}
}

// The router's original and the execution body are two views of one
// conversation. They may differ only in how CPA serialized or transported the
// request; anything else must stop reuse instead of guessing which view won.
func TestReplayDigestsBindsBothViews(t *testing.T) {
	history := `[{"role":"user","content":"one"},{"role":"assistant","content":"two"}]`
	actual := []byte(`{"model":"m","stream":false,"temperature":0.2,"messages":` + history + `}`)
	plain := replayEvidence(chat, nil, actual, 2)
	requireEvidence(t, "actual only", plain)

	identical := replayEvidence(chat, actual, actual, 2)
	requireEvidence(t, "identical views", identical)
	if identical.full != plain.full || identical.prefix != plain.prefix {
		t.Fatal("an identical original must not change the evidence")
	}

	reserialized := []byte(`{"temperature":0.2,"messages":` + history + `,"stream":false,"model":"m"}`)
	reordered := replayEvidence(chat, reserialized, actual, 2)
	requireEvidence(t, "reserialized original", reordered)
	if reordered.full != plain.full {
		t.Fatal("CPA reserializing the router's body must not refuse reuse")
	}

	streamed := []byte(`{"model":"m","stream":true,"temperature":0.2,"messages":` + history + `}`)
	if got := replayEvidence(chat, streamed, actual, 2); !got.safe || got.full != plain.full {
		t.Fatal("the stream flag is already validated separately and carries no replay meaning")
	}

	for _, tc := range []struct {
		name     string
		original string
	}{
		{"changed system prompt", `{"model":"m","system":"other","stream":false,"temperature":0.2,"messages":` + history + `}`},
		{"changed tool definitions", `{"model":"m","stream":false,"temperature":0.2,"messages":` + history + `,"tools":[{"type":"function","function":{"name":"lookup"}}]}`},
		{"changed history", `{"model":"m","stream":false,"temperature":0.2,"messages":[{"role":"user","content":"different"}]}`},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if got := replayEvidence(chat, []byte(tc.original), actual, 2); got.safe {
				t.Fatalf("signed a pair where the views disagree: %+v", got)
			}
		})
	}
}

func TestReplayDigestsRespectsThePreviousBoundary(t *testing.T) {
	body := []byte(`{"model":"m","messages":[{"role":"user","content":"one"},{"role":"assistant","content":"two"}]}`)
	zero := replayEvidence(chat, nil, body, 0)
	requireEvidence(t, "zero boundary", zero)
	if zero.count != 2 || zero.prefix == zero.full {
		t.Fatalf("count = %d, prefix = %s, full = %s", zero.count, zero.prefix, zero.full)
	}
	whole := replayEvidence(chat, nil, body, 2)
	requireEvidence(t, "whole boundary", whole)
	if whole.prefix != whole.full {
		t.Fatal("a prefix covering the whole history must equal the full digest")
	}
	if replayEvidence(chat, nil, body, 3).safe {
		t.Fatal("a boundary beyond the current history must be refused")
	}
	if replayEvidence(chat, nil, body, -1).safe {
		t.Fatal("a negative boundary must be refused")
	}
	if replayEvidence(chat, nil, nil, 0).safe {
		t.Fatal("an absent body must be refused")
	}
}
