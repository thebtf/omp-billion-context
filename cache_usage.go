package main

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"slices"
	"strconv"
	"sync"
)

// maxCacheToken is the largest integer JavaScript keeps exactly. A bigger count
// would be rounded in the dashboard, so it is reported as unknown instead.
const maxCacheToken int64 = 1<<53 - 1

type providerCacheUsage struct {
	Read  *int64 `json:"readTokens,omitempty"`
	Write *int64 `json:"writeTokens,omitempty"`
	Input *int64 `json:"inputTokens,omitempty"`
	// Miss is set only when the record proves both halves of the same input:
	// the provider's own hit/miss counters, or a positive cached count next to
	// the total it belongs to. An absent Miss means "not measured", never zero.
	Miss *int64 `json:"missTokens,omitempty"`
}

// maxFoldReceiptCalls bounds one operation's receipt. A batch of at most eight
// segments with one JSON attempt and one stream retry each fits inside it.
const maxFoldReceiptCalls = 16

// foldReceiptCall is what one auxiliary call reported about itself. A field the
// provider left out stays absent: silence is not a measured zero.
type foldReceiptCall struct {
	InputTokens     *int64 `json:"inputTokens,omitempty"`
	OutputTokens    *int64 `json:"outputTokens,omitempty"`
	InputLowerBound *int64 `json:"inputLowerBound,omitempty"`
}

// foldReceipt names one bili summary operation and the calls it actually sent.
// The id is local to the operation: a child model call carries no CPA or tracer
// request id that could be tied back to the caller's own request.
type foldReceipt struct {
	ID    string            `json:"id"`
	Calls []foldReceiptCall `json:"calls"`
}

// foldOperation collects the receipts of one summary operation. A slot is
// reserved before its call is sent, so the order follows the sends even when two
// callbacks finish in the other order.
type foldOperation struct {
	id     string
	mu     sync.Mutex
	calls  []foldReceiptCall
	broken bool
}

func newFoldOperation() *foldOperation {
	var id [16]byte
	if _, err := rand.Read(id[:]); err != nil {
		return nil
	}
	return &foldOperation{id: hex.EncodeToString(id[:])}
}

func (o *foldOperation) reserve() int {
	if o == nil {
		return -1
	}
	o.mu.Lock()
	defer o.mu.Unlock()
	if len(o.calls) >= maxFoldReceiptCalls {
		// A truncated list would claim the operation sent fewer calls than it did.
		o.broken = true
		return -1
	}
	o.calls = append(o.calls, foldReceiptCall{})
	return len(o.calls) - 1
}

func (o *foldOperation) set(index int, call foldReceiptCall) {
	if o == nil || index < 0 {
		return
	}
	o.mu.Lock()
	defer o.mu.Unlock()
	if index < len(o.calls) {
		o.calls[index] = call
	}
}

// receipt reports the operation only after it sent at least one call.
func (o *foldOperation) receipt() *foldReceipt {
	if o == nil {
		return nil
	}
	o.mu.Lock()
	defer o.mu.Unlock()
	if o.broken || len(o.calls) == 0 {
		return nil
	}
	return &foldReceipt{ID: o.id, Calls: slices.Clone(o.calls)}
}

// usageCount keeps the difference between a field the provider left out and one
// it sent as a value this program cannot read. A field that arrived with the
// wrong type, a fraction, a negative number or a count beyond JavaScript's exact
// range contradicts the record it sits in; it is not the same as silence.
type usageCount struct {
	value int64
	seen  bool
	ok    bool
}

func (c usageCount) known() *int64 {
	if !c.seen || !c.ok {
		return nil
	}
	value := c.value
	return &value
}

// broken reports a value that was sent but cannot be believed.
func (c usageCount) broken() bool { return c.seen && !c.ok }

// combine resolves two spellings of the same count: one wins over silence, an
// equal pair is one value, and two different numbers contradict each other.
func combine(first, second usageCount) usageCount {
	switch {
	case !first.seen:
		return second
	case !second.seen:
		return first
	case !first.ok || !second.ok:
		return usageCount{seen: true}
	case first.value != second.value:
		return usageCount{seen: true}
	}
	return first
}

// jsonScan follows the bracket depth of a body that arrives in pieces, so the
// completed document is checked once instead of on every append.
type jsonScan struct {
	depth int
	inStr bool
	esc   bool
	open  bool
}

