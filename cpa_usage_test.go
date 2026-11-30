package main

import (
	"encoding/json"
	"math"
	"testing"
	"time"
)

func TestCPAUsageInput(t *testing.T) {
	for _, tc := range []struct {
		name, provider, executor string
		detail                   cpaTokenDetail
		hit, miss                int64 // negative denotes unknown
	}{
		{"OpenAI", "openai", "", cpaTokenDetail{InputTokens: 100, CacheReadTokens: 80, CacheCreationTokens: 7}, 80, 20},
		{"unreported read", "openai", "", cpaTokenDetail{InputTokens: 100}, -1, -1},
		{"generic read", "gemini", "GeminiExecutor", cpaTokenDetail{InputTokens: 100, CachedTokens: 90}, 90, 10},
		{"unknown denominator", "codex", "", cpaTokenDetail{CachedTokens: 50}, -1, -1},
		{"unknown executor", "claude", "CustomExecutor", cpaTokenDetail{InputTokens: 100, CacheReadTokens: 50}, -1, -1},
		{"inconsistent split", "openai", "", cpaTokenDetail{InputTokens: 100, CacheReadTokens: 80, CacheCreationTokens: 30}, -1, -1},
		{"contradictory counts", "openai", "", cpaTokenDetail{InputTokens: 100, CachedTokens: 50, CacheReadTokens: 80}, -1, -1},
		{"inconsistent total", "codex", "", cpaTokenDetail{InputTokens: 100, CacheReadTokens: 80, TotalTokens: 70}, -1, -1},
		{"Claude denominator absent or explicit zero produce the same synthesized total", "claude", "ClaudeExecutor", cpaTokenDetail{CacheReadTokens: 4096, OutputTokens: 10, TotalTokens: 4106}, -1, -1},
		{"Claude writes not reads", "claude", "", cpaTokenDetail{InputTokens: 10, CachedTokens: 500, CacheCreationTokens: 500}, -1, -1},
		{"Claude independent", "claude", "ClaudeExecutor", cpaTokenDetail{InputTokens: 145, CacheReadTokens: 12288, CachedTokens: 12288, CacheCreationTokens: 1024}, 12288, 1169},
		{"compatible not native Claude", "openai-compatible-claude", "OpenAICompatExecutor", cpaTokenDetail{InputTokens: 100, CacheReadTokens: 80}, 80, 20},
		{"overflow", "anthropic", "", cpaTokenDetail{InputTokens: math.MaxInt64, CacheReadTokens: 10}, -1, -1},
	} {
		t.Run(tc.name, func(t *testing.T) {
			h, m := cpaMeasuredInput(tc.provider, tc.executor, tc.detail)
			if tc.hit < 0 {
				if h != nil || m != nil {
					t.Fatalf("unmeasured record classified as %v/%v", h, m)
				}
				return
			}
			if h == nil || m == nil || *h != tc.hit || *m != tc.miss {
				t.Fatalf("wanted %d/%d, got %v/%v", tc.hit, tc.miss, h, m)
			}
		})
	}
}

func TestCPAPassiveUsageWithoutWorker(t *testing.T) {
	p := newPlugin(nil)
	defer p.shutdown()
	p.cpaCache.dir = t.TempDir()
	at := time.Now().UTC().Add(-time.Second)
	record := map[string]any{"RequestID": "first-attempt", "TraceID": "shared-parent", "RequestedAt": at, "Provider": "installation-alias", "ExecutorType": "OpenAICompatExecutor", "Detail": map[string]any{"InputTokens": 100, "CacheReadTokens": 80}}
	deliver := func() {
		t.Helper()
		data, err := json.Marshal(record)
		if err != nil {
			t.Fatal(err)
		}
		if _, failure := p.handle("usage.handle", data); failure != nil {
			t.Fatal(failure)
		}
	}
	deliver()
	deliver()
	record["RequestID"] = "second-attempt"
	record["Failed"] = true
	deliver()
	record["RequestID"] = "third-attempt"
	record["Detail"] = map[string]any{"InputTokens": 100}
	deliver()
	record["RequestID"] = ""
	deliver()
	view, err := p.cpaCache.view(p.ctx)
	if err != nil {
		t.Fatal(err)
	}
	data, err := json.Marshal(view)
	if err != nil {
		t.Fatal(err)
	}
	var result struct {
		Windows map[string]struct {
			Observed, Measured    int
			HitTokens, MissTokens string
		}
	}
	if err = json.Unmarshal(data, &result); err != nil {
		t.Fatal(err)
	}
	w := result.Windows["6h"]
	if w.Observed != 3 || w.Measured != 2 || w.HitTokens != "160" || w.MissTokens != "40" {
		t.Fatal(string(data))
	}
	if p.attempt != nil {
		t.Fatal("usage started the compression engine")
	}
}
