package main

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"net/http"
	"strings"
)

// skipReason names why a request stayed on the native CPA path. "compressible"
// means the request is eligible; every other value is a deliberate bypass.
type skipReason string

const (
	compressible       skipReason = "compressible"
	multipleChoices    skipReason = "multiple_choices"
	otherEndpoint      skipReason = "other_endpoint"
	unsupportedFormat  skipReason = "unsupported_format"
	alternateMode      skipReason = "alternate_mode"
	missingCallerScope skipReason = "missing_caller_scope"
	nestedCallback     skipReason = "nested_callback"
	websocketUpgrade   skipReason = "websocket"
	invalidPayload     skipReason = "invalid_payload"
	emptyConversation  skipReason = "empty_conversation"
	previousResponse   skipReason = "previous_response_id"
	serverConversation skipReason = "server_conversation"
	backgroundRequest  skipReason = "background"
	compactInput       skipReason = "compaction_input"
	contextEdits       skipReason = "context_management"
	unknownHistory     skipReason = "unsupported_history"
	itemReference      skipReason = "item_reference"
	encryptedReasoning skipReason = "encrypted_reasoning"
	reasoningContext   skipReason = "reasoning_context"
	activeReasoning    skipReason = "active_reasoning_turn"
	protectedNeedsID   skipReason = "protected_requires_session_id"
	missingSessionID   skipReason = "missing_session_id"
	ambiguousSessionID skipReason = "ambiguous_session_id"
	unusableSessionID  skipReason = "unusable_session_id"
)

// silentReasons are the bypasses an operator can actually fix. The rest are
// normal traffic that CPA sends to plugin model routers for every model request.
var silentReasons = map[skipReason]bool{
	missingCallerScope: true,
	missingSessionID:   true,
	ambiguousSessionID: true,
	unusableSessionID:  true,
	protectedNeedsID:   true,
}

var sessionHeaders = []string{
	"X-Acp-Session", "X-Session-Id", "Session-Id", "Session_Id",
	"X-Claude-Code-Session-Id", "X-Opencode-Session-Id",
	// Harnesses that speak the Anthropic API name their conversation
	// differently; without these a /v1/messages caller is never compressed.
	"Agent-Session-Id", "X-Conversation-Id", "X-Opencode-Session",
}

