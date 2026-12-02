# Compression modes — standalone 0.1.218 vs plugin 0.6.4

Who this serves: someone deciding which of the standalone proxy's compression features the
plugin actually provides, and what is off, absent, or belongs to CPA. Every row is one mode
with exactly one status. A mode here is not a route: it acts inside a request the plugin
already serves. Routes are in [CAPABILITIES.md](./CAPABILITIES.md).

This table is the pinned 0.6.4 baseline. For the native plugin's later inline read tools and their limits, see [Recovering a detail missing from a summary](../README.md#recovering-a-detail-missing-from-a-summary). The later plugin offers optional local plan-aware ranking, without an embedding service or image restoration.

The `Mode` cell is the link to the independent side. `scripts/capabilities-inventory.mjs`
reads the pinned source at `459b5d23a5463f280e423ca6139c651b0b2a5430` and emits one
`compression-mode` declaration per mode into `test/fixtures/capabilities/inventory.json`,
plus one `package-export` declaration per published entry point. Each declaration pins the
exact line that makes the mode real, the switch name, and the default with the line that
states it. The check in `test/standalone-modes.mjs` rejects a row whose mode is not
declared, whose cited locator is not that mode's declaration, a mode that no row covers,
and a status outside the five. The table is never the input to its own completeness check.

Digests in the fixture are the SHA-256 of the **LF form** of each file. A Windows checkout
with CRLF and a Linux checkout at the same commit produce the same digest; a digest that
depended on line endings would not be a claim about the source.

## How a default is read

`on` and `off` are recorded only where the pinned source states the default in a line the
fixture pins. Where the source does not state one, the cell says `not stated` — the plugin
does not inherit a guess, and the check fails a row that claims a default the fixture has
no evidence for. Bundled-build behaviour is not evidence of an advertised default.

## Modes

| Mode | Switch | Standalone default | Plugin | Status | Owner |
| --- | --- | --- | --- | --- | --- |
| `compress-tool` — model-callable fold | `compress.injectTool` | on | kernel registers the fold tool and handles its calls | not-verified | BILI-045 |
| `acp-status-tool` — read-only context report | `compress.injectTool` | on | kernel answers `acp_status` | not-verified | BILI-045 |
| `acp-cache-tool` — model-callable session cache report | `compress.injectTool` | on | cache data is available in the dashboard, but no `acp_cache` tool is offered on the tested Chat wire | not-implemented | BILI-040 |
| `decompress` — return a folded block to the wire | `compress.injectTool` | on | no `decompress` tool is declared or handled | not-implemented | BILI-038 |
| `nudge` — inline fold recommendation | `compress.injectNudge` | on | the pipeline keeps its nudge node; delivery over the plugin wire is unproven | not-verified | BILI-037 |
| `nudge-decided-by-model` — model decides when to fold | `compress.nudgeModelDecided` | off | no decision side call is made | not-implemented | BILI-037 |
| `auto-fold` — proxy folds before forwarding | `compress.externalSummary.autoFold` | off | `foldRecommended` drives an advisory fold before the model drafts | not-verified | BILI-037 |
| `separate-summarizer` — dedicated summary model | `compress.externalSummary` | off | `summaryModel` from the dashboard writes the summary; no fallback writer | not-verified | BILI-037 |
| `inline-fold` — in-process engine | `pi.inline` | on | Pi-specific embedding is not used; CPA loads a Go plugin with a private kernel worker | outside-plugin-role | — |
| `kernel-refold` — refold an existing block | — | not stated | folds are applied to the session's existing blocks | not-verified | BILI-042 |
| `ccr-store` — large result replaced by a reference | `compress.ccr.enabled` | off | not read; no `acp_retrieve` tool | not-implemented | BILI-042 |
| `absorb` — instant tool-result absorption | `compress.absorb.enabled` | off | not read; no `absorb` tool | not-implemented | BILI-042 |
| `block-ops` — retire, restore, rewrite a block | `compress.blockOps.enabled` | off | not read; no `acp_retire`/`acp_restore`/`acp_rewrite` | not-implemented | BILI-042 |
| `search-context` — provenance search over folded history | `compress.injectTool` | on | no `search_context` tool is declared or answered | not-implemented | BILI-038 |
| `search-plan-aware` — rerank results against the session's plan | `compress.search.planAware` | off | no `search_context` tool, so nothing to rerank | not-implemented | BILI-038 |
| `image-restore` — original image retrieval | — | not stated | no rescaler and no `acp_read_original_image` | not-implemented | BILI-038 |
| `emergency-truncate` — truncate at the ceiling | `compress.emergencyThresholdPercent` | not stated | the truncate node is deliberately removed from the fold pipeline | outside-plugin-role | BILI-036 |
| `overflow-recover` — fold after a real rejection | — | not stated | bounded summary plan, then one immediate retry | not-verified | BILI-031 |
| `handoff-reply` — handoff reply for an unrepresentable history | — | not stated | the kernel writes and reads the handoff turn | not-verified | BILI-043 |
| `handoff-export` — export a session as a handoff | — | not stated | `sessionHandoff` render is served through the dashboard | not-verified | BILI-043 |
| `self-restart` — restart after an update | `autoRestartOnUpdate` | off | CPA owns the process; the plugin never restarts itself | outside-plugin-role | — |
| `session-rules` — persistent rule reminders | `compress.rules` | off | no `acp_rule` tool | not-implemented | BILI-049 |
| `output-steering` — verbosity and effort steering | `compress.outputSteering` | off | not read; no verbosity or effort changes from this policy | not-implemented | BILI-050 |
| `closed-turn-reasoning-drop` — drop oversized closed reasoning | `compress.reasoning.drop` | **on** | not applied | not-implemented | BILI-051 |
| `reasoning-guard` — continue a truncated reasoning round | `compress.reasoningGuard` | off | not applied | not-implemented | BILI-052 |

