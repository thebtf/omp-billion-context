package main

import (
	"context"
	"encoding/json"
	"net/http"
	"net/url"
	"testing"
)

func TestSummaryCatalogPublishesOnlyDistinctModelIDs(t *testing.T) {
	p := newPlugin(func(method string, _ any, into any) *rpcError {
		if method != "host.auth.models" {
			t.Fatal(method)
		}
		if err := json.Unmarshal([]byte(`{"credentials":[{"id":"private-fixture-account","auth_index":"private-fixture-index","models":["shared","a","bad\nname"]},{"models":["shared","z"]}]}`), into); err != nil {
			t.Fatal(err)
		}
		return nil
	})
	defer p.shutdown()
	raw, _ := json.Marshal(managementRequest{Method: "GET", Path: "/v0/management" + webUIRoute, Query: url.Values{"target": {"/__bili/summary-models"}}})
	got := p.handleManagement(raw)
	if got.StatusCode != 200 || string(got.Body) != `{"models":["a","shared","z"]}` {
		t.Fatalf("catalog = %d %s", got.StatusCode, got.Body)
	}
}

func TestDashboardWritesAreLimitedToAuthenticatedMarkerSettings(t *testing.T) {
	p := newPlugin(nil)
	defer p.shutdown()
	resource := "/v0/resource/plugins/" + pluginID + webUIResource
	api := "/v0/management" + webUIRoute
	for _, tt := range []struct {
		method, path, target, body string
		status                     int
	}{
		{http.MethodPut, resource, "/__bili/settings", `{"visibilityMarkers":false}`, 405},
		{http.MethodPost, api, "/__bili/settings", `{"visibilityMarkers":false}`, 405},
		{http.MethodPut, api, "/__bili/overview", `{"visibilityMarkers":false}`, 405},
		{http.MethodPut, api, "/__bili/settings", `{"visibilityMarkers":null}`, 400},
		{http.MethodPut, api, "/__bili/settings", `{"visibilityMarkers":"false"}`, 400},
		{http.MethodPut, api, "/__bili/settings", `{"visibilityMarkers":false,"visibilityMarkers":true}`, 400},
		{http.MethodPut, api, "/__bili/settings", `{"visibilityMarkers":false,"priority":100}`, 400},
		{http.MethodPut, api, "/__bili/settings", `{"summaryModel":null}`, 400},
		{http.MethodPut, api, "/__bili/settings", `{"summaryModel":"bad\nname"}`, 400},
		{http.MethodPut, api, "/__bili/settings", `{"summaryModel":"a","summaryModel":"b"}`, 400},
		{http.MethodGet, api, "/__bili/summary-models?all=1", "", 400},
		{http.MethodPut, api, "/__bili/settings", `{"handoffHistory":"false"}`, 400},
		{http.MethodPut, api, "/__bili/settings", `{"handoffHistory":false,"visibilityMarkers":true}`, 400},
		{http.MethodPut, api, "/__bili/sessions/test/handoff", `{}`, 405},
		{http.MethodGet, api, "/__bili/sessions/test/handoff?full=1", "", 400},
		{http.MethodGet, api, "/__bili/sessions/%2e%2e/detail", "", 400},
		{http.MethodGet, api, "/__bili/sessions?page=1&page=2", "", 400},
		// The pair is all-or-nothing: a level that is not one of the offered
		// ones, a level without a model, or a second copy of either key leaves
		// the stored pair untouched instead of saving half of it.
		{http.MethodPut, api, "/__bili/settings", `{"summaryModel":"vendor/aux","summaryEffort":"max"}`, 400},
		{http.MethodPut, api, "/__bili/settings", `{"summaryModel":"vendor/aux","summaryEffort":null}`, 400},
		{http.MethodPut, api, "/__bili/settings", `{"summaryModel":"vendor/aux","summaryEffort":5}`, 400},
		{http.MethodPut, api, "/__bili/settings", `{"summaryEffort":"low"}`, 400},
		{http.MethodPut, api, "/__bili/settings", `{"summaryModel":"","summaryEffort":"low"}`, 400},
		{http.MethodPut, api, "/__bili/settings", `{"summaryModel":"vendor/aux","summaryEffort":"low","summaryEffort":"high"}`, 400},
		{http.MethodPut, api, "/__bili/settings", `{"summaryModel":"a","summaryEffort":"low","visibilityMarkers":false}`, 400},
		{http.MethodPut, api, "/__bili/settings", `{"summaryEffort":"low","summaryEffort":"low"}`, 400},
	} {
		raw, err := json.Marshal(managementRequest{Method: tt.method, Path: tt.path, Query: url.Values{"target": {tt.target}}, Body: []byte(tt.body)})
		if err != nil {
			t.Fatal(err)
		}
		if got := p.handleManagement(raw); got.StatusCode != tt.status {
			t.Errorf("%s %s %s: got %d, want %d", tt.method, tt.path, tt.body, got.StatusCode, tt.status)
		}
	}
}

// settingsHost answers the worker side of a dashboard write and keeps the
// fields the management layer sent, so a test sees the exact pair on the wire
// instead of the JSON the browser happened to build.
func settingsHost(t *testing.T, answer map[string]any) (*plugin, *[]map[string]any) {
	t.Helper()
	sent := new([]map[string]any)
	p := newPlugin(nil)
	t.Cleanup(p.shutdown)
	p.startEngine = func(context.Context, context.Context) (engine, error) {
		return lifecycleWorker(t, func(op string, request map[string]json.RawMessage) (any, string) {
			if op != "configure" {
				return answer, ""
			}
			fields := make(map[string]any, len(request))
			for name, raw := range request {
				var value any
				_ = json.Unmarshal(raw, &value)
				fields[name] = value
			}
			delete(fields, "id")
			delete(fields, "op")
			*sent = append(*sent, fields)
			return answer, ""
		}), nil
	}
	return p, sent
}

