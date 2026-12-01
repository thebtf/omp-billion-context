# Public capability matrix — standalone 0.1.218 vs plugin 0.6.4 on CPA 8.1.4 / 8.1.11

Install the plugin to keep CPA as the only endpoint. This page describes the three released versions above; it is not a promise about newer versions. See [compression modes](COMPRESSION-MODES.md) for what happens *inside* a supported conversation. The table below separates route admission, delegation and behavior demonstrated at a receiver.

The `Family` column links routes to the independent snapshot from `scripts/capabilities-inventory.mjs`. The snapshot records selected route registrations, upgrade codecs, classifiers and ABI constants, with source locations and hashes. Some rows share a classifier; a single classifier is not proof that every operation on that route is equivalent.

Pinned inputs for the route and ABI tables (SHA-256 of LF-normalized source text):

| Side | Ref | Files |
| --- | --- | --- |
| standalone | `459b5d23a5463f280e423ca6139c651b0b2a5430` (v0.1.218) | `src/server/handle.ts`, `src/server.ts`, `src/responses-ws.ts`, `src/mitm.ts`, `src/incremental-lane.ts`, `src/plugin-render.ts`, `src/server/admin.ts` |
| plugin | `d870d2e71357111422b2b3aee60baa5fc4227f07` (v0.6.4) | `plugin.go`, `route_reason.go`, `management.go` |
| CPA | `v8.1.4` and `v8.1.11` | `internal/api/server_routes.go`, `sdk/pluginabi/types.go` |

Locator prefixes: `upstream/` is the standalone tree, `cpa-814/` and `cpa-8111/` are the
CPA trees, and an unprefixed `plugin.go:29` or `route_reason.go:72` is this repository.

## How to read a status

| Status | Means | What the row must carry |
| --- | --- | --- |
| `matched` | both sides were observed doing the same thing on a real receiver | a locator on each side **and** a `receiver-receipt` |
| `not-implemented` | the plugin declines; ordinary CPA routing remains in charge | plugin locator with the bypass reason, upstream locator, owning card |
| `not-verified` | no comparable observation on a real receiver yet | plugin locator, upstream locator, owning card |
| `no-public-api` | CPA offers no operation the plugin could use | CPA locator |
| `outside-plugin-role` | host UI, transport, or a wire with no conversation to fold | a reason and the locators that show it |

A decline returns control to ordinary CPA routing. It does **not** guarantee the provider will accept the request. An available ABI method is not an implemented feature.