Two different settings deserve distinction. `compress-tool`, `acp-status-tool`, `acp-cache-tool`,
`decompress` and `search-context` share a switch. `ACP_COMPRESS_TOOL` takes precedence: `0` disables and `1` enables injection. Only when it is absent does the file setting apply (on unless explicitly `false`; `src/config.ts:1866`). `closed-turn-reasoning-drop` is on by
its own default — `src/reasoning-drop.ts:43` states
`drop: true, threshold: 2048, tail: false`. It is unrelated to `reasoning-guard`, which is
an opt-in (`src/config.ts:674`, "off unless enabled at some level"). Neither is promised
for opaque or encrypted reasoning: the plugin refuses a request whose history carries
`encrypted_reasoning` on the native route instead of guessing at it.

## Package export boundary

The standalone package is also reached through its published entry points. The plugin is a
CPA native library and publishes none of them; a mode reached only through `./client` or
`./server` is not reachable in the plugin by that path.

| Export | Points at | In the plugin |
| --- | --- | --- |
| `.` | `dist/agent/dsh-native.js` | no — the plugin is the CPA library |
| `./server` | `dist/agent/opencode-native.js` | no |
| `./dsh` | `dist/agent/dsh-native.js` | no |
| `./dsh-compaction-gate` | `dist/agent/dsh-compaction-gate.js` | no |
| `./client` | `dist/agent/dsh-native-client.js` | no |
| `./package.json`, `./dsh/package.json` | `package.json` | no |
| `bili`, `bili-proxy` bin | `dist/index.js` | no — CPA starts the plugin |

## How to read a status

| Status | Means |
| --- | --- |
| `not-verified` | the plugin's code path exists and was read, but no receiver observation proves it end to end |
| `not-implemented` | the plugin neither reads the switch nor serves the mode; a card owns the gap |
| `outside-plugin-role` | the mode belongs to the host or to a layer the plugin replaces; a reason is given |
| `no-public-api` | CPA exposes no operation this mode could use (no mode is in this state) |
| `matched` | both sides observed on a real receiver — no mode claims it in this card |

No comparative record in this edition attests an entire mode. The verifier therefore rejects `matched` for every mode rather than accepting a string or a documentation link as proof. The [independently verified Chat baseline](./CAPABILITIES.md#measured-chat-example) shows both a short control and a long conversation where the plugin declined the fold the standalone accepted. A source reading is not a substitute for that receiver evidence.

## Limits of the comparison
- `nudge` delivery over the plugin wire is inferred from the pipeline node being kept, not
  observed on a request.
- The `absent` rows are absences from this repository's Go and kernel sources. A tool
  declared by `acp-kernel` but never surfaced by the plugin is still absent to the user;
  the row says the plugin does not serve it, which is what was checked.
- `image-restore` is `not-implemented` under BILI-038 together with `decompress` and
  `search_context`: the standalone declares it on eligible proxy lanes (not every client), and
  the plugin declares none of the three. The plugin also has no downscaler, so in the
  plugin there is currently nothing that would produce the note the tool reads.
