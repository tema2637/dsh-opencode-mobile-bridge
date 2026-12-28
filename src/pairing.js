/**
 * Local pairing page: a loopback-only HTML view with a QR code, the current
 * one-time pairing code and the direct links understood by OpenCode Mobile.
 *
 * The QR encoder is vendored under vendor/qrcode (MIT); this module renders
 * the matrix itself so the plugin needs no runtime dependencies.
 */

import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const QRCode = require('../vendor/qrcode/lib/core/qrcode.js')

export function isLoopbackOrigin(origin) {
  try {
    const host = new URL(origin).hostname.toLowerCase()
    return host === 'localhost' || host === '::1' || host === '[::1]' || /^127(?:\.\d{1,3}){3}$/.test(host)
  } catch {
    return false
  }
}

/** Normalize a user-supplied absolute http(s) origin, dropping any path. */
export function normalizeOrigin(value) {
  if (typeof value !== 'string') return null
  const text = value.trim()
  if (text.length === 0) return null
  try {
    const url = new URL(text)
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null
    if (url.username || url.password) return null
    return url.origin
  } catch {
    return null
  }
}

/** Payload for the QR. Both clients accept this JSON object form. */
export function pairingQrPayload({ code, urls, name }) {
  return JSON.stringify({ code, urls, name })
}

export function directPairingUrl(origin, code) {
  return `${origin}/auth/connect/${encodeURIComponent(code)}`
}

export function appPairingUrl(origin, code) {
  const query = new URLSearchParams({ url: origin, code })
  return `opencode://pair?${query.toString()}`
}

export function renderQrSvg(text, options = {}) {
  let qr
  try {
    qr = QRCode.create(text, { errorCorrectionLevel: options.errorCorrectionLevel ?? 'M' })
  } catch {
    return null
  }
  const size = qr.modules.size
  const data = qr.modules.data
  const margin = options.margin ?? 4
  const extent = size + margin * 2
  let path = ''
  for (let row = 0; row < size; row += 1) {
    for (let col = 0; col < size; col += 1) {
      if (data[row * size + col]) {
        path += `M${col + margin} ${row + margin}h1v1h-1z`
      }
    }
  }
  return [
    `<svg class="qr" xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${extent} ${extent}" role="img" aria-label="QR-код для подключения OpenCode Mobile" shape-rendering="crispEdges">`,
    `<rect width="${extent}" height="${extent}" fill="#ffffff"/>`,
    `<path d="${path}" fill="#0b1220"/>`,
    '</svg>',
  ].join('')
}

function escapeHtml(value) {
  return String(value)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;')
}

const PAGE_CSS = `
:root { color-scheme: dark; --bg:#08111f; --panel:#101d31; --panel2:#0c1728; --line:#263852; --text:#e9f1fb; --muted:#9bb0ca; --accent:#5eead4; --warn:#fbbf24; }
* { box-sizing: border-box; }
html, body { margin:0; min-height:100%; }
body { background:radial-gradient(1100px 520px at 15% -10%, #16355b 0%, transparent 60%), var(--bg); color:var(--text); font-family:"Segoe UI", system-ui, -apple-system, sans-serif; line-height:1.5; }
.wrap { max-width:980px; margin:0 auto; padding:32px 20px 48px; }
.eyebrow { margin:0 0 6px; color:var(--accent); font-size:12px; letter-spacing:.14em; text-transform:uppercase; font-weight:700; }
h1 { margin:0; font-size:clamp(26px, 4vw, 38px); letter-spacing:-.02em; }
.lede { margin:10px 0 24px; color:var(--muted); max-width:70ch; }
.grid { display:grid; grid-template-columns:minmax(250px, 310px) minmax(0, 1fr); gap:18px; align-items:start; }
@media (max-width: 760px) { .grid { grid-template-columns:1fr; } .wrap { padding-top:22px; } }
.card { background:linear-gradient(180deg, rgba(19,35,57,.96), rgba(12,23,40,.96)); border:1px solid var(--line); border-radius:16px; padding:20px; box-shadow:0 18px 44px rgba(0,0,0,.28); }
.qr-card { display:flex; flex-direction:column; align-items:center; gap:12px; }
.qr-frame { background:#fff; border-radius:14px; padding:12px; width:100%; max-width:284px; box-shadow:0 10px 26px rgba(0,0,0,.35); }
.qr { display:block; width:100%; height:auto; }
.qr-caption { color:var(--muted); font-size:12px; text-align:center; }
.label { margin:0 0 6px; color:var(--muted); font-size:11px; letter-spacing:.12em; text-transform:uppercase; font-weight:700; }
.code { display:block; padding:12px 14px; border:1px dashed #3a506f; border-radius:10px; background:#071120; color:#f8fafc; font-family:Consolas, "Cascadia Mono", monospace; font-size:16px; overflow-wrap:anywhere; user-select:all; }
.expiry { color:var(--warn); margin:9px 0 0; font-size:13px; }
.section { margin-top:18px; }
.section h2 { font-size:15px; margin:0 0 10px; }
.note { color:var(--muted); font-size:13px; margin:8px 0 0; }
.warning { border-left:3px solid var(--warn); padding:8px 12px; background:rgba(251,191,36,.07); border-radius:0 8px 8px 0; color:#f7dfa6; font-size:13px; margin-top:12px; }
.origin { padding:11px 12px; border:1px solid var(--line); border-radius:10px; background:var(--panel2); margin-top:8px; }
.origin-head { display:flex; gap:8px; align-items:center; flex-wrap:wrap; margin-bottom:5px; font-size:12px; color:var(--muted); }
.badge { border:1px solid #31506f; border-radius:999px; padding:1px 8px; color:#b9d4ef; font-size:11px; }
.badge.warn { border-color:#72591d; color:#f7dfa6; }
.url { margin:0; font-family:Consolas, "Cascadia Mono", monospace; font-size:12.5px; overflow-wrap:anywhere; color:#dbeafe; user-select:all; white-space:pre-wrap; }
details { margin-top:9px; color:var(--muted); font-size:12px; }
summary { cursor:pointer; }
details pre { background:#071120; border:1px solid var(--line); border-radius:8px; padding:9px 10px; overflow:auto; color:#dbeafe; font-size:11.5px; margin:8px 0 0; user-select:all; }
.actions { display:flex; flex-wrap:wrap; gap:10px; margin-top:20px; align-items:center; }
.button { display:inline-block; text-decoration:none; color:#04231f; background:var(--accent); padding:9px 15px; border-radius:10px; font-weight:700; font-size:13px; }
.button.secondary { background:transparent; color:var(--text); border:1px solid var(--line); }
.footer { margin-top:22px; color:#7f93ad; font-size:12px; }
a { color:#99f6e4; }
.kv { display:grid; grid-template-columns:auto minmax(0,1fr); gap:6px 14px; font-size:13px; margin:0; }
.kv dt { color:var(--muted); }
.kv dd { margin:0; overflow-wrap:anywhere; }
`

