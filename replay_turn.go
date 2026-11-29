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

// This is a single host call with no projection, private-tool parser, fold retry or session writes.
func (t *kernelTurn) forwardReplay(ctx context.Context, emit func([]byte) error) ([]byte, *rpcError) {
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
	if failure := t.p.call(method, t.request(t.original, transport.Stream), &res); failure != nil {
		return nil, failure
	}
	if res.StatusCode < 200 || res.StatusCode >= 300 {
		if res.StreamID != "" {
			_ = t.p.call(hostModelStreamClose, hostModelStreamRequest{StreamID: res.StreamID}, nil)
		}
		return nil, providerFailure(res)
	}
	if !transport.Stream {
		return res.Body, nil
	}
	if res.StreamID == "" {
		return nil, kernelError("invalid_stream", "CPA returned no stream", 502)
	}
	failure := drainHostStream(ctx, t.p.call, res.StreamID, func(payload []byte) (bool, *rpcError) {
		if err := emit(payload); err != nil {
			return false, kernelError("stream_delivery", "CPA could not deliver the model stream", 502)
		}
		return false, nil
	})
	return nil, failure
}
