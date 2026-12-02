package main

import (
	"encoding/json"
	"strings"
	"testing"
	"unicode/utf8"
)

func TestExcerptPairUsesOnlyTheSelectedSource(t *testing.T) {
	sources := [2]string{strings.Repeat("A: do not deploy; ошибка.\n", 600), strings.Repeat("🧪批准", 2000)}
	p, err := newExcerptPair(sources[0], sources[1])
	if err != nil {
		t.Fatal(err)
	}
	var delivered [2][]excerptFragment
	if !strings.HasPrefix(p.prompt, excerptPromptPrefix) || json.Unmarshal([]byte(strings.TrimPrefix(p.prompt, excerptPromptPrefix)), &delivered) != nil {
		t.Fatal("bad paired wire data")
	}
	for side, parts := range delivered {
		var b strings.Builder
		for _, part := range parts {
			if !utf8.ValidString(part.Text) {
				t.Fatal("broken unicode")
			}
			b.WriteString(part.Text)
		}
		if b.String() != sources[side] {
			t.Fatalf("source %d did not reach the receiver intact", side)
		}
	}
	got, err := p.selectText(`{"keep":[["a0","a2"],["b1","b2"]]}`)
	if err != nil || got[0] != delivered[0][0].Text+"\n"+delivered[0][2].Text || got[1] != delivered[1][1].Text+delivered[1][2].Text {
		t.Fatalf("bad selections, err=%v", err)
	}
	for _, bad := range []string{`{"keep":[["b0"],["a0"]]}`, `{"keep":[["a0"],["b0","b0"]]}`, `{"keep":[["a1","a0"],["b0"]]}`, `{"keep":[["a0"],[]]}`, `{"keep":[["a00"],["b0"]]}`, `{"keep":[["a0"],["b64"]]}`, `{"keep":[["a0"]]}`, `{"keep":[],"keep":[["a0"],["b0"]]}`, `{"keep":[["a0"],["b0"]],"extra":true}`, `{"keep":[["a0"],["b0"]]} {}`, `{"keep":[["a0"],`} {
		if got, err := p.selectText(bad); err == nil || got != [2]string{} {
			t.Errorf("accepted partial or invalid selection: %q", bad)
		}
	}
}

func TestExcerptPairBoundsActualEscapedPrompt(t *testing.T) {
	a := strings.Repeat("STORED_HISTORY_3 ", 3600)
	b := strings.Repeat("STORED_HISTORY_5 ", 3600)
	p, err := newExcerptPair(a, b)
	if err != nil {
		t.Fatal(err)
	}
	wire, err := json.Marshal([2]string{excerptPairTask, p.prompt})
	if err != nil || len(wire) > 128000 {
		t.Fatal("oversized pair reached the provider")
	}
	for _, s := range []string{strings.Repeat(`"`, 61000), strings.Repeat("<", 61000), strings.Repeat("x", 124001), "too small", "\xff" + a} {
		if p, err := newExcerptPair(s, b); p != nil || err == nil {
			t.Fatalf("unsafe pair admitted; source bytes: %d", len(s))
		}
	}
}
