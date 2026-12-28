# Third-party notices

This project's own code and documentation are released under the MIT License
in [LICENSE](LICENSE). The following third-party components are included:

- **qrcode 1.5.4** — QR encoder core under `vendor/qrcode/lib/core`, copied
  without modification. MIT License; see
  [vendor/qrcode/LICENSE](vendor/qrcode/LICENSE) and the source headers.
- **dijkstrajs 1.0.3** — vendored under
  `vendor/qrcode/node_modules/dijkstrajs` for the QR encoder. MIT License; see
  [dijkstrajs/LICENSE.md](vendor/qrcode/node_modules/dijkstrajs/LICENSE.md).
- **OpenCode server OpenAPI fixture** — `docs/research/fixtures/opencode-v2.4.2-openapi.json`
  is a copy of `packages/protocol/openapi.json` from
  [anomalyco/opencode](https://github.com/anomalyco/opencode) tag `v2.4.2`,
  commit `fc31a485317970bcf6be7b431a9830aaef875731`. MIT License; see
  [LICENSE-OPENCODE.txt](docs/research/fixtures/LICENSE-OPENCODE.txt).

The optional OpenTunnel helper uses `@opentunnel/client`, which is installed
separately by the user and is not redistributed in this repository.
