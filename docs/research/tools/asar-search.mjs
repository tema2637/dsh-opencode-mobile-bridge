// Read-only ASAR-aware helper. Run with the installed Electron as Node:
//   $env:ELECTRON_RUN_AS_NODE='1'; & $env:DSH_NODE_EXECUTABLE <this> list <dir> [prefix]
//   $env:ELECTRON_RUN_AS_NODE='1'; & $env:DSH_NODE_EXECUTABLE <this> find <dir> <regex> [maxBytes] [exts]
// Directory names in the ASAR are read with fs; nothing is extracted or modified.
import fs from 'node:fs'
import path from 'node:path'

const [mode, target, ...rest] = process.argv.slice(2)
if (!mode || !target) throw new Error('usage: list <dir> [prefix] | find <dir> <regex> [maxBytes] [exts]')

if (mode === 'list') {
  const prefix = rest[0] ?? ''
  for (const entry of fs.readdirSync(target, { withFileTypes: true }).slice(0, 500)) {
    const name = entry.name
    if (!name.startsWith(prefix)) continue
    console.log((entry.isDirectory() ? 'd ' : 'f ') + name)
  }
} else if (mode === 'find') {
  const re = new RegExp(rest[0], 'i')
  const maxBytes = Number(rest[1] ?? 2_000_000)
  const exts = rest[2] ? new Set(rest[2].split(',')) : null
  let files = 0, hits = 0
  const stack = [target]
  while (stack.length) {
    const dir = stack.pop()
    let entries
    try { entries = fs.readdirSync(dir, { withFileTypes: true }) } catch { continue }
    for (const entry of entries) {
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) { stack.push(full); continue }
      if (entry.name.endsWith('.map')) continue
      if (exts && !exts.has(path.extname(entry.name))) continue
      let st
      try { st = fs.statSync(full) } catch { continue }
      if (st.size > maxBytes) continue
      files++
      let text
      try { text = fs.readFileSync(full, 'utf8') } catch { continue }
      const lines = text.split(/\r?\n/)
      let fileHits = 0
      for (let i = 0; i < lines.length; i++) {
        if (!re.test(lines[i])) continue
        if (fileHits === 0) console.log('\n' + full)
        fileHits++; hits++
        console.log(`${i + 1}: ${lines[i].slice(0, 220)}`)
        if (fileHits >= 25) { console.log('  ...more matches in this file omitted'); break }
      }
    }
  }
  console.log(`\n# scanned ${files} files; ${hits} matching lines`)
} else {
  throw new Error('unknown mode: ' + mode)
}