export function renderPairingPage({ name, code, expiresAt, origins, refreshHref, expired = false, override = null }) {
  const safeName = escapeHtml(name)
  const safeCode = escapeHtml(code)
  const qrText = pairingQrPayload({ code, urls: origins, name })
  const qr = renderQrSvg(qrText)
  const onlyLoopback = origins.length > 0 && origins.every(isLoopbackOrigin)
  const hasLoopback = origins.some(isLoopbackOrigin)
  const nonLoopback = origins.some(origin => !isLoopbackOrigin(origin))
  const expiryText = new Date(expiresAt).toLocaleString('ru-RU')

  const originBlocks = origins.map((origin, index) => {
    const direct = directPairingUrl(origin, code)
    const app = appPairingUrl(origin, code)
    const local = isLoopbackOrigin(origin)
    return [
      '<div class="origin">',
      `<div class="origin-head"><span>Адрес ${index + 1}</span>${local ? '<span class="badge warn">только этот компьютер</span>' : '<span class="badge">сеть / туннель</span>'}</div>`,
      `<p class="url">${escapeHtml(direct)}</p>`,
      `<details><summary>Deep link для приложения</summary><pre>${escapeHtml(app)}</pre></details>`,
      '</div>',
    ].join('')
  }).join('')

  const warning = onlyLoopback
    ? '<div class="warning">Сервер слушает только loopback-адрес. Телефон не сможет подключиться к этим ссылкам. Укажите <code>host: 0.0.0.0</code> в конфигурации плагина или задайте <code>publicUrl</code> / адрес туннеля.</div>'
    : hasLoopback && nonLoopback
      ? '<div class="warning">В списке есть локальные адреса. Они подходят только для этого компьютера; для телефона используйте сетевой адрес или туннель.</div>'
      : ''

  const overrideNote = override
    ? `<div class="warning">Адреса переопределены параметром страницы <code>origin</code>: <code>${escapeHtml(override)}</code>. Используется только для локальной отладки.</div>`
    : ''

  return `<!doctype html>
<html lang="ru">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex,nofollow">
<title>OpenCode Mobile — подключение к DSH</title>
<style>${PAGE_CSS}</style>
</head>
<body>
<main class="wrap">
  <p class="eyebrow">DSH · OpenCode Mobile bridge</p>
  <h1>Подключение телефона</h1>
  <p class="lede">Отсканируйте QR-код в приложении OpenCode Mobile. Код одноразовый: после успешного подключения эта ссылка больше не сработает, а страницу нужно будет открыть заново для нового кода.</p>
  <div class="grid">
    <section class="card qr-card" aria-label="QR-код">
      <div class="qr-frame">${qr ?? '<p>QR-код недоступен</p>'}</div>
      <div class="qr-caption">QR содержит адреса сервера и одноразовый код</div>
    </section>
    <section class="card">
      <p class="label">Сервер</p>
      <dl class="kv">
        <dt>Имя</dt><dd>${safeName}</dd>
        <dt>Подключение</dt><dd>OpenCode Mobile для Android и iOS</dd>
        <dt>Протокол</dt><dd>OpenCode V2 · HTTP/SSE</dd>
      </dl>
      <div class="section">
        <p class="label">Одноразовый код</p>
        <code class="code">${safeCode}</code>
        <p class="expiry">Действует до ${escapeHtml(expiryText)}${expired ? ' · срок истёк' : ''}</p>
      </div>
      ${warning}
      ${overrideNote}
      <div class="section">
        <h2>Ссылки для ручного ввода</h2>
        <p class="note">Не открывайте их в обычном браузере: каждое обращение погашает код и выдаёт токен. Ссылки предназначены для приложения или для вставки в него.</p>
        ${originBlocks}
      </div>
      <div class="actions">
        <a class="button" href="${escapeHtml(refreshHref)}">Новый код</a>
        <a class="button secondary" href="/pairing">Обновить страницу</a>
      </div>
    </section>
  </div>
  <p class="footer">Эта страница доступна только через loopback (127.0.0.1). Не пробрасывайте её через публичный туннель: она показывает одноразовый код. API-порт и страница спаривания работают на разных портах.</p>
</main>
</body>
</html>`
}
