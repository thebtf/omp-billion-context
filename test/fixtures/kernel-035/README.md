# test/fixtures/kernel-035

`archive/kernel-v1/` is a durable session directory written by the previous
release's own worker, not by the candidate.

- producer: `omp-billion-context` tag `v0.6.4`, commit
  `d870d2e71357111422b2b3aee60baa5fc4227f07`. All nine `kernel/*.mjs` were
  taken verbatim from that tag; `test/kernel-version.mjs` pins each file's
  SHA-256, so the legacy arm cannot pass by running today's worker against an
  old kernel.
- kernel: `acp-kernel` `0.0.101`, the dependency `v0.6.4` pins
  (`sha512-zKqi1mW+oTcpSY79lKkQXdz9AXFrmRj7JL6Mfpuo6JXM0WqRebXHBkQUZz9VGGi1SsOOjK0D9NghZ1/mIakdAA==`,
  `sha256:368e01dca1b29964864647c04fe00b481cb26095e14911193511c1ce4c928701`).
- session `4444…44`, 13 messages, one tier-1 fold `b1` covering the three
  assistant/tool turns at refs `m00002`–`m00004`, `tokensSaved` 1680.
- conversation: synthetic only. Three `read` tool exchanges with text turns
  between them, and the last user instruction is kept verbatim by the worker's
  protected tail. No model, network or user profile is involved.

`archive/…/4444…44.session` is `sha256 302fcfdbe6d16c85c71caf4d96e435884f7a50f4d70ff7fa646d7dc2d5a10dbf`.
The file is a JSON header line, `\n`, then the record body, exactly as
`kernel/store.mjs` writes it.

`.gitattributes` marks `*.session` as `-text` so a Windows checkout with
`core.autocrlf` cannot translate its line endings and break the pinned digest.
Verify with `git check-attr text -- <the .session file>`; it must report `unset`.

## Running the differential stand

```sh
BILI_REFERENCE_KERNEL=<independent 0.0.216 build from the pinned source> \
BILI_LEGACY_RUNTIME=<v0.6.4 runtime: kernel/ + node_modules/acp-kernel 0.0.101> \
node test/kernel-version.mjs
```

`BILI_REFERENCE_KERNEL` must carry `dist/index.js`, `dist/wire/index.js` and
`dist/provenance.json` naming source tree `cdcb66d44fedfad160dcfdbd3b54e2aed1833f13`
(the `kernel/src` tree at standalone commit `459b5d23a5463f280e423ca6139c651b0b2a5430`).
The candidate is whatever `node_modules` resolves. The three paths must be three
different directories; the stand refuses to compare an artifact to itself.

To rebuild the fixture, run the `v0.6.4` worker with `acp-kernel@0.0.101`
against the same synthetic conversation. The fixture is committed so the check
never depends on a live install of the old release.
