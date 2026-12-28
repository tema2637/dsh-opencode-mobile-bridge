# Vendored QR encoder

This directory contains the QR core from `qrcode` 1.5.4 (MIT), copied without modifications:

- `lib/core/*.js`
- `LICENSE` (the upstream project license)

`segments.js` imports `dijkstrajs`. Version 1.0.3 (MIT) is vendored unmodified under `node_modules/dijkstrajs` together with its license and manifest so the encoder resolves without any installed npm dependency.

The plugin uses only `QRCode.create(text, options)`. It builds the SVG matrix itself in `src/pairing.js`. The upstream project and the QR Code trademark notice are retained in `LICENSE` and the source headers.
