package main

import (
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
	} {
		raw, err := json.Marshal(managementRequest{Method: tt.method, Path: tt.path, Query: url.Values{"target": {tt.target}}, Body: []byte(tt.body)})
		if err != nil {
			t.Fatal(err)
		}
		if got := p.handleManagement(raw); got.StatusCode != tt.status {
			t.Errorf("%s %s %s: got %d, want %d", tt.method, tt.path, tt.target, got.StatusCode, tt.status)
		}
	}
}
