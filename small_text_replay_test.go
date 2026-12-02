package main

import (
	"bytes"
	"strings"
	"testing"
)

func TestSmallTextReplayIncludesTheWholeWireBudget(t *testing.T) {
	frame := `{"model":"m","instructions":"%s","input":"continue"}`
	empty := strings.Replace(frame, "%s", "", 1)
	atLimit := []byte(strings.Replace(frame, "%s", strings.Repeat("a", smallReplayBytes-len(empty)), 1))
	if len(atLimit) != 16*1024 || !smallTextReplay(responses, nil, atLimit) {
		t.Fatal("short complete request at the wire limit was refused")
	}
	oversize := append(bytes.Clone(atLimit), ' ')
	if smallTextReplay(responses, nil, oversize) || smallTextReplay(responses, oversize, atLimit) {
		t.Fatal("a large original or effective body escaped the ceiling")
	}
}

func TestSmallTextReplayRequiresTheSameConversation(t *testing.T) {
	input := []byte(`{"model":"m","messages":[{"role":"user","content":"first"},{"role":"assistant","content":"second"},{"role":"user","content":"third"}]}`)
	if !smallTextReplay(chat, input, append(bytes.Clone(input), '\n')) {
		t.Fatal("whitespace changed eligibility")
	}
	for _, from := range []string{`"first"`, `"second"`, `"third"`, `"m"`} {
		changed := bytes.Replace(input, []byte(from), []byte(`"other"`), 1)
		if smallTextReplay(chat, input, changed) {
			t.Fatalf("changed %q forwarded", from)
		}
	}
}

func TestSmallTextReplayRejectsUnboundedAndStatefulNeighbours(t *testing.T) {
	u := `{"role":"user","content":"u"}`
	a := `{"role":"assistant","content":"a"}`
	five := strings.Join([]string{u, a, u, a, u}, ",")
	chatWith := func(msgs string) string { return `{"model":"m","messages":[` + msgs + `]}` }
	for _, p := range []struct {
		format protocol
		body   string
	}{
		{chat, chatWith(five)},
		{claude, `{"model":"m","max_tokens":40,"system":[{"type":"text","text":"guide"}],"messages":[{"role":"user","content":[{"type":"text","text":"ok"}]}]}`},
		{responses, `{"model":"m","instructions":"guide","store":false,"input":[{"type":"message","role":"user","content":[{"type":"input_text","text":"ok"}]}]}`},
	} {
		if !smallTextReplay(p.format, nil, []byte(p.body)) {
			t.Errorf("plain %s request refused", p.format)
		}
	}
	for _, p := range []struct {
		format protocol
		body   string
	}{
		{chat, chatWith(`{"role":"system","content":"guide"},` + five)},
		{chat, chatWith(u + "," + a)},
		{chat, chatWith(a + "," + u)},
		{chat, chatWith(u + "," + u)},
		{chat, chatWith(`{"role":"user","content":"text","Content":"ambiguous"}`)},
		{chat, chatWith(`{"role":"user","content":"first","content":"second"}`)},
		{chat, chatWith(u) + `{}`},
		{chat, chatWith(`{"role":"user","content":"text","name":"another speaker"}`)},
		{chat, `{"model":"m","messages":[` + u + `],"tools":[]}`},
		{chat, `{"model":"m","messages":[` + u + `],"unknown":{"context":"elsewhere"}}`},
		{responses, `{"model":"m","input":"go","previous_response_id":"existing"}`},
		{responses, `{"model":"m","input":"go","conversation":"existing"}`},
		{responses, `{"model":"m","input":[{"type":"item_reference","id":"ref"},` + u + `]}`},
		{responses, `{"model":"m","input":[{"role":"user","content":[{"type":"input_image","image_url":"https://example.invalid/photo"}]}]}`},
		{claude, `{"model":"m","messages":[` + u + `],"system":[{"type":"text","text":"guide","cache_control":{}}]}`},
		{claude, `{"model":"m","messages":[` + u + `],"thinking":{"type":"enabled"}}`},
	} {
		if smallTextReplay(p.format, nil, []byte(p.body)) {
			t.Fatalf("opaque or unsafe request admitted: %s %s", p.format, p.body)
		}
	}
}
