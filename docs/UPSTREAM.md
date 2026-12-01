# Compression kernel integration contract

The native CPA plugin uses [acp-kernel](https://github.com/ranxianglei/acp-kernel) for model-driven folding. Version 0.3.0 replaces the private full billion-context server used in 0.2.9. The model writes summaries. The kernel validates and applies them. The dashboard and the continuation loop belong to this plugin.

| Owner | Contract |
| --- | --- |
| CPA | Chooses the model, provider and credentials for every call, including summary and replay calls. Native management authentication protects all session reads and server-setting writes. |
| Native Go library | Checks caller identity and route eligibility, keeps opaque Responses groups intact, dispatches bounded continuations, streams client-visible events and manages worker lifetime. Never sends management/provider credentials to the kernel. |
| Private worker | Uses the pinned kernel's public wire codecs and state operations, stores folds and exposes typed read projections. The interpreter is packaged with the plugin and has no service endpoint. |
| Dashboard | Uses the CPA management API on the same origin. The key stays in the browser. Dismissing a routing reminder does not change server priorities. Saving chat-notification visibility changes presentation, not compression. |

Stored Responses streams (omitted or `store: true`) keep one visible provider response and its native ID. Bili may request non-stored summaries before that stream. The in-stream private-tool continuation is reserved for `store: false`; server-owned continuations return directly to CPA. A rate limit or gateway failure from either the summary call or the visible model call ends the attempt. The plugin does not retry it as a context overflow. CPA and the client retain their own retry policies.

The ABI boundary is exercised against the released CPA binary (`test/smoke.mjs`). A test provider records the actual prompt on first dispatch, replay and next turn. Verify a folded range disappears, its model-written summary persists across restart, authentication and cache identity remain scoped, and an ordinary streaming answer is visible before the provider finishes. A successful answer alone does not prove compression. There is no claim about provider-side cache hit rate without a controlled live-provider experiment.

For a kernel upgrade, pin the npm version and integrity lock, rebuild the platform archive, and inspect its members. It must contain the kernel, interpreter, adapter and licenses, never the full `billion-context` npm application. Run the kernel, persistence and browser checks as well as the real-host smoke before releasing.

## Summary operation identity

A receipt belongs to the bili operation that sent the auxiliary calls. An accepted batch is its unit of accounting, even when the kernel creates several blocks. The receipt uses the usage returned on each callback, not a time match against installation-wide usage. CPA [v8.1.4](https://github.com/router-for-me/CLIProxyAPI/blob/v8.1.4/sdk/pluginapi/types.go#L945-L1014) and [v8.1.11](https://github.com/router-for-me/CLIProxyAPI/blob/v8.1.11/sdk/pluginapi/types.go#L959-L1028) give the caller a response or stream handle but do not return the child execution UUID. The parent trace alone cannot distinguish retries or siblings. The operation ID stays inside bili; no correlation header or extra model call is necessary. Provider usage missing from the callback stays unmeasured, and an incomplete operation cannot establish a net saving.

## Offline Chat comparison (standalone 0.1.218 / plugin 0.6.4)

Run `node test/standalone-parity.mjs --case reference` and `node --test test/standalone-parity-negative.mjs` with Node 24.22.3. No real model access is needed. Set `BILI_PARITY_ASSETS` to a directory containing `manifest.json` as below. Paths inside the manifest are relative to that directory. Set `BILI_TEST_TMP` to a short writable scratch path, and optionally `BILI_PARITY_OUT` to a separate writable receipt directory. A flag the caller writes must carry its own value: `--assets` and `--out` with an empty or missing value are refused as a usage error instead of falling back to the environment or the working directory, while a value that starts with a dash is accepted when written as `--flag=value`. The runner starts a new loopback CPA 8.1.4 for each arm. Only the reference arm puts the standalone HTTP proxy in front of CPA. Only the plugin arm loads the native library. Each receipt turn records the messages that arm actually posted in `clientMessages`, including the answer its own caller received before an append.

Prepare assets once, outside the test. For Windows AMD64 get the CPA ZIP from its 8.1.4 release (SHA-256 `665b670d42a5ceeadd33a6f03dffaa362cde920b726ab6b117c4def94ff81b09`) and the plugin ZIP from its 0.6.4 release (`6752e7e1eb44a6e4b63ae104493c0bea371f14ea44ce0c5532e4c44c5566368e`). Verify before expanding into `cpa/` and `plugin/`. Save the npm tarball for `billion-context@0.1.218` as `standalone.tgz`, verify its SRI below, and install it in this directory with `npm install --prefix standalone --ignore-scripts --omit=optional --no-fund --no-audit ./standalone.tgz`. Use an isolated npm cache if the judge checkout is disposable. Installation may access the package registry; running the comparison does not need it.

```json
{
  "schema": "bili-parity-assets/1",
  "standalone": {"package":"billion-context","version":"0.1.218","root":"standalone/node_modules/billion-context","entry":"standalone/node_modules/billion-context/dist/index.js","tarball":"standalone.tgz","sri":"sha512-oqXCJhK7e/9359dtZQMQd8XVeNGa6bNa61U7zrjGCTosqOUPS6Fp10/OsdKe4CRjFEHtwzwDhuIwFAH7Bmb8Pg=="},
  "cpa": {"version":"8.1.4","executable":"cpa/cli-proxy-api.exe","sha256":"2b913582164955debc5162811d2e1c71a1274c6ee089e9a14083c885e569ab94"},
  "plugin": {"id":"omp-billion-context","version":"0.6.4","library":"plugin/omp-billion-context-v0.6.4.dll","sha256":"831dc886fc4ab10f277903f3c8e0486b64c7f682aaed89014760cc0260df9772"},
  "node": {"version":"24.22.3"}
}
```

`receipt-reference.json` contains the provider arrivals and client responses for the short and long conversations. The short control requests no private tool. In the long conversation the receiver proposes the same old exchanges, using the message references each implementation actually exposed. An offer, a fold result, a resend within the turn and a saved summary on the next turn are different observations. Wire bytes include tools; fixture usage is synthetic and is not a provider cache measurement or a claim about paid quota. A measured difference between arms is a baseline result, not a claim of parity.

## Standalone behavior reference

The reference for fold payback is [billion-context v0.1.217, cache-report.ts](https://github.com/ranxianglei/billion-context/blob/v0.1.217/kernel/src/cache-report.ts), not the CPA smoke test. The CPA adapter uses `decomposeSample` and `computeFoldEconomics` from the shipped kernel. Their decomposition and break-even formulas match the reference. The older kernel’s `paidBack` uses the interval until the next fold, so the adapter compares the reference threshold with successful working requests that actually carried the saved summary. `test/kernel.mjs` pins the reference trace and the store/restart behavior. For a differential run, pipe `git -C <standalone-checkout> show v0.1.217:kernel/src/cache-report.ts` to `node scripts/check-payback.mjs` after `npm ci`. The runner verifies the reference source digest before executing it. This is reporting only; it does not change routing, fold timing or provider calls.

Overview and Session show the most recent accepted fold operation. A batch uses the sum of the removed tokens and rendered summary sizes and the earliest summary position in the projected messages (an estimate, not a provider cache key). The first paired sample can claim a cold re-read; subsequent cold samples are claimed for up to four observations, stopping at 85% cache reads, as in standalone. The estimate uses the kernel reference profile (write 1, read 0.1, output 4), not route-specific prices or subscription quota. It excludes a separate summarizer’s input. No other branch, failed request or auxiliary call advances the verdict. Missing pre-fold usage, gaps during refill or overlapping cold windows yield insufficient measurements. Old files do not acquire invented history. This slice does not reproduce standalone’s full session-wide ledger, model-price lookup, wire-prefix forensics or per-block verdicts in a multi-range batch.