// feed advances the scan and reports whether the document now looks complete.
// The answer is a cheap gate: the caller still validates the finished bytes.
func (s *jsonScan) feed(b []byte) bool {
	for _, c := range b {
		if s.inStr {
			switch {
			case s.esc:
				s.esc = false
			case c == '\\':
				s.esc = true
			case c == '"':
				s.inStr = false
			}
			continue
		}
		switch c {
		case '"':
			s.inStr = true
		case '{', '[':
			s.depth, s.open = s.depth+1, true
		case '}', ']':
			if s.depth > 0 {
				s.depth--
			}
		case ' ', '\t', '\r', '\n':
		default:
			s.open = true
		}
	}
	return s.open && s.depth == 0 && !s.inStr && !s.esc
}

type wireUsage struct {
	fold                                bool
	chatReceipt, responseReceipt        providerCacheUsage
	input, read, write, output          usageCount
	frame                               sseFrame
	pending, body                       []byte
	bodyScan                            jsonScan
	discardBody, discardFrame, longLine bool
}

// cacheCount reads one token count from the raw JSON of a field.
func cacheCount(raw json.RawMessage) usageCount {
	if len(bytes.TrimSpace(raw)) == 0 {
		return usageCount{}
	}
	trimmed := bytes.TrimSpace(raw)
	count := usageCount{seen: true}
	if trimmed[0] < '0' || trimmed[0] > '9' {
		return count
	}
	value, err := strconv.ParseInt(string(trimmed), 10, 64)
	if err != nil || value > maxCacheToken {
		return count
	}
	count.value, count.ok = value, true
	return count
}

// Decode only the provider fields we use. Unrelated metadata has no effect on their spelling or uniqueness.
func receiptObject(raw []byte, keys ...string) (map[string]json.RawMessage, bool) {
	d := json.NewDecoder(bytes.NewReader(raw))
	t, err := d.Token()
	if err != nil || t != json.Delim('{') {
		return nil, false
	}
	fields := make(map[string]json.RawMessage, len(keys))
	for d.More() {
		t, err := d.Token()
		key, ok := t.(string)
		if err != nil || !ok {
			return nil, false
		}
		var value json.RawMessage
		if d.Decode(&value) != nil {
			return nil, false
		}
		if !slices.Contains(keys, key) {
			continue
		}
		if fields[key] != nil {
			return nil, false
		}
		fields[key] = value
	}
	_, err = d.Token()
	return fields, err == nil
}

func mightContainUsage(raw []byte) bool {
	return bytes.Contains(raw, []byte(`"usage"`)) || bytes.Contains(raw, []byte(`\u`))
}

func detailCounts(raw json.RawMessage) (usageCount, usageCount) {
	if raw == nil {
		return usageCount{}, usageCount{}
	}
	fields, ok := receiptObject(raw, "cached_tokens", "cache_write_tokens", "cached_creation_tokens", "cache_creation_tokens")
	if !ok {
		return usageCount{seen: true}, usageCount{seen: true}
	}
	write := combine(cacheCount(fields["cached_creation_tokens"]), cacheCount(fields["cache_creation_tokens"]))
	return cacheCount(fields["cached_tokens"]), combine(write, cacheCount(fields["cache_write_tokens"]))
}

func (u *wireUsage) clearReceipt() {
	u.chatReceipt, u.responseReceipt = providerCacheUsage{}, providerCacheUsage{}
	u.input, u.read, u.write, u.output = usageCount{}, usageCount{}, usageCount{}, usageCount{}
}

