package main

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"math"
	"strings"
	"time"
)

type cpaTokenDetail struct {
	InputTokens, CachedTokens, CacheReadTokens, CacheCreationTokens int64
	OutputTokens, ReasoningTokens, TotalTokens                      int64
}

// CPA 8.1.4 flattens usage to integers. In particular, a zero cache read no
// longer distinguishes an explicit full miss from a provider omitting usage.
func cpaMeasuredInput(provider, executor string, d cpaTokenDetail) (hit, miss *int64) {
	if d.InputTokens <= 0 || d.CachedTokens < 0 || d.CacheReadTokens < 0 || d.CacheCreationTokens < 0 || d.OutputTokens < 0 || d.TotalTokens < 0 || d.ReasoningTokens < 0 {
		return nil, nil
	}
	p, e := strings.ToLower(strings.TrimSpace(provider)), strings.ToLower(strings.TrimSpace(executor))
	if e == "openaicompatexecutor" || strings.HasPrefix(p, "openai-compatible-") || p == "openai-compatibility" {
		p = "openai"
	} else if e != "" {
		p = strings.TrimSuffix(e, "executor")
	}
	read, written, input := d.CacheReadTokens, d.CacheCreationTokens, d.InputTokens
	if read > 0 && d.CachedTokens > 0 && read != d.CachedTokens {
		return nil, nil
	}
	var uncached int64
	switch p {
	case "anthropic", "claude":
		// Claude's generic CachedTokens can mean writes. Only the read bucket proves reads.
		if read == 0 || written > math.MaxInt64-input || read > math.MaxInt64-(input+written) {
			return nil, nil
		}
		uncached = input + written
	case "openai", "codex", "codexwebsocket", "deepseek", "gemini", "geminicli", "antigravity", "vertex", "aistudio", "grok", "xai", "kimi", "qwen", "openrouter":
		if read == 0 && written == 0 {
			read = d.CachedTokens
		}
		if read == 0 || read > input || written > input-read {
			return nil, nil
		}
		uncached = input - read
	default:
		return nil, nil
	}
	// A provider can include other modalities or reasoning in its grand total,
	// but that total cannot be smaller than the proven input plus ordinary output.
	if d.TotalTokens > 0 && (d.OutputTokens > d.TotalTokens || read+uncached > d.TotalTokens-d.OutputTokens) {
		return nil, nil
	}
	return &read, &uncached
}

func (p *plugin) handleCPAUsage(raw []byte) (any, *rpcError) {
	var record struct {
		RequestID, Provider, ExecutorType string
		RequestedAt                       time.Time
		Detail                            json.RawMessage
	}
	if err := json.Unmarshal(raw, &record); err != nil {
		return nil, &rpcError{Code: "invalid_request", Message: "Invalid CPA usage record"}
	}
	id := strings.TrimSpace(record.RequestID)
	if id == "" || record.RequestedAt.IsZero() {
		return struct{}{}, nil
	}
	sum := sha256.Sum256([]byte(id))
	event := cpaUsageEvent{Key: hex.EncodeToString(sum[:]), At: record.RequestedAt}
	var d cpaTokenDetail
	if json.Unmarshal(record.Detail, &d) == nil {
		event.Hit, event.Miss = cpaMeasuredInput(record.Provider, record.ExecutorType, d)
	}
	ctx, cancel := context.WithTimeout(p.ctx, 2*time.Second)
	defer cancel()
	if err := p.cpaCache.record(ctx, event); err != nil && !errors.Is(err, errCPAUsageEvent) {
		return nil, &rpcError{Code: "usage_unavailable", Message: "CPA usage could not be saved"}
	}
	return struct{}{}, nil
}
