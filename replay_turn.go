package main

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
)

type replayProof struct {
	Version int    `json:"version"`
	Count   int    `json:"count"`
	Prefix  string `json:"prefix"`
	Full    string `json:"full"`
	Base    string `json:"base"`
	Turn    string `json:"turn"`
}

func (t *kernelTurn) replayProof(ctx context.Context) (*replayProof, error) {
	if len(t.original) >= kernelMaxFrame {
		return nil, nil
	}
	var boundary struct {
		Count    int
		Revision string
	}
	if err := t.p.kernelCall(ctx, "boundary", map[string]any{"session": t.session}, &boundary); err != nil {
		return nil, err
	}
	count, prefix, full, ok := replayDigests(t.req.Format, t.req.OriginalRequest, t.original, boundary.Count)
	if !ok {
		return nil, nil
	}
	var nonce [16]byte
	if _, err := rand.Read(nonce[:]); err != nil {
		return nil, err
	}
	t.revision = hex.EncodeToString(nonce[:])
	return &replayProof{Version: replayWitnessVersion, Count: count, Prefix: prefix, Full: full, Base: boundary.Revision, Turn: t.revision}, nil
}

// Forward once without changing the verified branch. Usage is kept outside its record.
func (t *kernelTurn) forwardReplay(ctx context.Context, emit func([]byte) error, handoffTurn string) ([]byte, *rpcError) {
	call, settle := t.p.cacheObserved(ctx, t.session, t.req.Format, "passthrough", "", nil, nil, t.p.call)
	return t.sendReplay(ctx, emit, handoffTurn, call, settle)
}

func (t *kernelTurn) sendReplay(ctx context.Context, emit func([]byte) error, handoffTurn string, call hostCall, settle func(bool)) ([]byte, *rpcError) {
	var transport struct {
		Model  string
		Stream bool
	}
	if json.Unmarshal(t.original, &transport) != nil || transport.Stream != t.req.Stream || transport.Model != t.req.Model {
		return nil, kernelError("unsupported_request", "Cannot preserve the effective model and transport on this replay", 400)
	}
	if err := ctx.Err(); err != nil {
		return nil, sidecarFailure(err)
	}
	var res hostModelResponse
	method := hostModelExecute
	if transport.Stream {
		method = hostModelExecuteStream
	}
	completed := false
	if settle != nil {
		defer func() { settle(completed) }()
	}
	if failure := call(method, t.request(t.original, transport.Stream), &res); failure != nil {
		return nil, failure
	}
	if err := ctx.Err(); err != nil {
		if res.StreamID != "" {
			_ = t.p.call(hostModelStreamClose, hostModelStreamRequest{StreamID: res.StreamID}, nil)
		}
		return nil, sidecarFailure(err)
	}
	if res.StatusCode < 200 || res.StatusCode >= 300 {
		if res.StreamID != "" {
			_ = t.p.call(hostModelStreamClose, hostModelStreamRequest{StreamID: res.StreamID}, nil)
		}
		return nil, providerFailure(res)
	}
	if !transport.Stream {
		completed = true
		if handoffTurn != "" {
			round, _, err := kernelJSON(t.req.Format, res.Body, map[string]bool{"compress": true, "acp_status": true}, "", true)
			if err == nil {
				t.reportHandoff(ctx, handoffTurn, round.Answer)
			}
		}
		return res.Body, nil
	}
	if res.StreamID == "" {
		return nil, kernelError("invalid_stream", "CPA returned no stream", 502)
	}
	end := replayStreamEnd{format: t.req.Format}
	if handoffTurn != "" {
		end.answer = &handoffAnswer{}
	}
	failure := drainHostStream(ctx, call, res.StreamID, func(payload []byte) (bool, *rpcError) {
		if !end.observe(payload) {
			return false, kernelError("invalid_stream", "Model stream frame too large", 502)
		}
		if err := emit(payload); err != nil {
			return false, kernelError("stream_delivery", "CPA could not deliver the model stream", 502)
		}
		return false, nil
	})
	if failure == nil && !end.complete() {
		failure = kernelError("incomplete_stream", "The provider stream ended before its terminal event", 502)
	}
	completed = failure == nil
	if completed {
		t.reportHandoff(ctx, handoffTurn, end.answer)
	}
	return nil, failure
}