func (u *wireUsage) packet(data []byte) {
	if len(data) > maxSSEFrameBytes {
		u.clearReceipt()
		return
	}
	if !mightContainUsage(data) {
		return
	}
	if !json.Valid(data) {
		return
	}
	root, ok := receiptObject(data, "type", "usage", "response", "message")
	if !ok {
		u.clearReceipt()
		return
	}
	raw := root["usage"]
	for _, key := range []string{"response", "message"} {
		if nested := root[key]; nested != nil {
			if fields, ok := receiptObject(nested, "usage"); ok && fields["usage"] != nil {
				if raw != nil {
					u.clearReceipt()
					return
				}
				raw = fields["usage"]
			} else if !ok && mightContainUsage(nested) {
				u.clearReceipt()
				return
			}
		}
	}
	if raw == nil || bytes.Equal(raw, []byte("null")) {
		return
	}
	fields, ok := receiptObject(raw, "input_tokens", "prompt_tokens", "cache_read_input_tokens", "cache_creation_input_tokens", "cache_write_tokens", "prompt_cache_hit_tokens", "prompt_cache_miss_tokens", "prompt_tokens_details", "input_tokens_details")
	if !ok {
		u.clearReceipt()
		return
	}
	input := cacheCount(fields["input_tokens"])
	var output usageCount
	if u.fold {
		counts, unique := receiptObject(raw, "output_tokens", "completion_tokens")
		if unique {
			output = combine(cacheCount(counts["output_tokens"]), cacheCount(counts["completion_tokens"]))
		} else {
			output = usageCount{seen: true}
		}
	}
	read := cacheCount(fields["cache_read_input_tokens"])
	write := combine(cacheCount(fields["cache_creation_input_tokens"]), cacheCount(fields["cache_write_tokens"]))
	hit, miss := cacheCount(fields["prompt_cache_hit_tokens"]), cacheCount(fields["prompt_cache_miss_tokens"])
	cached, written := detailCounts(fields["prompt_tokens_details"])
	u.chatReceipt = openaiSample(cacheCount(fields["prompt_tokens"]), cached, combine(write, written), hit, miss)
	cached, written = detailCounts(fields["input_tokens_details"])
	u.responseReceipt = openaiSample(input, cached, combine(write, written), usageCount{}, usageCount{})
	// Messages deltas update a subset of the start event. Chat and Responses usage objects are snapshots instead.
	if !bytes.Equal(root["type"], []byte(`"message_delta"`)) {
		u.input, u.read, u.write = input, read, write
		u.output = output
		if bytes.Equal(root["type"], []byte(`"message_start"`)) {
			u.output = usageCount{}
		}
		return
	}
	if input.seen {
		u.input = input
	}
	if read.seen {
		u.read = read
	}
	if write.seen {
		u.write = write
	}
	if output.seen {
		u.output = output
	}
}

func (u *wireUsage) sample(format protocol) providerCacheUsage {
	switch format {
	case chat:
		return u.chatReceipt
	case responses:
		return u.responseReceipt
	case claude:
		return anthropicSample(u.input, u.read, u.write)
	}
	return providerCacheUsage{}
}

// receiptCall reports what one sent call measured. A part the record left out
// stays absent. Claude's input_tokens counts only the uncached input, so on its
// own it proves a lower bound of the input and never a total.
//
// A zero is dropped from every field. Upstream translators synthesize
// input_tokens: 0 and output_tokens: 0 when the provider reported no usage, so a
// zero here cannot be told apart from that placeholder; a lower bound of zero
// carries no information either. Dropping it leaves the count unknown instead of
// asserting a measurement nobody made.
func (u *wireUsage) receiptCall(format protocol) foldReceiptCall {
	positive := func(value *int64) *int64 {
		if value == nil || *value <= 0 {
			return nil
		}
		return value
	}
	call := foldReceiptCall{InputTokens: positive(u.sample(format).Input), OutputTokens: positive(u.output.known())}
	if format == claude && call.InputTokens == nil && !u.input.broken() && !u.read.broken() && !u.write.broken() {
		var bound int64
		for _, part := range []usageCount{u.input, u.read, u.write} {
			if n := part.known(); n != nil {
				if *n > maxCacheToken-bound {
					return call
				}
				bound += *n
			}
		}
		call.InputLowerBound = positive(&bound)
	}
	return call
}

// openaiSample reports an OpenAI-shaped record. The total is kept whenever the
// provider sent one, even with the cache halves unproven: the dashboard shows
// those tokens as unclassified instead of guessing hits or misses.
func openaiSample(total, cached, write, hit, miss usageCount) providerCacheUsage {
	if write.broken() {
		return providerCacheUsage{Input: total.known()}
	}
	read, misses := openaiCachePair(total, cached, hit, miss)
	s := providerCacheUsage{Input: total.known(), Read: read, Miss: misses}
	if s.Read != nil && s.Miss != nil {
		full := *s.Read + *s.Miss
		s.Input = &full
	}
	if written := write.known(); written != nil {
		// Cache writes are part of the uncached input. A write larger than the
		// whole uncached side contradicts the record, so neither it nor the
		// exact pair is reported.
		limit := s.Input
		if s.Miss != nil {
			limit = s.Miss
		}
		if limit == nil || *written <= *limit {
			s.Write = written
		} else {
			s.Read, s.Miss, s.Input = nil, nil, total.known()
		}
	}
	return s
}