func writeSettings(t *testing.T, p *plugin, body string) managementResponse {
	t.Helper()
	raw, err := json.Marshal(managementRequest{Method: http.MethodPut, Path: "/v0/management" + webUIRoute, Query: url.Values{"target": {"/__bili/settings"}}, Body: []byte(body)})
	if err != nil {
		t.Fatal(err)
	}
	return p.handleManagement(raw)
}

func TestSummaryPairReachesTheWorkerInOneWrite(t *testing.T) {
	for _, tt := range []struct {
		body   string
		fields map[string]any
	}{
		// The pair an operator saves together arrives together, so the worker
		// can store one record and never an alias with a level meant for a
		// different model.
		{`{"summaryModel":"vendor/aux","summaryEffort":"low"}`, map[string]any{"summaryModel": "vendor/aux", "summaryEffort": "low"}},
		{`{"summaryEffort":"xhigh","summaryModel":"vendor/aux"}`, map[string]any{"summaryModel": "vendor/aux", "summaryEffort": "xhigh"}},
		{`{"summaryModel":"vendor/aux","summaryEffort":"high"}`, map[string]any{"summaryModel": "vendor/aux", "summaryEffort": "high"}},
		// A reset clears the model and the level in the same write.
		{`{"summaryModel":"","summaryEffort":""}`, map[string]any{"summaryModel": "", "summaryEffort": ""}},
		// The one-key body keeps the meaning it had for older clients.
		{`{"summaryModel":"vendor/aux"}`, map[string]any{"summaryModel": "vendor/aux"}},
		{`{"summaryModel":""}`, map[string]any{"summaryModel": ""}},
		{`{"visibilityMarkers":false}`, map[string]any{"visibilityMarkers": false}},
	} {
		p, sent := settingsHost(t, map[string]any{"visibilityMarkers": true, "handoffHistory": false, "summaryModel": "vendor/aux", "summaryEffort": "low"})
		if got := writeSettings(t, p, tt.body); got.StatusCode != http.StatusOK {
			t.Fatalf("%s: status %d body %s", tt.body, got.StatusCode, got.Body)
		}
		if len(*sent) != 1 {
			t.Fatalf("%s: %d worker writes", tt.body, len(*sent))
		}
		if len((*sent)[0]) != len(tt.fields) {
			t.Fatalf("%s: worker fields = %v", tt.body, (*sent)[0])
		}
		for name, want := range tt.fields {
			if (*sent)[0][name] != want {
				t.Fatalf("%s: %s = %v, want %v", tt.body, name, (*sent)[0][name], want)
			}
		}
	}
}

func TestRejectedSummaryPairWritesNothing(t *testing.T) {
	// A body the management layer refuses must never reach the worker: a
	// half-saved pair would show a level that belongs to the previous model.
	for _, body := range []string{
		`{"summaryModel":"vendor/aux","summaryEffort":"max"}`,
		`{"summaryModel":"vendor/aux","summaryEffort":"low"} extra`,
		`{"summaryModel":"vendor/aux","summaryEffort":"low","summaryModel":"other"}`,
		`{"summaryModel":"","summaryEffort":"low"}`,
		`{"summaryEffort":"low"}`,
	} {
		p, sent := settingsHost(t, map[string]any{"summaryModel": "", "summaryEffort": ""})
		if got := writeSettings(t, p, body); got.StatusCode != http.StatusBadRequest {
			t.Fatalf("%s: status %d", body, got.StatusCode)
		}
		if len(*sent) != 0 {
			t.Fatalf("%s: the worker still received %v", body, *sent)
		}
	}
}

func TestSummaryPairIsConfirmedByTheWorker(t *testing.T) {
	p, _ := settingsHost(t, map[string]any{"visibilityMarkers": true, "handoffHistory": false, "summaryModel": "vendor/aux", "summaryEffort": "medium"})
	got := writeSettings(t, p, `{"summaryModel":"vendor/aux","summaryEffort":"medium"}`)
	if got.StatusCode != http.StatusOK {
		t.Fatalf("status %d body %s", got.StatusCode, got.Body)
	}
	var answer map[string]any
	if err := json.Unmarshal(got.Body, &answer); err != nil {
		t.Fatal(err)
	}
	if answer["summaryModel"] != "vendor/aux" || answer["summaryEffort"] != "medium" {
		t.Fatalf("the write did not answer with the stored pair: %s", got.Body)
	}
}

func TestSummaryEffortLevelsAreExact(t *testing.T) {
	if len(summaryEfforts) != 5 {
		t.Fatalf("levels = %v", summaryEfforts)
	}
	for _, level := range []string{"low", "medium", "high", "xhigh", ""} {
		if !validSummaryEffort(level) {
			t.Fatalf("%q must be an offered level", level)
		}
	}
	for _, level := range []string{"max", "minimal", "none", "auto", "LOW", " low", "low ", "x-high"} {
		if validSummaryEffort(level) {
			t.Fatalf("%q must not be stored as a level", level)
		}
	}
}
