package main

import (
	"encoding/json"
	"strings"
	"testing"
	"unicode/utf8"
)

func TestExcerptPairUsesOnlyTheSelectedSource(t *testing.T) {
	sources := []string{strings.Repeat("A: do not deploy; ошибка.\n", 600), strings.Repeat("🧪批准", 2000)}
	p, err := newExcerptGroup(sources)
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
		if got, err := p.selectText(bad); err == nil || got != nil {
			t.Errorf("accepted partial or invalid selection: %q", bad)
		}
	}
}

func TestExcerptGroupKeepsSixteenShortAnswersSeparate(t *testing.T) {
	sources := make([]string, 16)
	var keep [][]string
	for i := range sources {
		sources[i] = strings.Repeat("Only decision "+string(rune('A'+i))+". ", 360)
		keep = append(keep, []string{string(rune('a'+i)) + "0"})
	}
	p, err := newExcerptGroup(sources)
	if err != nil {
		t.Fatal(err)
	}
	answer, _ := json.Marshal(map[string][][]string{"keep": keep})
	texts, err := p.selectText(string(answer))
	if err != nil || len(texts) != len(sources) {
		t.Fatal("group not applied:", err)
	}
	for i, s := range texts {
		if !strings.HasPrefix(sources[i], s) || len(s) < 50 || len(s) > 800 {
			t.Fatalf("source %d not reduced independently", i)
		}
	}
	keep[0][0] = "p0"
	answer, _ = json.Marshal(map[string][][]string{"keep": keep})
	if texts, err = p.selectText(string(answer)); err == nil || texts != nil {
		t.Fatal("accepted cross-range substitution")
	}
	if _, err = newExcerptGroup(append(sources, sources[0])); err == nil {
		t.Fatal("accepted an oversized group")
	}
}

func TestExcerptPairBoundsActualEscapedPrompt(t *testing.T) {
	a := strings.Repeat("STORED_HISTORY_3 ", 3600)
	b := strings.Repeat("STORED_HISTORY_5 ", 3600)
	p, err := newExcerptGroup([]string{a, b})
	if err != nil {
		t.Fatal(err)
	}
	wire, err := json.Marshal([2]string{excerptGroupTask, p.prompt})
	if err != nil || len(wire) > 128000 {
		t.Fatal("oversized pair reached the provider")
	}
	for _, s := range []string{strings.Repeat(`"`, 61000), strings.Repeat("<", 61000), strings.Repeat("x", 124001), "too small", "\xff" + a} {
		if p, err := newExcerptGroup([]string{s, b}); p != nil || err == nil {
			t.Fatalf("unsafe pair admitted; source bytes: %d", len(s))
		}
	}
}