// openaiCachePair resolves the cached and uncached halves of one input, or the
// cached part alone when the record cannot prove the other half. The native
// DeepSeek counters are the provider's own wording and become exact at zero; a
// cached_tokens count is believed only when it is positive and its total is
// known, because translators write cached_tokens: 0 into records that never
// carried cache information.
func openaiCachePair(total, cached, hit, miss usageCount) (*int64, *int64) {
	if total.broken() || combine(cached, hit).broken() || miss.broken() {
		return nil, nil
	}
	if hits, misses := hit.known(), miss.known(); hits != nil && misses != nil {
		if *misses > maxCacheToken-*hits {
			return nil, nil
		}
		sum := *hits + *misses
		if t := total.known(); t != nil && *t != sum {
			return nil, nil
		}
		if c := cached.known(); c != nil && *c != *hits {
			return nil, nil
		}
		return hits, misses
	}
	if t := total.known(); t != nil {
		if hits := hit.known(); hits != nil {
			if *hits > *t {
				return nil, nil
			}
			if c := cached.known(); c != nil && *c != *hits {
				return nil, nil
			}
			read, misses := *hits, *t-*hits
			return &read, &misses
		}
		if misses := miss.known(); misses != nil {
			if *misses > *t {
				return nil, nil
			}
			read, miss := *t-*misses, *misses
			if c := cached.known(); c != nil && *c != read {
				return nil, nil
			}
			return &read, &miss
		}
		if c := cached.known(); c != nil && *c > 0 && *c <= *t {
			read, misses := *c, *t-*c
			return &read, &misses
		}
	}
	// Without both halves the read alone is still a fact worth keeping; it just
	// does not become a measured call.
	switch {
	case cached.known() != nil && hit.known() == nil:
		if t := total.known(); t == nil || *cached.known() <= *t {
			return cached.known(), nil
		}
	case hit.known() != nil && miss.known() == nil:
		if t := total.known(); t == nil || *hit.known() <= *t {
			return hit.known(), nil
		}
	}
	return nil, nil
}

// anthropicSample uses the three raw parts of an Anthropic record. Its
// input_tokens counts only the uncached input, so the full input and the missed
// part both need all three: a partial denominator is worse than none.
func anthropicSample(input, read, write usageCount) providerCacheUsage {
	missed, readTokens, written := input.known(), read.known(), write.known()
	s := providerCacheUsage{Read: readTokens, Write: written}
	if missed == nil || readTokens == nil || written == nil {
		return s
	}
	if *written > maxCacheToken-*missed {
		return s
	}
	miss := *missed + *written
	if *readTokens > maxCacheToken-miss {
		return s
	}
	total := miss + *readTokens
	s.Input, s.Miss = &total, &miss
	return s
}

// CPA supplies complete JSON events or arbitrarily fragmented SSE. Retain at most one bounded frame.
func (u *wireUsage) record(data []byte) {
	if len(data) == 0 {
		return
	}
	trim := bytes.TrimSpace(data)
	bare := len(trim) > 0 && trim[0] == '{' && len(u.pending) == 0 && len(u.frame.data) == 0 && !u.discardFrame
	if len(u.body) > 0 || u.discardBody || bare {
		complete := u.bodyScan.feed(data)
		if !u.discardBody && len(u.body) == 0 && complete {
			u.packet(data)
			u.bodyScan = jsonScan{}
			return
		}
		if len(data) > maxSSEFrameBytes-len(u.body) {
			u.discardBody = true
			u.body = nil
		}
		if !u.discardBody {
			u.body = append(u.body, data...)
		}
		if complete {
			if !u.discardBody {
				u.packet(u.body)
			} else {
				u.clearReceipt()
			}
			u.body = nil
			u.discardBody = false
			u.bodyScan = jsonScan{}
		}
		return
	}
	for len(data) > 0 {
		line, tail, nl := bytes.Cut(data, []byte{'\n'})
		if len(line) > maxSSEFrameBytes-len(u.pending)-len(u.frame.data) {
			u.discardFrame = true
			u.longLine = true
			u.pending = nil
		}
		if !nl {
			if !u.discardFrame {
				u.pending = append(u.pending, line...)
			} else if !u.longLine && len(u.pending) == 0 && bytes.Equal(line, []byte{'\r'}) {
				u.pending = append(u.pending, '\r')
			} else if len(line) > 0 {
				u.longLine = true
			}
			return
		}
		if len(u.pending) > 0 {
			line = append(u.pending, line...)
			u.pending = nil
		}
		line = bytes.TrimSuffix(line, []byte{'\r'})
		if len(line) == 0 && !u.longLine {
			u.flush()
		} else if !u.discardFrame {
			u.frame.add(line)
		}
		u.longLine = false
		data = tail
	}
}

