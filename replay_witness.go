package main

import (
	"bytes"
	"crypto/sha256"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"hash"
	"io"
	"math/big"
	"sort"
	"strconv"
	"strings"
	"unicode/utf8"
)

const replayWitnessVersion = 1

type replayView struct {
	count        int
	prefix, full string
}

func replayDigests(format protocol, original, actual []byte, previousCount int) (int, string, string, bool) {
	v, ok := readReplayView(format, actual, previousCount)
	if !ok {
		return 0, "", "", false
	}
	if len(original) > 0 && !bytes.Equal(original, actual) {
		other, ok := readReplayView(format, original, previousCount)
		if !ok || v != other {
			return 0, "", "", false
		}
	}
	return v.count, v.prefix, v.full, true
}

func replayFrame(h hash.Hash, p []byte) {
	var size [8]byte
	binary.BigEndian.PutUint64(size[:], uint64(len(p)))
	h.Write(size[:])
	h.Write(p)
}

// Read history one item at a time. Keep only the two prefix hashes and the
// envelope members, which can occur on either side of the history in wire JSON.
func readReplayView(format protocol, body []byte, n int) (replayView, bool) {
	var v replayView
	if n < 0 || !utf8.Valid(body) {
		return v, false
	}
	field := "messages"
	switch format {
	case responses:
		field = "input"
	case chat, claude:
	default:
		return v, false
	}
	d := json.NewDecoder(bytes.NewReader(body))
	d.UseNumber()
	if t, err := d.Token(); err != nil || t != json.Delim('{') {
		return v, false
	}
	seen := map[string]bool{}
	controls := map[string][32]byte{}
	seq := sha256.New()
	prefix := seq.Sum(nil)
	shape := ""
	var compact bytes.Buffer
	var raw json.RawMessage
	canonical := func() ([]byte, bool) {
		if d.Decode(&raw) != nil {
			return nil, false
		}
		compact.Reset()
		if json.Compact(&compact, raw) != nil {
			return nil, false
		}
		return compact.Bytes(), true
	}
	for d.More() {
		t, err := d.Token()
		key, ok := t.(string)
		if err != nil || !ok || strings.ToLower(key) != key || seen[key] {
			return v, false
		}
		seen[key] = true
		if key != field {
			val, ok := canonical()
			if !ok {
				return v, false
			}
			if _, ok := replayValue(val); !ok {
				return v, false
			}
			if key != "stream" {
				controls[key] = sha256.Sum256(val)
			}
			continue
		}
		// Responses accepts either a string or an array. Decoder.InputOffset points
		// just after the member name; inspect the value shape without copying its array.
		rest := bytes.TrimLeft(body[d.InputOffset():], " \t\r\n:")
		if len(rest) == 0 {
			return v, false
		}
		if rest[0] != '[' {
			if format != responses || rest[0] != '"' {
				return v, false
			}
			val, ok := canonical()
			if !ok {
				return v, false
			}
			shape = "string"
			replayFrame(seq, val)
			v.count = 1
			if n == 1 {
				prefix = seq.Sum(nil)
			}
			continue
		}
		if t, err := d.Token(); err != nil || t != json.Delim('[') {
			return v, false
		}
		shape = "array"
		for d.More() {
			val, ok := canonical()
			if !ok {
				return v, false
			}
			item, ok := replayValue(val)
			if !ok || !trackableItem(format, item) {
				return v, false
			}
			replayFrame(seq, val)
			v.count++
			if v.count == n {
				prefix = seq.Sum(nil)
			}
		}
		if t, err := d.Token(); err != nil || t != json.Delim(']') {
			return v, false
		}
	}
	if t, err := d.Token(); err != nil || t != json.Delim('}') || shape == "" || v.count < n || v.count == 0 {
		return v, false
	}
	if _, err := d.Token(); err != io.EOF {
		return v, false
	}
	keys := make([]string, 0, len(controls))
	for k := range controls {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	envelope := sha256.New()
	for _, k := range keys {
		sum := controls[k]
		replayFrame(envelope, []byte(k))
		replayFrame(envelope, sum[:])
	}
	control := envelope.Sum(nil)
	finish := func(items []byte, count int) string {
		h := sha256.New()
		for _, part := range [][]byte{[]byte("bili:wire-prefix:v1"), []byte(format), []byte(shape), control, []byte(strconv.Itoa(count)), items} {
			replayFrame(h, part)
		}
		return hex.EncodeToString(h.Sum(nil))
	}
	v.prefix = finish(prefix, n)
	v.full = finish(seq.Sum(nil), v.count)
	return v, true
}

func replayValue(raw []byte) (any, bool) {
	d := json.NewDecoder(bytes.NewReader(raw))
	d.UseNumber()
	value, ok := readReplayValue(d)
	return value, ok && safeProjectionNumbers(value)
}

// The worker uses JavaScript numbers. Reject a value if the number it would
// send no longer represents the client's decimal, including exponent forms.
func safeProjectionNumbers(value any) bool {
	switch x := value.(type) {
	case json.Number:
		text := x.String()
		if len(text) > 128 {
			return false
		}
		f, err := x.Float64()
		if err != nil {
			return false
		}
		encoded, err := json.Marshal(f)
		if err != nil {
			return false
		}
		if f == 0 && text[0] == '-' {
			return false
		}
		if text == string(encoded) {
			return true
		}
		if i := strings.IndexAny(text, "eE"); i >= 0 {
			power, err := strconv.Atoi(text[i+1:])
			if err != nil || power < -400 || power > 400 {
				return false
			}
		}
		a, ok := new(big.Rat).SetString(text)
		if !ok {
			return false
		}
		b, ok := new(big.Rat).SetString(string(encoded))
		return ok && a.Cmp(b) == 0
	case []any:
		for _, v := range x {
			if !safeProjectionNumbers(v) {
				return false
			}
		}
	case map[string]any:
		for _, v := range x {
			if !safeProjectionNumbers(v) {
				return false
			}
		}
	}
	return true
}

func trackableItem(format protocol, value any) bool {
	m, ok := value.(map[string]any)
	if !ok {
		return false
	}
	flagOK := func(item map[string]any) bool {
		flag, exists := item["is_error"]
		if !exists {
			return true
		}
		b, ok := flag.(bool)
		return ok && !b
	}
	switch format {
	case claude:
		blocks, _ := m["content"].([]any)
		for _, v := range blocks {
			b, _ := v.(map[string]any)
			if b["type"] == "tool_result" && !flagOK(b) {
				return false
			}
		}
	case chat:
		if m["role"] == "tool" {
			return flagOK(m)
		}
	case responses:
		switch m["type"] {
		case "function_call_output", "custom_tool_call_output":
			if status, exists := m["status"]; exists && status != "completed" {
				return false
			}
			return flagOK(m)
		}
	}
	return true
}