// classify is the single eligibility rule shared by routing and execution. It
// also returns the caller's conversation ID, so the payload is parsed once.
func classify(model string, format protocol, headers http.Header, metadata map[string]any, payload []byte) (skipReason, string, protectedGroups) {
	var groups protectedGroups
	path, supported := paths[format]
	scope, _ := metadata["caller_scope"].(string)
	requestPath, _ := metadata["request_path"].(string)
	source, _ := metadata["source"].(string)
	switch {
	case model == "" || !supported:
		return unsupportedFormat, "", nil
	case requestPath != path:
		return otherEndpoint, "", nil
	case source == "plugin_host_model_callback":
		return nestedCallback, "", nil
	case headers.Get("Upgrade") != "":
		return websocketUpgrade, "", nil
	case scope == "":
		return missingCallerScope, "", nil
	}
	var body struct {
		Messages           []json.RawMessage `json:"messages"`
		Choices            json.RawMessage   `json:"n"`
		Input              json.RawMessage   `json:"input"`
		PromptCacheKey     string            `json:"prompt_cache_key"`
		SessionID          string            `json:"session_id"`
		PreviousResponseID string            `json:"previous_response_id"`
		Conversation       json.RawMessage   `json:"conversation"`
		Background         bool              `json:"background"`
	}
	if json.Unmarshal(payload, &body) != nil {
		return invalidPayload, "", nil
	}
	if format == chat && len(body.Choices) != 0 && string(body.Choices) != "null" {
		var n int
		if json.Unmarshal(body.Choices, &n) != nil || n < 1 {
			return invalidPayload, "", nil
		}
		// Alternatives have independent tool indices but only one durable conversation state.
		if n > 1 {
			return multipleChoices, "", nil
		}
	}
	if format == chat && len(body.Messages) == 0 {
		return emptyConversation, "", nil
	}
	// Anthropic calls carry the system prompt outside messages, so the same
	// "is there a conversation" test applies to a non-empty messages array.
	if format == claude && len(body.Messages) == 0 {
		return emptyConversation, "", nil
	}
	opening := body.Messages
	var reasoning json.RawMessage
	if format == responses || format == claude {
		fields, exact := exactReplayObject(payload)
		if !exact {
			return invalidPayload, "", nil
		}
		if !emptyContextManagement(format, fields["context_management"]) {
			return contextEdits, "", nil
		}
		reasoning = fields["reasoning"]
	}
	if format == claude {
		for _, message := range body.Messages {
			item, ok := exactReplayObject(message)
			if !ok || !replayRole(format, item["role"]) {
				return invalidPayload, "", nil
			}
			if reason := contentOwnership(format, item["content"]); reason != compressible {
				return reason, "", nil
			}
		}
	}
	if format == responses {
		if len(body.Input) == 0 {
			return emptyConversation, "", nil
		}
		switch {
		case body.PreviousResponseID != "":
			return previousResponse, "", nil
		case len(body.Conversation) != 0 && string(body.Conversation) != "null":
			return serverConversation, "", nil
		case body.Background:
			return backgroundRequest, "", nil
		}
		if body.Input[0] == '[' {
			if json.Unmarshal(body.Input, &opening) != nil || len(opening) == 0 {
				return invalidPayload, "", nil
			}
			hasEncrypted := false
			for _, raw := range opening {
				item, exact := exactReplayObject(raw)
				if !exact {
					return invalidPayload, "", nil
				}
				var kind string
				if rawType := item["type"]; rawType != nil && (rawType[0] != '"' || json.Unmarshal(rawType, &kind) != nil || kind == "") {
					return unknownHistory, "", nil
				}
				switch kind {
				case "compaction", "compaction_trigger", "compaction_summary":
					return compactInput, "", nil
				case "item_reference":
					return itemReference, "", nil
				case "", "message":
					if !replayRole(format, item["role"]) {
						return unknownHistory, "", nil
					}
					if reason := contentOwnership(format, item["content"]); reason != compressible {
						return reason, "", nil
					}
				case "reasoning", "function_call", "function_call_output", "custom_tool_call", "custom_tool_call_output":
				default:
					return unknownHistory, "", nil
				}
				if len(item["encrypted_content"]) != 0 {
					hasEncrypted = true
				}
			}
			if hasEncrypted {
				var ok bool
				groups, ok = protectedInput(body.Input)
				if !ok || len(groups) == 0 {
					return encryptedReasoning, "", nil
				}
				if !currentTurn(reasoning) {
					return reasoningContext, "", nil
				}
				if !newUserTurn(opening[len(opening)-1]) {
					return activeReasoning, "", nil
				}
			}
		} else if body.Input[0] != '"' {
			return invalidPayload, "", nil
		}
	}
	// A malformed value is not a distinct failure: it simply carries no
	// identity, so it is skipped and the caller falls back to the next source.
	// Only a genuine conflict between usable values blocks compression.
	session := ""
	for _, key := range sessionHeaders {
		distinct := make(map[string]bool, 2)
		for _, value := range headers.Values(key) {
			if validSession(value) {
				distinct[value] = true
			}
		}
		if len(distinct) > 1 {
			return ambiguousSessionID, "", nil
		}
		for value := range distinct {
			if session != "" && value != session {
				return ambiguousSessionID, "", nil
			}
			session = value
		}
	}
	if session == "" {
		session = body.SessionID
	}
	if len(groups) != 0 && session == "" {
		return protectedNeedsID, "", nil
	}
	if session == "" {
		session = body.PromptCacheKey
	}
	// No explicit id is not a reason to refuse, and an empty identity cannot be
	// sent as-is: the engine is shared by every CPA caller, and bili's anonymous
	// matcher has no caller boundary, so two callers with the same opening would
	// share compression state. The conversation's opening turn gives the identity
	// here, and requestSession folds caller, model and protocol into the value it
	// sends, so the engine can only ever match a request to its own caller.
	if session == "" {
		session = openingTurn(opening)
	}
	if !validSession(session) {
		return unusableSessionID, "", nil
	}
	return compressible, session, groups
}

