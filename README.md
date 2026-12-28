# OpenCode Mobile bridge for DeepSeek Harness

[github.com/tema2637/dsh-opencode-mobile-bridge](https://github.com/tema2637/dsh-opencode-mobile-bridge)

Host-only DSH plugin that exposes DeepSeek Harness sessions through the OpenCode V2 HTTP/SSE contract used by OpenCode Mobile on Android and iOS. It has no npm runtime dependencies and no build step: the QR encoder is vendored with its MIT notices under `vendor/qrcode`.

## Install in DSH

Clone the repository:

```powershell
git clone https://github.com/tema2637/dsh-opencode-mobile-bridge.git
```

The package is a local bundle named `@local/opencode-mobile-bridge`. Install it with Plugin Manager using the absolute path to the cloned directory, or add it through the Plugins page. The bundle inserts the row `opencode-mobile-bridge` with defaults on API port `4096` and loopback pairing page port `4196`.

For a manual local check:

```powershell
node --check index.js
node --test test\bridge.test.js
```

After installation open `http://127.0.0.1:4196/pairing` and scan the QR with OpenCode Mobile. Use `?origin=http://10.0.2.2:4096` for an Android emulator. The page, its one-time code rules, configuration, supported features, and limitations are documented in [docs/DETAIL.md](docs/DETAIL.md).

### Publish through OpenTunnel (optional)

The repository includes a helper that publishes only the API port through a dedicated OpenTunnel HTTPS address. It uses `@opentunnel/client`, which is optional tooling and is not needed by the plugin itself. In a fresh clone, install the SDK first:

```powershell
npm install --no-save --package-lock=false @opentunnel/client effect undici
node scripts\opentunnel-publish.mjs
```

The helper imports `@opentunnel/client` from this project, can reuse a copy installed in the sibling `dsh-remote` project, or accepts `--client-root <directory>`.

It creates or reuses the OpenTunnel profile `opencode-mobile`, prints `https://<id>.opentunnel.xyz`, and stays in the foreground until Ctrl+C. Then open the pairing page on the PC with that origin:

`http://127.0.0.1:4196/pairing?refresh=1&origin=https%3A%2F%2F<id>.opentunnel.xyz`

Forward only API port `4096` through the tunnel; the pairing page on port `4196` must remain loopback-only. The helper is optional tooling and is not loaded by the DSH plugin.

## What is in the box

- `index.js`, `src/bridge.js` — host wiring, HTTP routing, pairing/auth, SSE and DSH event translation.
- `src/wire.js` — pure mapping from DSH sessions and durable logs to OpenCode V2 payloads.
- `src/pairing.js`, `vendor/qrcode` — loopback pairing page and vendored QR matrix encoder.
- `scripts/opentunnel-publish.mjs` — optional helper for publishing the API through a dedicated OpenTunnel.
- `docs/protocol-contract.md` — verified endpoint/event contract and explicit unsupported features.
- `docs/research/` — full Android, iOS, OpenCode server and DSH API research reports used to build the bridge (not needed at runtime and not included in the npm package).
- `test/bridge.test.js` — HTTP/SSE integration tests against a DSH service fake.

## Security notes

The pairing page is loopback-only and protected against cross-site embedding and DNS rebinding by a Host check. The API is available on the LAN because that is how phones reach it; it is plain HTTP and requires Basic auth with username `opencode` and a one-time-issued device token. Tokens live only in memory and are lost when the plugin reloads. Never expose the pairing port. For untrusted networks, put a TLS tunnel in front of the API port only.

## Verification status

- **Fake-DSH integration suite:** 7 tests pass. They cover pairing and auth, catalogs, sessions, prompts and selection, durable history and attachments, live SSE, id reconciliation, replay of the current in-progress live state (not event-log replay), type filters and heartbeat.
- **Installed DSH:** the API was exercised against the real `desktop` profile, including a real model response streamed through `session.execution.succeeded` (the bridge also emitted `session.idle`), matching live and durable message ids, history reads, and the idle `wait` response (`204`).
- **Official Android client:** OpenCode Mobile 0.9.16 (`ai.opencode.mobilecode`) was paired on an emulator, loaded DSH projects, created a session, sent a prompt and displayed the streamed reply. The session was confirmed in the DSH API and durable store (`user`, `assistant`, `idle succeeded`); a previously created test session opened with its history in the client. Pairing used a supported deep link; the rendered QR was not camera-scanned or decoded.
- **OpenTunnel publication:** the optional helper created a dedicated tunnel and the API was exercised through HTTPS: an anonymous request returned `401`, pairing with a one-time code issued through the tunnel succeeded, and authenticated `/api/info`, `/api/project` and session listing returned `200`. The mobile client was not exercised through this tunnel; its live verification used the local/emulator path above.
- **iOS:** source-level analysis only; no runtime iOS client was available.

The endpoint, event, mapping, limitation, and verification details are in [docs/protocol-contract.md](docs/protocol-contract.md). The reports in `docs/research/` are static analyses of pinned source snapshots, not runtime captures.

## License

MIT © tema2637. See [LICENSE](LICENSE) for the full text and [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) for bundled third-party components.
