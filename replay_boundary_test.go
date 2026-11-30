package main

import "testing"

func TestFirstReplayBoundary(t *testing.T) {
	for _, tc := range []struct {
		name          string
		format        protocol
		before, after string
		want          replayBoundary
	}{
		{"key order and appended message", chat, `{"messages":[{"role":"user","content":"one"}],"model":"m"}`, `{"model":"m","messages":[{"content":"one","role":"user"},{"role":"assistant","content":"two"}]}`, replayBoundary{1, 1, false}},
		{"change only tools", claude, `{"tools":[],"messages":[{"role":"user","content":"one"}]}`, `{"tools":[{"name":"compress"}],"messages":[{"role":"user","content":"one"}]}`, replayBoundary{1, 1, true}},
		{"first changed item and later equal item", responses, `{"input":[{"id":"p"},{"id":"old"},{"id":"end"}]}`, `{"input":[{"id":"p"},{"id":"summary"},{"id":"end"}]}`, replayBoundary{1, 3, false}},
		{"shorter projection", chat, `{"messages":[1,2,3]}`, `{"messages":[1]}`, replayBoundary{1, 3, false}},
		{"different integer lexemes without float rounding", responses, `{"input":[9007199254740993]}`, `{"input":[9007199254740992]}`, replayBoundary{0, 1, false}},
		{"scalar", responses, `{"input":"one"}`, `{"input":"two"}`, replayBoundary{0, 1, false}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			got := firstReplayBoundary(tc.format, []byte(tc.before), []byte(tc.after))
			if got == nil || *got != tc.want {
				t.Fatalf("got %+v, want %+v", got, tc.want)
			}
		})
	}
	for _, body := range []string{`{"messages":[1],"Messages":[]}`, `{"messages":[{"role":"user","role":"assistant"}]}`, `{"messages":null}`, `{"messages":[]`, `{}`} {
		if got := firstReplayBoundary(chat, []byte(body), []byte(`{"messages":[1]}`)); got != nil {
			t.Errorf("ambiguous history accepted: %+v", got)
		}
	}
}