// Only a protocol-defined empty edit list permits bili to own compaction.
// Unknown strategies and malformed declarations stay on the native route.
func emptyContextManagement(format protocol, raw json.RawMessage) bool {
	if raw == nil {
		return true
	}
	if format == claude {
		fields, ok := exactReplayObject(raw)
		if !ok || len(fields) != 1 {
			return false
		}
		raw = fields["edits"]
	}
	return len(raw) >= 2 && raw[0] == '[' && raw[len(raw)-1] == ']' && len(bytes.TrimSpace(raw[1:len(raw)-1])) == 0
}

func replayRole(format protocol, raw json.RawMessage) bool {
	var role string
	if json.Unmarshal(raw, &role) != nil {
		return false
	}
	switch role {
	case "user", "assistant":
		return true
	case "developer", "system":
		return format == responses
	}
	return false
}

// Read the block discriminator, never text, tool arguments or result payloads.
func contentOwnership(format protocol, content json.RawMessage) skipReason {
	if len(content) == 0 {
		return invalidPayload
	}
	if content[0] == '"' {
		return compressible
	}
	var blocks []json.RawMessage
	if content[0] != '[' || json.Unmarshal(content, &blocks) != nil {
		return unknownHistory
	}
	for _, block := range blocks {
		raw, ok := exactReplayField(block, "type")
		var kind string
		if !ok || json.Unmarshal(raw, &kind) != nil {
			return unknownHistory
		}
		if kind == "compaction" {
			return compactInput
		}
		if format == claude {
			switch kind {
			case "text", "tool_use", "tool_result", "thinking", "redacted_thinking", "image":
				continue
			}
		} else {
			switch kind {
			case "input_text", "output_text", "input_image":
				continue
			}
		}
		return unknownHistory
	}
	return compressible
}

func newUserTurn(raw json.RawMessage) bool {
	var item struct {
		Type    string          `json:"type"`
		Role    string          `json:"role"`
		Content json.RawMessage `json:"content"`
	}
	if _, exact := exactReplayField(raw, "role"); !exact {
		return false
	}
	if json.Unmarshal(raw, &item) != nil || item.Role != "user" || (item.Type != "" && item.Type != "message") {
		return false
	}
	var text string
	if json.Unmarshal(item.Content, &text) == nil {
		return strings.TrimSpace(text) != ""
	}
	var parts []replayItem
	if json.Unmarshal(item.Content, &parts) != nil {
		return false
	}
	for _, part := range parts {
		if part.str("type") == "input_text" && strings.TrimSpace(part.str("text")) != "" {
			return true
		}
	}
	return false
}

func alternateSkipReason(query map[string][]string) skipReason {
	alt := ""
	if values, ok := query["alt"]; ok && len(values) > 0 {
		alt = values[0]
	} else if values, ok := query["$alt"]; ok && len(values) > 0 {
		alt = values[0]
	}
	if alt == "" || alt == "sse" {
		return compressible
	}
	return alternateMode
}

// openingTurn returns a stable identity built from the first user turn. It is
// deliberately narrow: only the text of that one message takes part, so later
// growth of the conversation cannot change it. Responses carries the same shape
// under `input`, and a part there is `input_text` instead of `text`; both are
// read so an unidentified Responses conversation is not refused outright.
func openingTurn(messages []json.RawMessage) string {
	for _, raw := range messages {
		var message struct {
			Role    string          `json:"role"`
			Content json.RawMessage `json:"content"`
		}
		if json.Unmarshal(raw, &message) != nil {
			continue
		}
		if message.Role != "user" || len(message.Content) == 0 {
			continue
		}
		text := ""
		if message.Content[0] == '"' {
			var value string
			if json.Unmarshal(message.Content, &value) == nil {
				text = value
			}
		} else if message.Content[0] == '[' {
			var parts []struct {
				Type string `json:"type"`
				Text string `json:"text"`
			}
			if json.Unmarshal(message.Content, &parts) == nil {
				var builder strings.Builder
				for _, part := range parts {
					if part.Type == "text" || part.Type == "input_text" {
						builder.WriteString(part.Text)
					}
				}
				text = builder.String()
			}
		}
		text = strings.TrimSpace(text)
		if text == "" {
			continue
		}
		digest := sha256.Sum256([]byte(text))
		return "turn-" + hex.EncodeToString(digest[:16])
	}
	return ""
}

func describeSkip(reason skipReason) string {
	return strings.ReplaceAll(string(reason), "_", " ")
}
