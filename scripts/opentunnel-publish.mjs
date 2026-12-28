#!/usr/bin/env node
/**
 * Publish the OpenCode mobile bridge API through a dedicated OpenTunnel.
 *
 * The SDK is optional tooling: the plugin itself has no npm runtime
 * dependencies. The helper imports @opentunnel/client from this project. It
 * can also reuse a copy from the sibling dsh-remote project or from the
 * directory passed with --client-root.
 */

import fs from 'node:fs'
import path from 'node:path'
import { createRequire } from 'node:module'
import { fileURLToPath, pathToFileURL } from 'node:url'

const scriptDirectory = path.dirname(fileURLToPath(import.meta.url))

function parseArguments(argv) {
  const options = {
    profile: process.env.OPENTUNNEL_PROFILE || 'opencode-mobile',
    route: '@',
    target: process.env.OPENTUNNEL_TARGET || '127.0.0.1:4096',
    clientRoot: process.env.OPENTUNNEL_CLIENT_ROOT || '',
  }

  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index]
    const value = argv[index + 1]
    if (argument === '--profile' && value) {
      options.profile = value
      index += 1
    } else if (argument === '--route' && value) {
      options.route = value
      index += 1
    } else if (argument === '--target' && value) {
      options.target = value
      index += 1
    } else if (argument === '--client-root' && value) {
      options.clientRoot = value
      index += 1
    } else if (argument === '--help' || argument === '-h') {
      printHelp()
      process.exit(0)
    } else {
      throw new Error(`Неизвестный аргумент: ${argument}`)
    }
  }

  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(options.profile)) {
    throw new Error('Недопустимое имя профиля OpenTunnel')
  }
  if (!/^(?:@|[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)$/.test(options.route)) {
    throw new Error('Недопустимое имя маршрута OpenTunnel')
  }
  if (!/^(?:\[[0-9a-fA-F:]+\]|[A-Za-z0-9.-]+):\d{1,5}$/.test(options.target)) {
    throw new Error('Цель должна быть в формате host:port, например 127.0.0.1:4096')
  }

  return options
}

function printHelp() {
  console.log([
    'Публикация API моста через отдельный туннель OpenTunnel.',
    '',
    'Использование: node scripts/opentunnel-publish.mjs [параметры]',
    '',
    '  --profile <имя>    Профиль/identity OpenTunnel (по умолчанию opencode-mobile).',
    '  --route <имя>      Поддомен туннеля; @ — корневой адрес (по умолчанию @).',
    '  --target <host:port> Куда проксировать запросы (по умолчанию 127.0.0.1:4096).',
    '  --client-root <путь> Каталог, где установлен @opentunnel/client.',
    '',
    'Identity и закрытый ключ хранятся в стандартном хранилище OpenTunnel SDK:',
    '  ~/.local/share/opentunnel/<profile>/',
    'Не пересылайте содержимое этого каталога. Публичный URL печатается в stdout.',
  ].join('\n'))
}

async function loadSdk(options) {
  try {
    return await import('@opentunnel/client')
  } catch (error) {
    if (error?.code !== 'ERR_MODULE_NOT_FOUND') throw error
  }

  const roots = [
    options.clientRoot,
    path.resolve(scriptDirectory, '../../dsh-remote'),
  ].filter(Boolean)

  for (const root of roots) {
    const packageJson = path.join(root, 'package.json')
    if (!fs.existsSync(packageJson)) continue
    try {
      const requireFromRoot = createRequire(packageJson)
      const entry = requireFromRoot.resolve('@opentunnel/client')
      return await import(pathToFileURL(entry).href)
    } catch {
      // Try the next known location.
    }
  }

  throw new Error(
    'Не найден @opentunnel/client. Установите его (npm install @opentunnel/client effect undici) ' +
    'или укажите каталог-владелец пакета через --client-root.',
  )
}

async function main() {
  const options = parseArguments(process.argv.slice(2))
  const sdk = await loadSdk(options)
  const { create } = sdk

  const client = create()
  let connection
  let stopping = false

  const shutdown = async () => {
    if (stopping) return
    stopping = true
    console.log('Закрываю туннель…')
    try {
      await connection?.close()
    } catch (error) {
      console.error(`Ошибка закрытия соединения: ${error?.message || error}`)
    }
    try {
      await client.dispose()
    } catch (error) {
      console.error(`Ошибка освобождения SDK: ${error?.message || error}`)
    }
    process.exit(0)
  }

  process.on('SIGINT', () => { void shutdown() })
  process.on('SIGTERM', () => { void shutdown() })

  let identity
  try {
    console.log(`Готовлю identity OpenTunnel «${options.profile}»…`)
    identity = await client.tunnel.ensure({ profile: options.profile })
  } catch (error) {
    await client.dispose().catch(() => {})
    throw error
  }

  console.log(`Туннель: ${identity.hostname} (профиль ${options.profile})`)

  connection = await client.tunnel.connect({
    profile: options.profile,
    routes: { [options.route]: options.target },
    onRouteConflict: 'retry',
    onEvent(event) {
      const type = event?.type
      if (type === 'connected') console.log('Туннель подключён.')
      else if (type === 'disconnected') console.log('Соединение с туннелем потеряно.')
      else if (type === 'reconnecting') console.log('Переподключаюсь к туннелю…')
      else if (type === 'route-conflict') console.log('Маршрут занят, повторяю попытку…')
      else if (type === 'certificate-renewed') console.log('Сертификат туннеля обновлён.')
    },
  })

  const url = connection.urls?.[options.route]
  if (!url) {
    await shutdown()
    throw new Error('OpenTunnel не вернул публичный URL маршрута')
  }

  console.log(`Публичный URL: ${url}`)
  console.log(`Локальная цель: ${options.target}`)
  console.log('Оставьте процесс запущенным. Остановка: Ctrl+C.')

  await connection.closed
  if (!stopping) {
    await client.dispose().catch(() => {})
    throw new Error('Соединение с туннелем закрылось')
  }
}

main().catch((error) => {
  console.error(`Ошибка: ${error?.message || error}`)
  process.exitCode = 1
})