`matched` requires a concrete comparative receiver record, not a unit test or a link by itself. The pinned example does not prove equivalence for an entire route or mode, so this edition rejects every whole-row `matched` claim. The [Chat receiver comparison](https://github.com/thebtf/omp-billion-context/pull/41) tests one ordinary append and one long streaming tool turn. In the latter, standalone folded a completed range but plugin 0.6.4 declined it as protected. We therefore do not mark the whole Chat wire `matched`. `test/smoke.mjs` exercises the plugin on released CPA; that one-sided check cannot establish standalone equivalence for Messages or Responses.

## Measured Chat example

The [receiver record](../test/fixtures/capabilities/chat-example.json) is a compact projection of a synthetic, independently judged run ([comparison harness](https://github.com/thebtf/omp-billion-context/pull/41)). It includes neither credentials nor client transcripts. The same real CPA was used in every arm, including downstream of the standalone. The short two-turn control had no private operations. In the long test, the scripted receiver requested the same old range when a fold tool was offered. The standalone replaced the contents inside that range; the plugin declined it as protected. On the next turn the original decision, newest user question and two recent results were visible at the receiver. Sizes count received HTTP request bodies, including retries, not provider token usage. This is an observation for that route and these conversations, not a claim about every session.

## Routes

| # | Mode | Family | Wire | Standalone | Plugin | CPA | Status | Owner | Evidence |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | Chat completions, JSON and SSE | `chat`, `cpa-chat`, `plugin-wire`, `plugin-capability` | `POST /v1/chat/completions` | `upstream/src/server/handle.ts:554` | `plugin.go:29`, `plugin.go:271` | `cpa-814/internal/api/server_routes.go:77` | not-verified | BILI-045 | [HTTP comparison](https://github.com/thebtf/omp-billion-context/pull/41): long active turn differs; parity across the wire is unproven (BILI-039) |
| 2 | Chat, alternate mode | `chat`, `cpa-chat`, `plugin-admission` | `POST /v1/chat/completions?alt=<x>` | `upstream/src/server/handle.ts:554` | `route_reason.go:348` | `cpa-814/internal/api/server_routes.go:77` | not-verified | BILI-045 | Only a nonempty first `alt` value other than `sse` is declined. `$alt` is consulted only if `alt` has no value entry; an explicit `?alt=` stays eligible. |
| 3 | Anthropic Messages, JSON and SSE | `dialog`, `cpa-anthropic`, `plugin-wire` | `POST /v1/messages` | `upstream/src/server/handle.ts:556` | `plugin.go:31` | `cpa-814/internal/api/server_routes.go:88` | not-verified | BILI-045 | No three-arm comparison for this wire. |
| 4 | Responses, JSON and SSE | `dialog`, `cpa-responses`, `plugin-wire` | `POST /v1/responses` | `upstream/src/server/handle.ts:558` | `plugin.go:30` | `cpa-814/internal/api/server_routes.go:91` | not-verified | BILI-045 | No three-arm comparison for this wire. |
| 5 | Gemini native generateContent | `gemini-generate`, `cpa-gemini`, `plugin-admission` | `POST /v1beta/models/<m>:generateContent` | `upstream/src/server.ts:431` | `route_reason.go:70` | `cpa-814/internal/api/server_routes.go:154` | not-implemented | BILI-046 | Source: format `gemini` is not in `paths`, so `unsupported_format` |
| 6 | Gemini native streamGenerateContent | `gemini-stream`, `cpa-gemini`, `plugin-admission` | `POST /v1beta/models/<m>:streamGenerateContent` | `upstream/src/server.ts:430` | `route_reason.go:70` | `cpa-814/internal/api/server_routes.go:154` | not-implemented | BILI-046 | Source: same decline |
| 7 | Anthropic count_tokens | `count-tokens`, `cpa-count-tokens`, `plugin-admission` | `POST /v1/messages/count_tokens` | `upstream/src/server.ts:3204` | `route_reason.go:72` | `cpa-814/internal/api/server_routes.go:89` | not-implemented | BILI-047 | Source: `request_path` differs, so `other_endpoint`; `executor.count_tokens` exists in CPA and is not registered |
| 8 | Gemini countTokens | `gemini-count`, `cpa-gemini`, `plugin-admission` | `POST /v1beta/models/<m>:countTokens` | `upstream/src/server.ts:432` | `route_reason.go:70` | `cpa-814/internal/api/server_routes.go:154` | not-implemented | BILI-047 | Source: same decline as rows 5-6 |
| 9 | Responses compact, both aliases | `compact`, `cpa-compact`, `plugin-admission` | `POST /v1/responses/compact`, `POST /backend-api/codex/responses/compact` | `upstream/src/server/handle.ts:430` | `route_reason.go:72` | `cpa-814/internal/api/server_routes.go:92` | outside-plugin-role | BILI-041 | native checkpoint protection: the plugin declines, CPA owns the opaque summary; the alias check belongs to BILI-048 |
| 10 | Responses WebSocket upgrade, both aliases | `upgrade`, `cpa-responses-upgrade`, `plugin-admission` | `GET /v1/responses`, `GET /backend-api/codex/responses` with `Upgrade` | `upstream/src/responses-ws.ts:990` | `route_reason.go:76` | `cpa-814/internal/api/server_routes.go:90` | outside-plugin-role | BILI-041 | native WebSocket protection: the plugin does not implement this upgrade; native WS remains the host’s responsibility |
| 11 | Codex-direct Responses | `cpa-codex-responses`, `dialog`, `plugin-admission` | `POST /backend-api/codex/responses` | `upstream/src/server/handle.ts:558` | `route_reason.go:72` | `cpa-814/internal/api/server_routes.go:133` | not-implemented | BILI-048 | Source: for Responses the plugin admits only `/v1/responses` |
| 12 | Legacy completions | `cpa-completions`, `chat`, `plugin-admission` | `POST /v1/completions` | `upstream/src/server/handle.ts:554` | `route_reason.go:72` | `cpa-814/internal/api/server_routes.go:78` | outside-plugin-role | BILI-041 | prompt-only wire; not a supported conversation layout; no claim of byte-for-byte equivalence |
| 13 | Gemini interactions | `cpa-gemini-interactions`, `plugin-admission` | `POST /v1beta/interactions` | n/a — no classifier | `route_reason.go:70` | `cpa-814/internal/api/server_routes.go:153` | outside-plugin-role | BILI-041 | its own wire format at CPA; the standalone proxy does not classify it as a foldable conversation either |
| 14 | CPA decisions (v8.1.11 only) | `cpa-decisions`, `plugin-admission` | `POST /v1/decisions` | n/a — added in v8.1.11 | `route_reason.go:70` | `cpa-8111/internal/api/server_routes.go:77` | outside-plugin-role | BILI-041 | own `openai-decisions` format, not one of the plugin's three input formats |
| 15 | Provider media endpoints | `cpa-media`, `plugin-admission` | `/v1/images/*`, `/v1/videos*`, `/v1/audio/speech`, `/v1/tts`, `/openai/v1/videos*` | n/a — standalone has no media classifier | `route_reason.go:72` | `cpa-814/internal/api/server_routes.go:79` | outside-plugin-role | BILI-041 | not a conversation: prompt and media in, media out |
| 16 | Model listing | `cpa-models` | `GET /v1/models`, `GET /v1/models/*model`, `GET /v1beta/models` | n/a | n/a | `cpa-814/internal/api/server_routes.go:72` | outside-plugin-role | — | a discovery surface, not a request to fold |
| 17 | Realtime and live sessions | `cpa-realtime`, `plugin-admission` | `/v1/realtime*`, `/v1/live*` | n/a | `route_reason.go:76` | `cpa-814/internal/api/server_routes.go:94` | outside-plugin-role | BILI-041 | session-oriented duplex wires; the plugin declines upgrades and has no session input format (the route table is the evidence; the realtime handlers are not part of this pin) |
| 18 | Host surface and OAuth callbacks | `cpa-host-ui`, `plugin-management`, `private-lane` | `/healthz`, `/management.html`, `/`, `/muse-code/*`, `/alpha/search`, `/*/callback` | `upstream/src/server/admin.ts:179` | `management.go:58` | `cpa-814/internal/api/server_routes.go:55` | outside-plugin-role | — | host UI and login plumbing; the plugin serves its dashboard through `management.register` |
| 19 | Standalone private turn lane | `private-lane` | `POST`/`GET /__bili/plugin/turn` | `upstream/src/incremental-lane.ts:71` | n/a | n/a | outside-plugin-role | — | the plugin reaches CPA through the ABI, not over this socket |
| 20 | Standalone plugin render lane | `private-lane` | `POST /__bili/plugin/render` | `upstream/src/plugin-render.ts:22` | n/a | n/a | outside-plugin-role | — | renders host UI; no compression surface |
| 21 | Standalone management plane | `private-lane`, `plugin-management` | `/__bili/*`, `/__acp/*` | `upstream/src/server/admin.ts:179` | `management.go:58` | n/a | outside-plugin-role | — | host UI; the plugin reaches its own dashboard through the CPA management ABI |
| 22 | Zero-config tunnel | `tunnel`, `cpa-tunnel` | `/bili/<absolute-url>`, `/v1/tunnel` | `upstream/src/server/handle.ts:380` | n/a | `cpa-814/internal/api/server_routes.go:98` | outside-plugin-role | — | a routing convenience of the standalone listener; CPA owns routing |
| 23 | CONNECT / MITM | `connect` | `CONNECT host:443` | `upstream/src/mitm.ts:129` | n/a | n/a | outside-plugin-role | — | CPA owns transport and authentication; the plugin never sees a socket |
| 24 | OpenAI-compatible raw Chat suffix | `raw-chat-suffix`, `cpa-chat`, `plugin-admission` | `POST …/llm_raw_chat` | `upstream/src/server/handle.ts:554` | `route_reason.go:72` | `cpa-814/internal/api/server_routes.go:77` | no-public-api | — | The standalone recognizes this suffix. Neither pinned CPA route table registers it as Chat; this model plugin cannot add an arbitrary ingress URL. A caller using the canonical Chat route has separately chosen a different endpoint. |
| 25 | Zed provider envelope | `zed-envelope`, `cpa-completions`, `plugin-admission` | `POST /completions` with recognized `provider` and object `provider_request` | `upstream/src/server/handle.ts:534` | `route_reason.go:72` | `cpa-814/internal/api/server_routes.go:78` | no-public-api | — | The envelope chooses the provider protocol in standalone; it is not the CPA legacy `/v1/completions` prompt endpoint. No matching Zed model route is registered by either pinned CPA. |
| 26 | CommandCode wrapper | `commandcode-envelope`, `cpa-chat`, `plugin-admission` | Declared `commandcode` wire | `upstream/src/server/handle.ts:505` | `route_reason.go:70` | `cpa-814/internal/api/server_routes.go:77` | no-public-api | — | Standalone unwraps a nested request and handles its JSONL framing. Ordinary CPA Chat registration does not declare this wrapper. |
| 27 | Explicit route protocol / providers table / declared endpoint pattern | `declared-endpoint` | `explicitProtocol`, `declaredProtocol`, `modelEndpointPatterns` | `upstream/src/server/handle.ts:494`, `upstream/src/server/handle.ts:499`, `upstream/src/server/handle.ts:508` | n/a | n/a | outside-plugin-role | — | Standalone can classify a destination before consulting path suffixes. CPA owns ingress and provider routing; the plugin only sees the requests CPA passes it. |

## ABI operations CPA actually offers

Both pinned CPA versions were read. `v8.1.4` declares 43 method constants; `v8.1.11` adds
`host.context.wait` and `host.context.done`. Nothing the plugin calls is missing from either
version. The `Declared` column is checked against the pinned constants, so this table cannot
drift from the ABI.

| Operation | Declared | Used by plugin |
| --- | --- | --- |
| `plugin.register`, `plugin.reconfigure`, `plugin.shutdown`, `plugin.quiesce` | v8.1.4 + v8.1.11 | `plugin.go:218`, `lifecycle.go:64` |
| `model.route` | v8.1.4 + v8.1.11 | `plugin.go:230` |
| `model.register`, `model.static`, `model.for_auth` | v8.1.4 + v8.1.11 | no |
| `executor.identifier`, `executor.execute`, `executor.execute_stream` | v8.1.4 + v8.1.11 | `plugin.go:244` |
| `executor.count_tokens` | v8.1.4 + v8.1.11 | **no** — the gap behind rows 7 and 8 |
| `executor.http_request`, `host.http.do`, `host.http.do_stream`, `host.http.cancel`, `host.http.operation_open`, `host.http.stream_close`, `host.http.stream_read` | v8.1.4 + v8.1.11 | no |
| `management.register`, `management.handle` | v8.1.4 + v8.1.11 | `plugin.go:221`, `management.go:58` |
| `usage.handle` | v8.1.4 + v8.1.11 | `plugin.go:228` |
| `host.model.execute`, `host.model.execute_stream`, `host.model.stream_read`, `host.model.stream_close` | v8.1.4 + v8.1.11 | `relay.go:11` |
| `host.stream.emit`, `host.stream.close` | v8.1.4 + v8.1.11 | `forward.go` |
| `host.log`, `host.auth.models` | v8.1.4 + v8.1.11 | `skip_report.go:88`, `management.go:194` |
| `host.auth.get`, `host.auth.get_runtime`, `host.auth.list`, `host.auth.save`, `host.affinity.lookup`, `host.routing.reset_cooldown` | v8.1.4 + v8.1.11 | no |
| `request.complete`, `request.intercept_before`, `request.intercept_after`, `request.normalize`, `request.patch_body_before`, `request.patch_body_after`, `request.translate` | v8.1.4 + v8.1.11 | no — the plugin hooks `model.route` instead |
| `host.context.wait`, `host.context.done` | v8.1.11 only | no — optional, not required |

One relevant gap is `executor.count_tokens`: CPA offers it in both
versions and the plugin never registers a counter. That is why rows 7 and 8 are
`not-implemented` and not `no-public-api`.

## What the removal check must catch

`node --test test/standalone-capabilities.mjs` fails when:

1. a family the pinned sources declare is named by no row — including Gemini generate,
   Gemini stream, Gemini countTokens, count_tokens, compact and the WebSocket upgrade;
2. a row names a family the sources do not declare, or cites a locator that is not a
   declaration of that source at that exact line;
3. a row's status is not one of the five;
4. a row claims `matched` without a `receiver-receipt` and a locator on each side;
5. a row is `not-implemented` or `not-verified` without an owning card id;
6. a row is `outside-plugin-role` with an empty reason;
7. the table carries a placeholder row (`прочее`, `позже`, `etc`, `TBD`);
8. an ABI method the sources declare is absent from the ABI section, or a method is
   attributed to a CPA version that does not declare it.

The check runs those rules over mutated copies of this table held in memory and requires
each mutation to fail, so a rule that silently stopped matching is caught by its own
negative. Nothing is fetched: the fixture is committed next to the test.

## Reproduce the inventory

`node --test test/standalone-capabilities.mjs` reads the checked-in snapshot without fetching upstream or invoking a model. For an independent refresh, materialize the pinned source files as `upstream/`, `plugin/`, `cpa-814/` and `cpa-8111/` inside `BILI_CAPABILITIES_SOURCES`, then run `node scripts/capabilities-inventory.mjs --emit` against the pinned plugin tree. Compare the source hashes before accepting a regenerated snapshot. The full program judges actual behavior separately; an open row is not a waiver.