func (u *wireUsage) flush() {
	if !u.discardFrame {
		u.packet(u.frame.data)
	} else {
		u.clearReceipt()
	}
	u.frame.reset()
	u.discardFrame = false
}

func (u *wireUsage) finish() {
	if u.discardBody {
		u.clearReceipt()
	}
	if len(u.pending) > 0 && !u.discardFrame {
		u.frame.add(bytes.TrimSuffix(u.pending, []byte{'\r'}))
	}
	u.flush()
	u.pending = nil
	u.body = nil
}

type firstReplayReceipt struct {
	Ticket   string          `json:"ticket"`
	Boundary *replayBoundary `json:"boundary"`
}

func (p *plugin) cacheObserved(ctx context.Context, session string, format protocol, phase, projection string, receipt *firstReplayReceipt, op *foldOperation, base hostCall) (hostCall, func(bool)) {
	trace := traceFrom(ctx)
	aux := phase == "auxiliary"
	base = trace.timedHost(aux, base)
	// A relay with no accounting target has nothing to report: without a session
	// there is no engine to start, and starting one would fail every call.
	if session == "" {
		return base, func(bool) {}
	}
	var mu sync.Mutex
	usage := wireUsage{fold: op != nil}
	slot := -1
	var terminalReceipt bool
	var once sync.Once
	commit := func(completed bool) {
		once.Do(func() {
			mu.Lock()
			usage.finish()
			sample := usage.sample(format)
			if completed || terminalReceipt {
				trace.usage(sample, aux)
			}
			if slot >= 0 && (completed || terminalReceipt) {
				op.set(slot, usage.receiptCall(format))
			}
			mu.Unlock()
			// A first-replay report may outlive the request that produced it, so
			// it keeps the plugin's lifetime instead of the caller's cancellation.
			// The interval it spends in the worker is still this turn's work: the
			// detached parent carries the trace so the call is timed and staged.
			reportParent := ctx
			if receipt != nil {
				reportParent = p.ctx
				if trace != nil {
					reportParent = context.WithValue(reportParent, traceContextKey{}, trace)
				}
			}
			reportCtx, cancel := context.WithTimeout(reportParent, handoffReportTimeout)
			defer cancel()
			_ = p.kernelCall(reportCtx, "cache", map[string]any{"session": session, "phase": phase, "usage": sample, "projection": projection, "completed": completed, "firstReplay": receipt}, nil)
		})
	}
	return func(method string, payload, into any) *rpcError {
		if op != nil && (method == hostModelExecute || method == hostModelExecuteStream) {
			slot = op.reserve()
		}
		failure := base(method, payload, into)
		switch method {
		case hostModelExecute:
			if response, ok := into.(*hostModelResponse); ok && response != nil && failure == nil {
				mu.Lock()
				usage.packet(response.Body)
				terminalReceipt = response.StatusCode != 0
				mu.Unlock()
			}
		case hostModelExecuteStream:
			response, ok := into.(*hostModelResponse)
			if failure != nil || !ok || response == nil || response.StreamID == "" || response.StatusCode < 200 || response.StatusCode >= 300 {
				if ok && response != nil {
					mu.Lock()
					usage.packet(response.Body)
					terminalReceipt = failure == nil && response.StatusCode != 0
					mu.Unlock()
				}
				commit(false)
			}
		case hostModelStreamRead:
			if chunk, ok := into.(*hostModelStreamChunk); ok && chunk != nil {
				mu.Lock()
				usage.record(chunk.Payload)
				mu.Unlock()
			}
		}
		return failure
	}, commit
}
