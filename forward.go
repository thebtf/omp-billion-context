package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"net"
	"net/http"
	"time"
)

const (
	nonStreamTimeout = 2 * time.Minute
	streamTimeout    = 15 * time.Minute
	maxResponseBytes = 64 << 20
)

func (p *plugin) execute(req executorRequest) (any, *rpcError) {
	timeout := nonStreamTimeout
	if req.Stream {
		timeout = streamTimeout
	}
	return p.executeWithTimeout(req, timeout)
}

func (p *plugin) executeWithTimeout(req executorRequest, timeout time.Duration) (result any, failure *rpcError) {
	tr := p.telemetry.begin(&req)
	delegated := false
	defer func() {
		if !delegated {
			p.telemetry.finish(tr, failure)
		}
	}()
	original := req.OriginalRequest
	if len(original) == 0 {
		original = req.Payload
	}
	session, groups := requestSession(req.Model, req.SourceFormat, req.Headers, req.Metadata, original)
	if session == "" || paths[req.SourceFormat] == "" || req.SourceFormat != req.Format || req.Alt != "" || !json.Valid(req.Payload) {
		return nil, kernelError("unsupported_request", "Request cannot be compressed safely", 400)
	}
	// The router sees the original; the executor must also admit the actual
	// payload. Once claimed there is no CPA redispatch API for an incompatible pair.
	if !bytes.Equal(original, req.Payload) {
		reason, _, actual := classify(req.Model, req.Format, req.Headers, req.Metadata, req.Payload)
		if reason != compressible || len(actual) != len(groups) || (len(groups) > 0 && !groups.intact(req.Payload)) {
			return nil, kernelError("unsupported_request", "Incompatible execution payload", 400)
		}
	}
	ctx, cancel := context.WithTimeout(context.WithValue(p.ctx, traceContextKey{}, tr), timeout)
	unlock, err := p.turns.lock(ctx, session)
	if err != nil {
		cancel()
		if errors.Is(err, errPreviousTurnPending) {
			return nil, kernelError("session_busy", "Previous CPA model call has not returned; its outcome is unknown. No new request was sent.", http.StatusConflict)
		}
		return nil, sidecarFailure(err)
	}
	finish := func() { unlock(); cancel() }
	turn := kernelTurn{p: p, req: req, session: session, groups: groups, client: toolNames(req.Payload), original: req.Payload}
	p.streamMu.Lock()
	if p.ctx.Err() != nil {
		p.streamMu.Unlock()
		finish()
		return nil, sidecarFailure(context.Canceled)
	}
	p.streams.Add(1)
	if p.streamCount == 0 {
		p.streamIdle = make(chan struct{})
	}
	p.streamCount++
	p.streamMu.Unlock()
	// A native host callback cannot be preempted. Its owner keeps the slot and the generation alive even if its client deadline expires.
	complete := func() {
		finish()
		p.streamMu.Lock()
		p.streamCount--
		if p.streamCount == 0 {
			close(p.streamIdle)
		}
		p.streamMu.Unlock()
		p.streams.Done()
	}
	delegated = true
	tr.setStage("working")
	if !req.Stream {
		type outcome struct {
			payload []byte
			failure *rpcError
		}
		result := make(chan outcome, 1)
		go func() {
			defer complete()
			body, f := turn.run(ctx, nil)
			p.telemetry.finish(tr, f)
			result <- outcome{body, f}
		}()
		var got outcome
		select {
		case got = <-result:
		case <-ctx.Done():
			select {
			case got = <-result:
			default:
				return nil, sidecarFailure(ctx.Err())
			}
		}
		if got.failure != nil {
			return nil, got.failure
		}
		return executorResponse{Payload: got.payload, Headers: http.Header{"Content-Type": {"application/json"}}}, nil
	}
	ready := make(chan *rpcError, 1)
	go func() {
		defer complete()
		started := false
		_, f := turn.run(ctx, func(chunk []byte) error {
			if !started {
				started = true
				ready <- nil
			}
			if fail := p.call("host.stream.emit", streamEmit{StreamID: req.StreamID, Payload: chunk}, nil); fail != nil {
				return errors.New("CPA could not deliver stream event")
			}
			return nil
		})
		if !started && f != nil {
			p.telemetry.finish(tr, f)
			ready <- f
			return
		}
		if !started {
			ready <- nil
		}
		closeMsg := streamClose{StreamID: req.StreamID}
		if f != nil {
			closeMsg.Error = f.Message
		}
		closeFailure := p.call("host.stream.close", closeMsg, nil)
		if f == nil {
			f = closeFailure
		}
		p.telemetry.finish(tr, f)
	}()
	select {
	case f := <-ready:
		if f != nil {
			return nil, f
		}
		return streamResponse{Headers: http.Header{"Content-Type": {"text/event-stream"}}}, nil
	case <-ctx.Done():
		select {
		case f := <-ready:
			if f != nil {
				return nil, f
			}
			return streamResponse{Headers: http.Header{"Content-Type": {"text/event-stream"}}}, nil
		default:
			return nil, sidecarFailure(ctx.Err())
		}
	}
}

func engineFailure(err error) *rpcError {
	failure := &rpcError{Code: "engine_unavailable", Message: "bundled billion-context is unavailable", HTTPStatus: http.StatusServiceUnavailable}
	var startup *engineStartupError
	if errors.As(err, &startup) {
		failure.Message = startup.Error()
	} else if errors.Is(err, errEngineExited) {
		failure.Message = errEngineExited.Error()
	}
	if errors.Is(err, context.DeadlineExceeded) {
		failure.Code = "engine_timeout"
		failure.HTTPStatus = http.StatusGatewayTimeout
		if startup == nil {
			failure.Message = "bundled billion-context startup timed out"
		}
	}
	return failure
}

func sidecarFailure(err error) *rpcError {
	var timeout net.Error
	if errors.Is(err, context.DeadlineExceeded) || (errors.As(err, &timeout) && timeout.Timeout()) {
		return &rpcError{Code: "sidecar_timeout", Message: "billion-context request timed out", HTTPStatus: http.StatusGatewayTimeout}
	}
	if errors.Is(err, context.Canceled) {
		return &rpcError{Code: "turn_canceled", Message: "The local bili turn was canceled before completion was confirmed", HTTPStatus: http.StatusBadGateway}
	}
	return &rpcError{Code: "sidecar_failure", Message: "Local bili execution failed before completion was confirmed", HTTPStatus: http.StatusBadGateway}
}
