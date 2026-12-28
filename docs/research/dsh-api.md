# DSH Host API: исследование для OpenCode-моста

> Статус: исследование установленной сборки. Профиль, плагины и сессии не
> изменялись, тестовый плагин не устанавливался. Отчёт описывает контракты
> Host API DSH, пригодные для отдельного OpenCode-совместимого транспорта.

Объект исследования:

| Что | Значение |
| --- | --- |
| DSH | `0.4.0-rc.1`; подтверждено `getVersion` активного Host и `@deepseek-ai/dsh/package.json:4` |
| Установка | `%LOCALAPPDATA%\Programs\DeepSeek Harness\resources\app.asar\dsh` |
| Профиль | `desktop`, `http://127.0.0.1:46793` |
| Изученные образцы | `tg-channel/index.js` (Host-only HTTP/SSE), `dsh-remote` (внешний туннель и получение launch URL) |
| Пакеты | `@deepseek-ai/dsh-*` внутри установленного ASAR; ниже пути пакетов даны относительно `node_modules/@deepseek-ai/` |

Это внутренний Host API конкретной версии. Методы и типы могут меняться
между релизами DSH; перед обновлением моста нужна повторная сверка контрактов.

## Короткие выводы

1. Плагин моста должен быть **Host-only Cordis-плагином**. Он получает
   `ctx.sessionController`, `ctx.sessionQuery`, `ctx.modelController`,
   `ctx.agentPresets` и другие сервисы в том же процессе, что и DSH.
   Отдельного публичного OpenCode-сервера внутри DSH нет.
2. Жизненный цикл сессии: `sessionController.create` → `prompt` →
   `state`/`wait`/`events` → `cancel`. `prompt` возвращает только
   `{ accepted: true }`, то есть факт постановки в inbox, а не завершение хода.
3. `sessionController.list({}, signal)` возвращает `{ items: SessionSummary[] }`
   и **не фильтрует архив**. Для полного логического корпуса и чтения истории
   без запуска Agent есть `sessionQuery.listSessions` и
   `sessionQuery.readSession`. Архивные id лежат в
   `workspaceRegistry.archivedSessionIds`.
4. Каталог моделей: **`ctx.modelController.catalog()`**, а не
   `sessionController.modelCatalog()`. Вызов последнего есть в
   `tg-channel/index.js:743,759`, но в установленном `sessionController` такого
   метода нет: образец в этой части устарел.
5. Агенты-пресеты: `ctx.agentPresets.list()` и
   `ctx.agentPresets.remoteExportList()`; выбор пресета при создании сессии
   передаётся через `sessionController.create({ agentPreset })`.
6. Live-текст приходит через событие `agent/assistant-stream` кадрами
   `start/chunk/end`; `chunk.chunk` имеет тип `StreamChunk` с
   `text-delta`, `reasoning-delta`, `tool-call-delta`. Итоговая правда —
   durable-события `session/event`, прежде всего `assistant/message`.
7. Для внешнего API можно либо поднять **собственный `node:http`** на
   loopback (так делает `tg-channel`), либо смонтировать маршруты на
   `ctx.webServer`. Собственный сервер не получает DSH-аутентификацию и
   автоматически не проксируется туннелем `dsh-remote`; `webServer` получает
   и то и другое, но требует разобраться с DSH-авторизацией маршрута.
8. Host-сервиса туннеля нет. `ctx.remoteAccess` — это реестр политик доступа, а
   не туннель. Публикацию даёт внешний helper (в образце — OpenTunnel SDK),
   запущенный отдельно от DSH.
9. Секреты нельзя класть в `cordis.patch.yml` или `process.env`; штатное место —
   записи `ctx.credentials`. Ссылка входа DSH содержит owner-токен и не должна
   выдаваться как pairing-ссылка OpenCode-клиента.

---

## 1. Host-only плагин

### 1.1 Манифест и подключение

Минимальный bundle:

```json
{
  "name": "@local/opencode-mobile-bridge",
  "version": "1.0.0",
  "private": true,
  "type": "module",
  "exports": { ".": "./index.js" },
  "dsh": { "bundle": { "patch": "./cordis.patch.yml" } }
}
```

```yaml
# cordis.patch.yml
- insert:
    - id: opencode-mobile-bridge
      name: '@local/opencode-mobile-bridge'
      config: {}
```

Форма экспорта — одна из двух, не гибрид:

- `export function apply(ctx, config) {}`, при необходимости
  `export const inject = [...]` и `export const Config`;
- default-export класса-сервиса.

`inject` должен перечислять только реально используемые сервисы. Для
необязательного сервиса используйте `ctx.get('name')` или
`ctx.inject([...], ...)`, но не объявляйте меняющийся сервис необязательным
вслепую. Установленный набор сервисов проверяется через runtime
`Service.listService`; ниже методы приведены по runtime-контрактам и исходникам.

Регистрации принадлежат контексту: используйте `ctx.effect(() => dispose)` и
`ctx.on(...)`, а не глобальные коллекции без очистки. При выгрузке плагина DSH
удалит зарегистрированное на его контексте. Для agent-scoped событий, которые
нужно слушать для всех Agent, используйте `{ global: true }`.

Host-only плагин не имеет доступа к React, слотам и Client API. Его среда —
Node.js in-process, вне песочницы workspace; `process.env` и файловая система
доступны, но это не должно становиться каналом утечки секретов.

Штатная установка локального bundle выполняется через **Plugins → Add plugin**
или `plugin_manager` действием `install_bundle` с абсолютным путём к папке.
Не редактируйте вручную `package.json`/`cordis.patch.yml` профиля и не
запускайте pnpm в каталоге профиля: эти операции выполняет Plugin Manager.
Изменение включённого bundle применяется по правилам композиции профиля (HMR
включается настройкой YAML); нельзя считать правку кода живой без проверки
загрузки и перезагрузки плагина.

### 1.2 Зависимости

Минимальный мост обходится stdlib: `node:http`, `node:crypto`, `node:fs`.
Пакеты DSH резолвятся из установки, внешние зависимости bundle нужно объявить
в `dependencies` пакета, чтобы Plugin Manager установил их в профиль. Для
WebSocket понадобится `ws`, объявленный явно; наличие `ws` транзитивно в
профиле не является контрактом. Тянуть SDK OpenCode ради собственного
эндпоинта не требуется.

---

## 2. Карта сервисов

Проверенные имена сервисов Host (не все нужны мосту):

| Область | Сервисы |
| --- | --- |
| Сессии | `sessionController`, `sessionQuery`, `sessionPersistence`, `sessionProjections`, `sessionStatus`, `sessionTitle`, `sessions` |
| Workspace | `workspaceRegistry`, `workspaceController` |
| Агенты | `agents`, `agentLoop`, `agentDefaultModel`, `agentPresets` |
| Модели | `modelController`, `llm` |
| Разрешения и вопросы | `permissionPresets`, `approval`, `userQuestions` |
| Вложения | `attachments`, `fileUploads` |
| Транспорт и публикация | `webServer`, `webApp`, `remoteAccess` |
| Инфраструктура | `credentials`, `configEditor`, `settings`, `settingsController`, `storage`, `storageDomain`, `tools`, `web` |

Для моста наиболее важны первые пять групп. Наличие сервиса не означает, что
все его методы подходят для внешнего API: часть методов является внутренними
Remote-операциями, требующими Context/Peer.

---

## 3. Сессии: `ctx.sessionController`

Пакет: `dsh-api-session-controller`. Основные сигнатуры установленной версии
(исходник `src/index.ts`, типы `src/types.ts`):

```ts
resolveAgent(sessionId: SessionId): Promise<ApiSessionAgentResult>
list(_request: SessionListRequest, signal: AbortSignal): Promise<SessionListValue>
create(request: SessionCreateRequest): Promise<SessionCreateValue>
selectModel(request: SessionSelectModelRequest): Promise<SessionSelectModelValue>
rename(request: SessionRenameRequest): Promise<SessionRenameValue>
fork(request: SessionForkRequest): Promise</* см. контракт fork */>
forkSession(sessionId: SessionId, plan: /* см. контракт */): Promise</* ... */>

prompt(request: SessionPromptRequest, signal: AbortSignal): Promise<SessionPromptValue>
cancel(request: SessionCancelRequest): SessionCancelValue

events(request: SessionPageRequest, signal: AbortSignal): Promise<SessionEventsPage>
observeEvent(request: SessionObserveEventRequest, signal: AbortSignal): AsyncIterable<SessionEventFrame>
follow(request: SessionFollowRequest, signal: AbortSignal): AsyncIterable<SessionFollowFrame>

state(request: SessionStateRequest, signal: AbortSignal): Promise<SessionState>
observeState(request: SessionStateRequest, signal: AbortSignal): AsyncIterable<SessionState>
wait(request: SessionWaitRequest, signal: AbortSignal): Promise<SessionWaitValue>

projections(request: SessionProjectionsRequest, signal: AbortSignal): Promise<SessionProjectionsValue>
observeProjections(/* request/address и signal; сигнатуру сверить */): AsyncIterable<SessionProjectionFrame>
control(signal: AbortSignal): AsyncIterable<SessionControlFrame>

attachment(request: SessionAttachmentRequest): Promise<SessionAttachmentValue>
updateQueue(request: SessionUpdateQueueRequest): Promise<SessionUpdateQueueValue>
resumeQueue(request: SessionResumeQueueRequest): Promise<SessionResumeQueueValue>
```

`list` в runtime требует второй аргумент `signal`, хотя `tg-channel` вызывает
`list({})` без него. В новом коде передавайте настоящий `AbortSignal`.

### 3.1 `list` и форма строки

```ts
interface SessionListRequest { readonly cursor?: string }
interface SessionListValue { readonly items: readonly SessionSummary[] }

interface SessionSummary {
  readonly agentAvailable: boolean
  readonly formatStatus?: 'current' | 'migration-required'
  readonly sessionId: SessionId
  readonly updatedAt: number
  readonly running: boolean
  readonly blank: boolean
  readonly parentSessionId?: SessionId
  readonly origin?: SessionOrigin
  readonly cwd?: string
  readonly projections?: SessionProjectionHints
}
```

`list` читает список без резюма Agent и дополнительно фильтрует строки через
`remoteAccess.allows`. Он **не исключает архивные сессии**; проверка архива
делается отдельно (см. 3.7). Порядок строк — по активности.

Для OpenCode-сессии достаточно хранить `sessionId`, `cwd`, `updatedAt`,
`parentSessionId` и вычислять `busy`: `running === true` либо
`SessionState.running`. `agentAvailable === false` означает отсутствие живого
Agent в данный момент, а не удалённую сессию: история может оставаться на
диске. `blank` полезен, чтобы не показывать пустую заготовку как полноценный
диалог.

### 3.2 Создание сессии

```ts
interface SessionCreateRequest {
  readonly workspaceId?: WorkspaceId // XOR с cwd
  readonly cwd?: string
  readonly sessionId?: SessionId // имя/переиспользование blank-сессии
  readonly agentPreset?: string
}

interface SessionCreateValue {
  readonly sessionId: SessionId
  readonly agentPreset?: string
}
```

- `workspaceId` и `cwd` одновременно запрещены: `gateway/bad-request`,
  «session.create accepts workspaceId or cwd, not both»
  (`src/commands.ts:131-134`).
- Если не задано ни то ни другое, берётся default cwd.
- `sessionId` переиспользуется только если сессия blank, не архивирована и
  принадлежит запрошенному workspace (`src/commands.ts:125-171`). Возвращённый
  id может отличаться от запрошенного.
- `agentPreset` заменяет записанный пресет переиспользуемой сессии; при
  отсутствии берётся configured default.
- `create` не запускает ход и не отправляет сообщение. Первый `prompt` будит
  Agent. Для новой сессии в каталоге проекта используйте `{ cwd }`; для
  привязки к существующему workspace — `{ workspaceId }`, но не оба поля.

### 3.3 Отправка сообщения

```ts
type SessionRequestId = Branded<'session-request-id'>

interface SessionPromptRequest {
  readonly requestId: SessionRequestId
  readonly sessionId: SessionId
  readonly mode: 'queue' | 'steer'
  readonly content: readonly PromptContentPart[]
  readonly clientTimeZone?: string
}

interface SessionPromptValue { readonly accepted: true }

type PromptContentPart =
  | { readonly type: 'text'; readonly text: string }
  | {
      readonly type: 'image'
      readonly mediaType: ImageMediaType
      readonly data: string
      readonly name?: string
    }
  | { readonly type: 'file'; readonly receiptId: Branded<'file-upload-receipt-id'> }
```

- `requestId` генерирует клиент (`crypto.randomUUID()`), Host сохраняет его у
  принятого входа inbox и использует для дедупликации повторов.
- `mode: 'queue'` ставит сообщение в очередь, `'steer'` пытается вмешаться в
  текущую работу.
- Обычный prompt требует непустой текст или вложение. Пустой `content: []` —
  отдельный случай: продолжение подходящей failed-idle сессии
  (`src/types.ts:302-316`).
- Картинка передаётся inline в base64 с `mediaType`; файл — только по
  `receiptId`, полученному предварительным upload в ту же сессию.
- `accepted: true` — это постановка в inbox, а не старт и не завершение хода.
  Дальше ждите durable `turn/start`, `assistant/message`, `turn/end` или
  используйте `wait`.

`clientTimeZone` — необязательная IANA-строка; ошибка даёт
`session/invalid-time-zone`.

### 3.4 Остановка

```ts
interface SessionCancelRequest { readonly sessionId: SessionId }
interface SessionCancelValue { readonly accepted: true }
```

`cancel` возвращает `accepted`, когда отмена передана живому Agent. Это не
гарантия, что работа уже остановлена: ждите durable `turn/end` с
соответствующей причиной или `wait`. Практический паттерн `tg-channel`
(`index.js:721-725`): прочитать `state({ sessionId })` и, если `running`,
вызвать `cancel`. Ответ `accepted` не трактовать как `idle`.

Причины завершения (`TurnEndReason`): `completed`, `aborted`, `blocked`,
`error`, `max-tokens`, `interrupted`, `forked`. Для OpenCode `busy → idle`
нужно делать по `turn/end`, а не по `accepted` от `cancel`.

### 3.5 Состояние и ожидание

```ts
interface SessionStateRequest { readonly sessionId: SessionId }

interface SessionState {
  readonly cursor: number
  readonly active: boolean
  readonly running: boolean
  readonly queue: readonly SessionQueuedItem[] | null
  readonly pendingInput: readonly SessionPendingInput[]
}

interface SessionQueuedItem {
  readonly id: MessageId
  readonly placement: 'queued' | 'steering' | 'context'
  readonly rpcId?: SessionRequestId
  readonly content: readonly JsonValue[]
}

type SessionPendingInput = 'approval' | 'question' | 'other'
```

- `running` подтверждён практикой как признак занятости Agent.
- `queue` содержит ожидающие входы; при отсутствии живого Agent — `null`.
- `pendingInput` сообщает о висящих Remote-запросах одобрения/вопроса. Это
  только классификация, не текст вопроса и не кнопки ответа.
- `active` имеет самостоятельное поле, но его точную семантику в рамках этой
  сверки не проверяли; для `busy` используйте `running`.
- Один лишь `pendingInput` не будит `observeState`; `wait` обновляет состояние
  по своему интервалу.

```ts
interface SessionWaitRequest extends SessionStateRequest {
  readonly timeoutMs?: number // по умолчанию 30 000 мс
  readonly afterSeq?: number
  readonly maxMessages?: number
}

interface SessionWaitOutput {
  readonly records: readonly SessionHistoryRecord[]
  readonly truncated: boolean
}

interface SessionWaitValue {
  readonly reason: 'idle' | 'input-required' | 'timeout'
  readonly state: SessionState
  readonly output: SessionWaitOutput
}
```

`wait` — удобный способ дождаться остановки и получить ограниченное окно
assistant-записей. `reason: 'timeout'` в нормальном возврате означает, что
состояние всё же пришло; отдельная ошибка `session/wait-timeout` возникает,
когда состояние не пришло до дедлайна. Возможен также
`session/observation-ended`.

### 3.6 История и live-follow

```ts
type SessionAddress =
  | { readonly kind: 'session'; readonly sessionId: SessionId }
  | {
      readonly kind: 'subagent'
      readonly parentSessionId: SessionId
      readonly childSessionId: SessionId
      readonly mode: 'one-shot' | 'continuable' | 'unknown'
    }

interface SessionPageRequest {
  readonly address: SessionAddress
  readonly throughSeq?: number
  readonly beforeSeq?: number
  readonly maxMessages?: number
  readonly turnWindow?: { readonly minMessages: number; readonly minTurns: number }
}

interface SessionEventEntry {
  readonly type: 'event'
  readonly event: SessionWireEvent
}

interface SessionWireEvent {
  readonly type: string
  readonly seq: number
  readonly time: number
  readonly data: JsonValue
  readonly ignorable?: true
  readonly sourceEventSeqs?: JsonValue
  readonly surfaceOp?: JsonValue
}
```

`events(request, signal)` возвращает `SessionEventsPage`:
`{ records: SessionEventEntry[], hasMore, cursor }`. Это страница durable-лога,
без запуска Agent. Адрес может быть обычной сессией или subagent-адресом.

```ts
interface SessionFollowRequest {
  readonly address: SessionAddress
  readonly activate?: boolean // просить фоновую активацию; иначе чтение пассивное
  readonly assistantStream?: true // включить process-local live-дельты
  readonly maxMessages?: number
  readonly turnWindow?: { readonly minMessages: number; readonly minTurns: number }
}

type SessionFollowFrame =
  | {
      readonly type: 'snapshot'
      readonly header: SessionWireHeader
      readonly cursor: number
      readonly records: readonly SessionHistoryRecord[]
      readonly hasMore: boolean
      readonly projections: SessionProjectionBaseline
      readonly assistantStream?: SessionAssistantStreamBaseline
    }
  | SessionEventEntry
  | { readonly type: 'assistant-stream'; readonly frame: SessionAssistantStreamFrame }
```

`follow` — управляемый поток: один начальный `snapshot`, затем durable-кадры
`{type:'event', event}` без пропусков и, если запрошен `assistantStream: true`,
cursorless live-кадры ассистента. `activate: true` просит активировать сессию в
фоне; для чисто пассивного чтения его следует опустить. Это не `prompt`: сам по
себе запрос follow не отправляет пользовательский текст.

`observeEvent({ address }, signal)` — более узкая подписка на события без
начального снапшота; её точную форму кадра (аналогичную `SessionEventEntry`)
следует сверить перед использованием. Для новой интеграции `follow` удобнее,
потому что он сам выдаёт согласованный снапшот и курсор.

### 3.7 Список, архив и `sessionQuery`

Пакет `dsh-session-query` — единый live-preferred слой чтения сессий. Его
методы не запускают Agent и не фильтруют по `remoteAccess` (это делает
Remote-обёртка `sessionController`, а не сам in-process сервис).

```ts
listSessions(signal?: AbortSignal): Promise<SessionRecord[]>
readSession(sessionId: SessionId): Promise<SessionLogSnapshot>
observeSession(sessionId: SessionId, options?: SessionObservationOptions): Promise<SessionObservation>
// также фильтры/поиск: filterSessions, searchEvents, searchSessions, trace...
```

```ts
interface SessionRecord {
  readonly header: SessionHeader
  readonly live: boolean
  readonly persisted: boolean
  readonly formatStatus?: 'current' | 'migration-required'
}

interface SessionLogSnapshot {
  readonly session: SessionHeader
  readonly inheritedEventCount: SessionLogOffset
  readonly events: readonly SessionEvent[]
}
```

- `listSessions` — полный логический корпус, детерминированно newest-first,
  клоны записей.
- `readSession` — полная история без активации Agent и без резюма. Это лучший
  read-only путь для первичной загрузки диалога и для фоновой синхронизации.
  Он проверяет совместимость заголовка и replay-валидность; при проблемах
  бросает. Возвращает сырые `SessionEvent[]`, а не обёртки
  `SessionEventEntry`.
- `observeSession` — наблюдение за точной сессией без предварительного
  перечисления persistence.

Архив:

```js
const archived = new Set(ctx.workspaceRegistry.archivedSessionIds)
```

`workspaceRegistry.archivedSessionIds` — getter глобального набора сессий,
скрытых из группировок (`dsh-workspace/src/index.ts:562-570`). Архив не удаляет
`sessionId` из workspace. `SessionSummary` поля архива не содержит, поэтому
для OpenCode нужно самостоятельно объединить вывод `list` с этим множеством.
`sessionController.searchStream` умеет `archived: 'exclude' | 'include' | 'only'`
(по умолчанию `exclude`), но поиск — отдельная операция, а не список.

Workspace-реестр даёт `list(): Workspace[]`, `get(id)`, `create(path, title?)`,
`environments`; Workspace — `id`, `title`, `createdAt`, `updatedAt`,
`sessionIds`, `getSessionHeaders()`, методы attach/detach/title. Для простого
OpenCode-моста достаточно `cwd` и `sessionId`, без обязательного раскладывания
по workspace.

### 3.8 Прочие операции сессии

- `selectModel({ sessionId, provider, model, reasoningEffort? })` возвращает
  `{ selected }`; явно резюмирует сессию для выбора и в фоне сохраняет выбор
  как default. Для OpenCode это переключение модели конкретной сессии.
- `rename({ sessionId, title })` возвращает `{ title, seq }`; заголовок также
  виден через проекцию `title`.
- `updateQueue` / `resumeQueue` меняют/возобновляют ожидающие входы; допустимы
  действия `edit`, `remove` и `steer` (`QueueAction`).
- `fork`/`forkSession` существуют, но их полные формы возврата и сценарии
  миграции в этой сверке не проверялись. Не выдавать их за подтверждённый
  аналог OpenCode revert/fork без отдельного теста.
- `attachment({ sessionId, attachment })` читает durable-картинку и возвращает
  `{ attachment, data(base64) }`.

---

## 4. Модели, пресеты и разрешения

### 4.1 Каталог моделей

Пакет `dsh-api-model-controller`, сервис `ctx.modelController`:

```ts
initializeDefaultModel(): Promise<void>
catalog(): Promise<ModelCatalog>
```

```ts
interface ModelSelection {
  readonly provider: string
  readonly model: string
  readonly reasoningEffort?: string
}

interface ModelCatalog {
  readonly default: ModelSelection
  readonly routableProviders: readonly string[]
  readonly groups: readonly {
    readonly id: string
    readonly name: string
    readonly models: readonly {
      readonly id: string
      readonly name: string
      readonly description?: string
      readonly reasoning?: {
        readonly efforts: readonly { id: string; name: string; description?: string }[]
        readonly defaultEffort?: string
      }
      readonly badge?: /* см. тип пакета */
    }[]
  }[]
  readonly failures: readonly { id: string; name: string; message: string }[]
  readonly auxiliarySlots?: /* активные auxiliary-задачи */
  readonly auxiliaryAutomatic?: /* ... */
}
```

Практика: брать только группы, чей `id` входит в `routableProviders`, как это
делает `modelsForTelegram` (`tg-channel/index.js:500-503`). `failures` —
диагностика провайдеров, её можно отдать в UI, но не превращать в модели.
`reasoning.efforts` — варианты reasoning effort для конкретной модели;
`defaultEffort` — вариант по умолчанию.

`ctx.llm` — более низкий уровень: `listProviders()`, `listModels(provider)`,
`listConfigurableProviders()`, `discoverModels`, `resolveModelInfo`,
`resolveCallConfig`, `prepareCall`, `stream`, события
`llm/adapters-updated` и `llm/models-updated(provider)`. Для списка выбора
моделей в OpenCode-мосте достаточно `modelController.catalog()`.

Глобальный выбор модели по умолчанию:

```ts
ctx.agentDefaultModel.currentSelection()
ctx.agentDefaultModel.saveSelection(next)
```

### 4.2 Agent-пресеты

Пакет `dsh-agent-preset-registry`, сервис `ctx.agentPresets`:

```ts
list(): Promise<AgentPreset[]>
remoteExportList(): Promise<AgentPresetRoster>
resolve(id?: string): Promise<AgentPreset>
presetForSession(session: Session): string | null
readDocument(id: string): Promise<AgentPresetDocument>
```

```ts
interface AgentPreset { id: string; name?: string; description?: string; order?: number; broken?: string }
interface AgentPresetRoster { presets: readonly (AgentPreset & { isDefault: boolean })[] }
```

- `list()` включает и сломанные пресеты с причиной в `broken`; сортировка по
  `order`, затем по `id`.
- `remoteExportList()` — та же роспись с отметкой `isDefault`; это форма для
  селектора клиента.
- `resolve(id?)` ничего не запускает; без id берёт default и при его отсутствии
  бросает `agent-preset/no-default`. Неизвестный id — `agent-preset/not-found`.
- `presetForSession(session)` читает записанный в сессии пресет, включая уже
  исчезнувший из росписи.
- Сессия фиксирует пресет при создании/выборе. После старта первого хода под
  записанным пресетом композиция фиксируется; смена может быть запрещена
  (`agent-preset/locked`). Проекции `agentPreset` и `agentPresetSelectable`
  показывают записанное значение и возможность смены.
- Событие `agent-preset/selected(sessionId, agentPreset)` уведомляет о
  коммите выбора в durable-лог.

Для OpenCode «agent»/«mode» удобно сопоставлять с id пресетов, но это
приложение-специфичное решение: DSH-пресет — это композиция плагинов, а не
просто системный промпт. Не хардкодить имена пресетов: читать роспись из
профиля. При создании: `sessionController.create({ cwd, agentPreset: id })`.

### 4.3 Permission-пресеты

Пакет `dsh-permission-presets`, сервис `ctx.permissionPresets`:

```ts
catalog(): PermissionCatalog
current(session: Session): string
setPreset(request: PermissionPresetSetRequest): PermissionSelection
```

```ts
interface PermissionCatalog {
  options: PresetOption[]        // { value, name, description? } — доступные сейчас
  defaultOptions: PresetOption[] // допустимые значения по умолчанию для будущих сессий
  defaultPreset: string
}

interface PermissionSelection { currentValue: string }

interface PermissionPresetSetRequest {
  readonly sessionId: SessionId
  readonly preset: string
}
```

DSH-пресет объединяет **sandbox mode + approval policy**. В проекции сессии он
лежит по ключу `permissions` (`{ currentValue }`), где возможно значение
`custom` — комбинация knob-событий, не совпавшая с настроенным пресетом.
`custom` можно покинуть выбором другого пресета, но нельзя выбрать как
значение.

Это **не то же самое**, что OpenCode permission actions уровня
`allow/ask/deny` для инструментов. В установленном API нет прямого
преобразования одного в другое; нужна явная таблица, согласованная с
пользователем. Читать каталог в runtime и показывать DSH-пресеты как режим
разрешений — честнее, чем эмулировать независимые действия OpenCode.

### 4.4 Approval, user questions и `pendingInput`

- `permissionPresets` управляет выбором режима; фактическое решение об
  одобрении инструмента приходит через waterfall `approval/request`
  (`ctx.approval`). Исходы закрытой формы:
  `'allowed-once' | 'rejected' | 'cancelled' | 'unavailable'`. Нет исхода
  «разрешить всегда» на этом уровне; долговременное разрешение — это политика
  (`approval/policy` `ask|never`) или пресет.
- `ctx.userQuestions.ask()` / `askTimed()` используются инструментами для
  структурированных вопросов. UI-ответчик приходит через waterfall
  `user-questions/request`; `tg-channel` перехватывает его
  (`index.js:910-916`) и пересылает в Telegram.
- `ctx.approval.request(...)`, `userQuestions.ask(...)` — методы для
  инициаторов (инструментов), а не готовый API для внешнего клиента. Для
  OpenCode-моста нужно самому стать answerer'ом: слушать waterfall, отправлять
  событие клиенту, ждать ответ и возвращать допустимый исход. Это отдельная
  подсистема моста, а не побочный эффект `permissionPresets`.
- `SessionState.pendingInput` (`'approval' | 'question' | 'other'`) годится для
  индикатора ожидания, но не заменяет payload запроса. `tg-channel` в
  установленной версии перехватывает только `user-questions/request`, а
  approval-запросы не бриджит.
- Лог содержит аудит-события `approval/asked` и `approval/decided`, а также
  knob-события `approval/policy`, `permission/preset`, `sandbox/mode`.
  Приватный плагин не должен сам дописывать их через `Session.append`; для
  изменений используйте сервисы (`permissionPresets`, sandbox/approval API).

---

## 5. Сообщения, контент и инструменты

### 5.1 Модель сообщения

Пакет `dsh-llm` (`src/message.ts:163-221`, `src/types.ts:74-125`):

```ts
interface MessageBase {
  readonly id: MessageId
  readonly content: readonly ContentBlock[]
  readonly source: MessageSource
}
```

Роли: `system`, `developer`, `user`, `assistant`, `tool`. У `tool`-сообщения
есть `toolCallId` и `isError?`. Подтверждённые ContentBlock:

- `{ type: 'text', text }`;
- `{ type: 'reasoning', text }`;
- `{ type: 'image', attachment: ImageAttachmentRef, offloaded?: true }`;
- `{ type: 'file', attachment: FileAttachmentRef }`;
- `{ type: 'tool-call', id: ToolCallId, name, arguments }` — `arguments` это
  **сырая JSON-строка**, а не объект;
- служебные блоки истории инструментов (`tool-addition`/`tool-removal` и
  подобные) не являются пользовательским видимым контентом.

`assistant/message` несёт `message.content` с финальными блоками. Если модель
вызвала инструменты, в контенте будут `tool-call`-блоки; отдельно в лог
пишется событие `tool/call`, а результат — отдельным `tool/result`. При
маппинге в OpenCode выбирайте один источник частей сообщения и не дублируйте
tool-call из `assistant/message` и из `tool/call`. Для сопоставления вызова и
результата надёжны `callId`/`toolCallId`.

### 5.2 Durable-события сессии

Пакет `dsh-session`, `known-event-types.ts` — закрытый на этой версии список
известных типов. Наиболее важные для моста:

| Событие | Payload | Значение |
| --- | --- | --- |
| `turn/start` | `{ turn }` | начало хода |
| `turn/end` | `{ turn, reason }` | завершение; `reason.kind` — `completed`, `aborted`, `blocked`, `error`, `max-tokens`, `interrupted`, `forked` |
| `user/message` | `UserMessage` | пользовательский/синтетический вход на поверхности модели |
| `assistant/message` | `{ turn, step, message, stream, usage?, interrupted? }` | финальное assistant-сообщение шага |
| `assistant/attempt` | `{ turn, step, stream }` | попытка без surface-сообщения: ошибка, ретрай, отмена |
| `tool/call` | `{ turn, step, callId, name, arguments }` | запрос инструмента; `arguments` — исходная JSON-строка |
| `tool/result` | `{ turn, step, message, error?, meta? }` | результат инструмента; `error` вне модели |
| `step/start`, `step/end` | `{ turn, step }` | границы шага |
| `session/title` | — | смена заголовка (также есть projection `title`) |
| `assistant/attempt` / `assistant/message` | `stream: AssistantStreamRecord[]` | компактный timed-поток попытки |

`session/event` — post-commit emit-событие с сигнатурой
`(session: Session, event: SessionEvent)`. Слушатель получает событие уже
записанным; ошибки наблюдателя не ломают append. Это подтверждённый источник
durable-состояния. `agent/assistant-stream`, напротив, process-local и не
переживает перезапуск/замену Agent.

### 5.3 Сопоставление с OpenCode (кандидат)

| DSH | OpenCode-сущность | Примечание |
| --- | --- | --- |
| `SessionId` | id сессии | строковый id; хранить как есть |
| `SessionSummary.cwd` / `SessionHeader.cwd` | directory | для create использовать `cwd` или `workspaceId`, не оба |
| `running` / `wait.reason` | busy/idle/waiting | `running` → busy; `input-required` → ожидание пользователя; `turn/end` → завершение |
| `agentPreset` | agent/mode (кандидат) | только через runtime-роспись пресетов; не хардкодить |
| `modelSelection` / `selectModel` | model/provider/model | `reasoningEffort` — дополнительное поле |
| `user/message` | user message | не смешивать с `system/message`/`developer/message` |
| `assistant/message.message.content` | assistant message parts | `text`, `reasoning`, `tool-call` |
| `reasoning` block | reasoning part | durable-текст; live — `reasoning-delta` |
| `tool-call` block / `tool/call` | tool invocation | распарсить JSON-строку `arguments` защищённо |
| `tool/result.message` | tool result | учесть `isError`, `error`, `meta` |
| `turn/end.reason` | finish/stop reason | нужна явная таблица причин |
| approval request | permission request (кандидат) | DSH отвечает `allowed-once/rejected/...`, не `allow/ask/deny` |
| `user-questions/request` | question UI | отдельный waterfall, не путать с approval |
| `permissions.currentValue` | permission mode | DSH-пресет ≠ OpenCode per-tool actions |

Точные имена полей OpenCode и ожидаемые события SSE нужно согласовать с
исследованием протокола OpenCode Server v2; приведённая таблица — граница
маппинга, а не готовый wire-контракт.

### 5.4 Вложения

- В prompt картинка передаётся inline: `{ type:'image', mediaType, data, name? }`.
- Файл сначала загружается в ту же сессию:

```js
const uploaded = await ctx.fileUploads.uploadStream({
  sessionId,
  name,
  data: asyncIterableOfUint8Array,
  signal,
})
// uploaded: { receiptId, file }
```

Затем в prompt: `{ type:'file', receiptId: uploaded.receiptId }`.
`fileUploads.uploadImageStream({ sessionId, data, mediaType, name?, signal })`
возвращает `{ receiptId, image }`; receipt картинки также может быть
использован как image-часть. Receipt привязан к получающему Agent/сессии;
загружать в другую сессию нельзя.

- Durable-блоки картинки/файла ссылаются на `ImageAttachmentRef`/
  `FileAttachmentRef`, а не на base64. Для выдачи картинки обратно клиенту:
  `ctx.sessionController.attachment({ sessionId, attachment })` → base64.
- `ctx.attachments.imageLimits` содержит лимиты (`maxImageBytes`,
  `maxMessageImageBytes`, `maxImagesPerMessage`, `maxImagePixels`,
  `maxImageDimension`, `mediaTypes` — по схеме `src/list.ts:24-30`). Это
  ориентир для входных ограничений OpenCode-эндпоинта.
- Для отдачи сгенерированных файлов/картинок `tg-channel` использует
  `ctx.attachments.imageHostPath`/`fileHostPath` (`index.js:943-955`). Точные
  сигнатуры и политику доступа к этим путям нужно сверить отдельно; это не
  публичный HTTP-контракт.

---

## 6. Live-поток ассистента

Пакет `dsh-agent`, `runtime-types.ts:190-223`: событие
`agent/assistant-stream` имеет payload `{ agent, frame: AssistantStreamFrame }`.

```ts
type AssistantStreamFrame =
  | { type: 'start'; attemptId; revision; turn; step }
  | {
      type: 'chunk'
      attemptId
      revision
      index // dense zero-based position within the attempt
      time
      chunk: StreamChunk
    }
  | {
      type: 'end'
      attemptId
      revision
      index
      outcome:
        | { kind: 'committed'; eventType: 'assistant/message' | 'assistant/attempt'; seq }
        | { kind: 'abandoned' }
    }
```

`StreamChunk` (`dsh-llm/src/types.ts:506-525`) — сырой протокол адаптера:

```ts
type StreamChunk =
  | { type: 'block-start'; index; blockType }
  | { type: 'text-delta'; index; text }
  | { type: 'reasoning-delta'; index; text }
  | { type: 'tool-call-delta'; index; id; name?; argumentsDelta }
  | { type: 'block-end'; index; block }
  | { type: 'usage'; usage }
  | { type: 'finish'; reason; replayState?; requestId?; traceId? }
```

Практические правила:

- Для текста OpenCode используйте `text-delta`, для reasoning —
  `reasoning-delta`; для аргументов инструмента — `tool-call-delta`
  (`id`, `name?`, `argumentsDelta` — фрагмент JSON-строки). `block-end` даёт
  собранный блок.
- `revision` монотонен в пределах прикреплённого Agent, но при замене Agent
  начинается заново с 1. `index` плотный: проверяйте `attemptId` и
  последовательность индексов, как это делает `createTurnStream` в
  `tg-channel/index.js:94-110`. Только `text-delta` там склеивается в
  черновик; отменённые/устаревшие кадры не должны попадать в финальный текст.
- `end.outcome.kind === 'committed'` с `eventType: 'assistant/message'` означает,
  что следом появится durable `assistant/message` с тем же (по смыслу)
  содержимым. Финальный UI должен быть построен из durable-блока, а не из
  склейки дельт. `assistant/attempt` — попытка без surface-сообщения.
- `end.outcome.kind === 'abandoned'` — черновик надо отбросить/откатить.
- `assistant/message.stream` — компактный `AssistantStreamRecord[]`, в котором
  `text-delta`/`reasoning-delta`/`tool-call-delta` упакованы в серии, а прочие
  чанки хранятся как `chunk`; расширение (`expandAssistantStream`) есть в
  `dsh-llm/src/assistant-stream.ts`. Для обычного отображения достаточно
  `message.content`.
- Live-кадры в `follow` имеют тип `SessionAssistantStreamFrame`: те же
  `start/chunk/end`, но `chunk` типизирован как `JsonValue` для wire. На Host
  в `agent/assistant-stream` это `StreamChunk`.
- Для переподключения к активной попытке запрашивайте `follow` с
  `assistantStream: true`: `snapshot.assistantStream` содержит `revision` и
  `activeAttempt` с `nextIndex` и уже накопленным `stream`. По нему можно
  согласовать клиентский черновик и не начинать с нуля.
- Live-поток не является источником истины после реконнекта. Durable-события
  через `session/event`/`follow` должны догонять состояние; курсор — `seq`
  durable-событий.

---

## 7. HTTP и SSE: два способа выставить API

### 7.1 Собственный `node:http` — как в `tg-channel`

Установленный образец `tg-channel/index.js`:

- импорт `createServer` из `node:http` (строка 14);
- `inject = ["sessionController", "workspaceRegistry", "attachments", "fileUploads", "tools"]` (строка 18);
- сервер создаётся в `apply` и слушает **фиксированный loopback-порт**
  `config.localPort ?? 8082` на `127.0.0.1` (`index.js:524,850-852`);
- на каждом входе проверяется заголовок `x-tg-channel-key` против
  `randomUUID()`, созданного на активацию (`index.js:526,655`). Это ключ
  локального процесса-бота, а не пользовательская pairing-ссылка;
- SSE-маршрут `GET /api/events` (`index.js:660-674`):

```js
res.writeHead(200, {
  "Content-Type": "text/event-stream",
  "Cache-Control": "no-cache",
  "Connection": "keep-alive",
})
res.write("data: {\"type\":\"connected\"}\n\n")
sseClients.add(res)
res.on("close", () => { sseClients.delete(res) })
```

- события пишутся как `data: ${JSON.stringify(event)}\n\n`
  (`index.js:645-650`); у `tg-channel` есть отдельный `botStream` и множество
  `sseClients`, а также событие `send_file`, которое в SSE не транслируется;
- `server.close()` и закрытие всех SSE-клиентов выполняются в
  `ctx.effect`-cleanup (`index.js:1062-1081`).

Для нового моста этот паттерн воспроизводим, но с отличиями:

- порт `0` (ОС назначит свободный) и чтение фактического порта из
  `server.address().port`; если нужен стабильный порт — config + явная
  обработка `EADDRINUSE`. Сервиса «выдай свободный порт» у Host нет;
- свой bearer-токен/pairing-сессия, а не `randomUUID()`, известный только
  соседнему процессу;
- проверка токена на всех маршрутах, включая SSE; если браузерный
  `EventSource` не умеет отправлять `Authorization`, используйте
  HttpOnly-cookie после обмена pairing-кода либо короткоживущий одноразовый
  ticket (не долгоживущий токен в query и не логирование URL);
- heartbeat (`: ping\n\n`) и удаление клиента по `close`; учитывать
  backpressure `res.write()`;
- `server.on('error', ...)`, чтобы `EADDRINUSE`/ошибка bind не валила Host;
- при выгрузке: запретить новые соединения, завершить SSE/WS, закрыть
  upgrade-socket'ы, `server.closeAllConnections?.()`, дождаться `server.close`.

Собственный сервер не участвует в `webServer`, не получает DSH Origin/Cookie
и не проксируется туннелем автоматически. Его нужно публиковать отдельным
путём (туннель/прокси) и отдельно аутентифицировать.

### 7.2 Встроенный `ctx.webServer`

Пакет `dsh-host-webserver`, сервис браузерного HTTP-транспорта DSH
(`docs/subsystems/web-server.md:11-61`). Основные методы:

```ts
getOrigin(): string
register(route: WebRoute | WebResourceRoute): () => void
registerUpgrade(route: WebUpgradeRoute): () => void
registerFallback(...) // одно место, занято SPA
```

```ts
type WebRouteKind = 'exact' | 'prefix'

interface WebRoute {
  kind: WebRouteKind
  path: string // абсолютный pathname, без завершающего слэша
  handler(req, res, peer?): void | Promise<void>
  auth?: WebAuthenticationRule // по умолчанию required; доступен anonymous
}

interface WebResourceRoute {
  kind: WebRouteKind
  path: string
  resource(request: Request, peer?): Promise<Response>
  auth?: WebAuthenticationRule
}

interface WebUpgradeRoute {
  path: string
  handler(req, socket: Duplex, head: Buffer, peer?): void | Promise<void>
  auth?: WebAuthenticationRule
}
```

- Матчинг: точный путь → самый длинный prefix → fallback. Для upgrade — exact.
  Дубликат `(kind, path)` бросает. Регистрировать в
  `ctx.effect(() => ctx.webServer.register({...}))`.
- Handler владеет всем жизненным циклом ответа; SSE можно держать открытым.
- `auth` по умолчанию `required`: маршрут проходит общую DSH-аутентификацию.
  `anonymous` допустим, но даже анонимный запрос проходит политику источника
  соединения; чужой Host/Origin/туннель может быть отвергнут. Для доступа с
  телефона нужен настроенный `publicUrl`/trusted host или прокси с
  корректным Host.
- `ctx.webServer` уже умеет HTTP/HTTPS; `port: 0` даёт ОС-выбранный порт, а
  `getOrigin()` возвращает фактический origin. Это документированный путь
  конфигурации; не создавайте второй DSH Host ради порта.
- Если OpenCode-маршруты смонтированы на `webServer`, они проходят через тот же
  туннель/прокси, что и Web GUI, **при условии** что прокси пропускает путь и
  требование аутентификации выполнено. Это плюс по сравнению с отдельным
  портом. Минус — нужно не сломать DSH auth/Origin policy и выбрать уникальный
  prefix, не пересекаясь с внутренними маршрутами.

Пример регистрации (SSE-обработчик опущен):

```js
ctx.effect(() => ctx.webServer.register({
  kind: 'prefix',
  path: '/oc',
  auth: 'anonymous', // далее собственная проверка bearer/cookie
  handler(req, res) {
    // проверить токен, разобрать URL, удерживать SSE при необходимости
  },
}), 'opencode-mobile: web routes')
```

### 7.3 Что выбрать для моста

| Критерий | Свой сервер | `ctx.webServer` |
| --- | --- | --- |
| Порт | свой, `listen(0)` или config | порт DSH, `getOrigin()` |
| DSH auth | нет, только своя | общая DSH auth или `anonymous` + своя |
| Туннель `dsh-remote` | не проксируется автоматически | проходит через уже проброшенный Host |
| Изоляция от DSH | буквально отдельный listener | общий процесс/транспорт и Origin policy |
| WebSocket | нужен свой `upgrade`-обработчик | `registerUpgrade` |
| Риск | открытый порт без туннеля небыл полезен снаружи | ошибка в auth/route затрагивает DSH Web UI |

Практичная рекомендация: если целевой сценарий — существующий туннель
`dsh-remote`, монтировать OpenCode-совместимый префикс в `webServer` и
аутентифицировать своими средствами (или через DSH login, если клиент это
умеет). Если нужен полностью независимый API-процесс/порт — собственный
loopback-сервер плюс собственный туннель. В обоих случаях DSH не предоставляет
готового OpenCode-сервера или WebSocket-гейта.

---

## 8. Публикация, pairing и туннель

### 8.1 Чего нет

- Нет Host-сервиса «создай туннель»/OpenTunnel. `ctx.remoteAccess` — реестр
  политик и решений авторизации Gateway (`registerPolicy`, `invalidate`,
  `decide`, `allows`, `snapshotFor`), а не сетевой транспорт.
- Нет публичного Host API для QR-pairing DSH. `@deepseek-ai/dsh-client-remote-connection`
  владеет собственными внутренними маршрутами `/pairing/*` и Web UI; это
  реализация DSH-приложения, а не scoped-ссылка для стороннего плагина.
- Встроенного OpenCode-совместимого HTTP/SSE/WS-эндпоинта не обнаружено.

### 8.2 Что есть

- `ctx.webApp.getAdvertisedUrl()` — единственный метод `webApp`: настроенный
  `publicUrl`, иначе origin WebServer. Это URL DSH Web GUI, а не вашего
  отдельного listener.
- Событие `webserver/entry-url(baseUrl, entries)` собирает объекты
  `{ label, url, open }`. Token provider добавляет ссылку с process-token:
  `entries.push({ label: 'dsh web', url: auth.authenticatedUrl(baseUrl), open: true })`
  (`dsh-host-authentication-token/src/index.ts:200-202`). Это owner-ссылка
  DSH с токеном, действующим до перезапуска Host. Её нельзя отдавать
  OpenCode-клиенту как pairing-ссылку: она даёт доступ к DSH Web UI.
- `dsh-remote/desktop-plugin/index.js:28-55` слушает это событие, находит
  entry с нужным origin/path и ровно одним query-параметром `token`, затем
  пишет `loginUrl` в приватный файл (0600). Плагин inject'ит
  `['webServer','webApp']`. Полезный образец, но только для локального helper,
  не для публикации наружу.

Внешний `dsh-remote` использует OpenTunnel SDK **отдельно от DSH**
(`dsh-remote/README.md:3-11,65-107`). В Desktop-режиме он поднимает
rewrite-proxy, проверяет loopback Host/Origin и пробрасывает уже работающий
Desktop Host; второй DSH Host не запускается. Для OpenCode API это означает:
либо маршруты на `webServer` (тогда существующий proxy их увидит, если явно
пропускает), либо собственный туннель/расширение helper'а для второго порта.
Host-API для этого нет.

### 8.3 Pairing для стороннего API

DSH-токен не подходит для ограниченной выдачи мобильному клиенту. Для
OpenCode-моста нужен собственный поток:

1. Сгенерировать случайный код/токен (`crypto.randomBytes`), хранить только
   хэш или запись о выдаче в `ctx.credentials`; не в Config, не в логах.
2. Обменять одноразовый код на долгоживущий device-token с ограниченной
   областью (только ваш `/oc/*`) и сроком; предусмотреть отзыв.
3. Выдать ссылку `publicOrigin + path + code`, где `publicOrigin` — явно
   настроенный внешний адрес туннеля, а не `getOrigin()` отдельного порта.
4. Для браузерного SSE установить HttpOnly-cookie после обмена; для
   fetch-клиентов — `Authorization: Bearer`. Не светить токен в query-логах и
   реферерах.
5. Не логировать заголовки, URL с токеном, prompt'ы и содержимое файлов.

Только после этого имеет смысл показывать QR/ссылку. DSH-настройки
`publicUrl`/pairing относятся к Web GUI и автоматически не распространяются на
самостоятельный listener.

---

## 9. Установка, логи и диагностика

- Установка локального bundle — через Plugin Manager/UI, как описано в §1.1.
  Для исследования ничего не устанавливалось.
- Перед установкой полезно проверить `node --check index.js` и манифест.
- Логи операций pnpm Plugin Manager: в наблюдаемом профиле
  `%USERPROFILE%\.dsh\profiles\desktop\.plugin-manager\logs\operation-*\pnpm.log`.
  Это журнал установки зависимостей, а не runtime-лог плагина.
- Runtime-диагностику плагин может писать в собственный файл рядом с пакетом
  (так делает `tg-channel`: `runtime.log` через `appendFileSync`,
  `index.js:21-27`) или в путь под `DSH_HOME`. В упакованном Desktop
  `console.warn` уходит в stderr Host и не гарантированно доступен
  пользователю. Не логировать секреты и полные prompt'ы.
- Ошибки загрузки/активации видны в Plugin Manager; диагностика
  активации пресетов — в `broken` у `agentPresets.list()`.
- После изменения linked bundle проверяйте фактическую загрузку
  (recomposition/переключение enabled), а не только mtime файла.

---

## 10. Скелет Host-only плагина

Ниже — минимальный транспортный каркас для собственного loopback-сервера.
Это демонстрация API, не готовый OpenCode-сервер: имена SSE-событий OpenCode,
Bearer-cookie обмен и маппинг частей сообщений должны быть реализованы по
протоколу OpenCode. В production токен берётся из `ctx.credentials`, а не из
`config`; в примере конфиг оставлен только чтобы показать поток.

```js
import { createServer } from 'node:http'
import { randomBytes, timingSafeEqual } from 'node:crypto'

export const name = 'opencode-mobile-bridge'
export const inject = [
  'sessionController',
  'sessionQuery',
  'workspaceRegistry',
  'modelController',
  'agentPresets',
  'fileUploads',
]

export function apply(ctx, config) {
  // ДЕМО. В production: секрет из credentials, не из cordis.patch.yml/env.
  const expected = Buffer.from(String(config?.pairingToken ?? ''))
  if (expected.length === 0) {
    console.warn('[opencode-mobile] pairing token is not configured')
    return
  }

  const clients = new Set()
  let actualPort

  const send = (event, data) => {
    const frame = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`
    for (const res of clients) {
      try { res.write(frame) } catch { clients.delete(res) }
    }
  }

  const server = createServer(async (req, res) => {
    const header = req.headers.authorization
    const raw = typeof header === 'string' && header.startsWith('Bearer ')
      ? header.slice(7)
      : ''
    const got = Buffer.from(raw)
    if (got.length !== expected.length || !timingSafeEqual(got, expected)) {
      res.writeHead(401, { 'Cache-Control': 'no-store' })
      res.end()
      return
    }

    const url = new URL(req.url, 'http://127.0.0.1')

    if (req.method === 'GET' && url.pathname === '/oc/events') {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        'Connection': 'keep-alive',
      })
      res.write(': connected\n\n')
      clients.add(res)
      req.on('close', () => { clients.delete(res) })
      return
    }

    if (req.method === 'POST' && url.pathname === '/oc/message') {
      const body = await readJson(req)
      // TODO: проверить форму запроса OpenCode и смаппить content parts.
      // requestId обязан быть стабильным для повторов одного клиентского запроса.
      await ctx.sessionController.prompt({
        requestId: body.requestId ?? randomBytes(16).toString('hex'),
        sessionId: body.sessionId,
        mode: 'queue',
        content: [{ type: 'text', text: String(body.text ?? '') }],
      }, AbortSignal.timeout(600_000))
      res.writeHead(202, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ accepted: true }))
      return
    }

    res.writeHead(404, { 'Cache-Control': 'no-store' })
    res.end()
  })

  // Live-дельты. Для OpenCode их надо превратить в его part-delta события.
  ctx.on('agent/assistant-stream', ({ agent, frame }) => {
    if (frame.type !== 'chunk') return
    const chunk = frame.chunk
    send('dsh-delta', {
      sessionId: agent.id,
      attemptId: frame.attemptId,
      revision: frame.revision,
      index: frame.index,
      time: frame.time,
      type: chunk.type, // text-delta | reasoning-delta | tool-call-delta | ...
      chunk,
    })
  }, { global: true })

  // Durable-события: источник истины для финальных сообщений и статусов.
  ctx.on('session/event', (session, event) => {
    send('dsh-event', {
      sessionId: session.id,
      type: event.type,
      seq: event.seq,
      time: event.time,
      data: event.data,
    })
  }, { global: true })

  ctx.effect(() => {
    const heartbeat = setInterval(() => {
      for (const res of clients) {
        try { res.write(': ping\n\n') } catch { clients.delete(res) }
      }
    }, 15_000)

    const onError = (error) => {
      console.warn('[opencode-mobile] HTTP listener error:', error?.code ?? error)
    }
    server.on('error', onError)
    server.listen(Number(config?.port ?? 0), '127.0.0.1', () => {
      const address = server.address()
      if (address && typeof address === 'object') {
        actualPort = address.port
        // Порт можно записать в файл/endpoint для выдачи pairing-ссылки.
        console.warn(`[opencode-mobile] listening on 127.0.0.1:${actualPort}`)
      }
    })

    return () => {
      clearInterval(heartbeat)
      for (const res of clients) {
        try { res.end() } catch {}
      }
      clients.clear()
      server.closeAllConnections?.()
      server.close()
      server.off('error', onError)
    }
  }, 'opencode-mobile: local HTTP/SSE listener')
}

function readJson(req) { /* ограниченный по размеру разбор JSON-тела */ }
```

Примеры чтения и операций:

```js
const { items } = await ctx.sessionController.list({}, AbortSignal.timeout(10_000))
const archived = new Set(ctx.workspaceRegistry.archivedSessionIds)
const visible = items.filter(item => !archived.has(item.sessionId))

const history = await ctx.sessionQuery.readSession(sessionId) // пассивно, без Agent
const catalog = await ctx.modelController.catalog()
const presets = await ctx.agentPresets.remoteExportList()

const { sessionId: id } = await ctx.sessionController.create({ cwd }) // не cwd+workspaceId
// import { randomUUID } from 'node:crypto'
await ctx.sessionController.prompt({
  requestId: randomUUID(),
  sessionId: id,
  mode: 'queue',
  content: [{ type: 'text', text: '...' }],
}, AbortSignal.timeout(600_000))

const state = await ctx.sessionController.state({ sessionId: id }, AbortSignal.timeout(5_000))
if (state.running) await ctx.sessionController.cancel({ sessionId: id })

const waited = await ctx.sessionController.wait({ sessionId: id, timeoutMs: 30_000 }, signal)
// waited.reason: 'idle' | 'input-required' | 'timeout'
// waited.state.running, waited.output.records

for await (const frame of ctx.sessionController.follow({
  address: { kind: 'session', sessionId: id },
  activate: true,
  assistantStream: true,
}, signal)) {
  // snapshot | {type:'event'} | {type:'assistant-stream'}
}
```

Перед реализацией following/fan-out определитесь с моделью доставки:

- **per-session `follow`** — лучший выбор для активных диалогов: согласованный
  snapshot, курсор, gap-free durable-события и опциональный live-поток. Для
  каждого открытого клиентом диалога нужен свой цикл (или один мультиплексор).
- **глобальные `ctx.on('session/event')` + `agent/assistant-stream`** — дешевле
  для широковещательной телеметрии, но после реконнекта клиента нужно
  отдельно догонять историю через `events()`/`readSession()`/`follow()`.
  Не пытайтесь восстановить durable-состояние из одних live-дельт.
- Не создавайте по своему HTTP-запросу новый Agent/сессию «на всякий случай»:
  `readSession` и `list` пассивны, `create` создаёт/переиспользует blank, а
  `prompt`/`follow({activate:true})` могут активировать Agent/возобновить
  сессию.
- Пример выше широковещательный: он отправляет события всех сессий любому
  прошедшему проверку клиенту. В реальном мосте фильтруйте сессии по правам
  конкретного устройства/пользователя и не отдавайте чужие диалоги.

---

## 11. Что осталось непроверенным

Ниже — границы уверенности, чтобы не превратить их в скрытые допущения:

1. Полные формы `fork`, `forkSession`, `resolveAgent`, `ApiSessionAgentResult`,
   `observeProjections`/`SessionProjectionFrame`, `SessionObservation`,
   `sessionQuery.search*` и `sessionQuery.trace*` не разворачивались до полей.
2. Точная семантика `SessionState.active` не проверена; для busy используйте
   `running`.
3. Approval- и question-мосты с OpenCode требуют собственного дизайна
   request/response канала. DSH не предоставляет готового «permission API» с
   действиями OpenCode, а `pendingInput` — только индикатор.
4. `ws`/WebSocket-путь не проверялся: мобильный протокол OpenCode может
   довольствоваться HTTP+SSE, тогда зависимость не нужна.
5. Точные имена и поля SSE-событий OpenCode, а также правила pairing
   принадлежат протоколу OpenCode (см. соседние материалы исследования) и
   должны быть сверены с его исходниками/клиентом.
6. Runtime-проверка ограничилась read-only `Service.listService` и чтением
   исходников; плагин не загружался, prompt'ы не отправлялись, файлы профиля
   не менялись. Любые выводы о поведении под нагрузкой, о блокировках и
   таймингах требуют интеграционного теста в отдельном профиле/стенде.

---

## 12. Указатель источников

Пути пакетов — от `%LOCALAPPDATA%\Programs\DeepSeek Harness\resources\app.asar\dsh\node_modules\@deepseek-ai\`.

| Тема | Источник |
| --- | --- |
| Версия | `dsh/package.json:4` |
| Host-only плагины | `dsh-agent-preset/skills/dsh-doc/references/host-plugin.md:7-25,68-75`; `plugin-development.md`, `practices.md`, `configuration.md` |
| Session Controller | `dsh-api-session-controller/README.md:12-13,32-36`; `src/index.ts:222-260,390,423-468`; `src/types.ts` |
| Prompt/список/состояние | `dsh-api-session-controller/src/types.ts:72-113,198-205,302-362,588-634` |
| Create/архив | `src/commands.ts:125-171`; `src/list.ts:95-128,156-178`; `dsh-workspace/src/index.ts:562-570` |
| `sessionQuery` | `dsh-session-query/src/index.ts:188-217`; `src/types.ts:30-73` |
| Модели | runtime `Service.listService(modelController)`; `dsh-api-model-controller`; `tg-channel/index.js:500-503` |
| Пресеты | `dsh-agent-preset-registry/src/index.ts:217-263`; `src/types.ts:18-99` |
| Permissions | `dsh-permission-presets/src/types.ts:14-76`; `src/index.ts:314,340,427`; `README.md` |
| Approval | `dsh-user-approval/src/index.ts:69-72,243`; `src/types.ts:28-92` |
| Сообщения | `dsh-llm/src/message.ts:163-221`; `dsh-llm/src/types.ts:74-125,506-525` |
| Durable-события | `dsh-session/src/types.ts:285-386`; `known-event-types.ts`; `dsh-session/src/index.ts:62-75` |
| Live-поток | `dsh-agent/src/runtime-types.ts:189-223,469`; `dsh-llm/src/assistant-stream.ts` |
| Upload | `dsh-client-file-upload/src/index.ts:105-186`; `tg-channel/index.js:583-631` |
| WebServer | `dsh-host-webserver/README.md`; `dsh/docs/subsystems/web-server.md:11-61`; runtime `Service.listService(webServer)` |
| Token/entry URL | `dsh-host-authentication-token/src/index.ts:200-202`; `README.md:29-40` |
| DSH pairing (внутреннее) | `dsh-client-remote-connection/README.md:12,27-29` |
| HTTP/SSE-образец | `tg-channel/index.js:14,18,21-27,94-110,500-531,638-674,721-725,850-852,910-955,1062-1081` |
| Туннель | `dsh-remote/README.md:3-12,19-51,65-107`; `dsh-remote/desktop-plugin/index.js:28-55` |
| Plugin Manager | `dsh-plugin-manager/README.md`; наблюдаемые логи `<profile>\.plugin-manager\logs\operation-*\pnpm.log` |

Вспомогательный read-only инструмент для чтения ASAR:
`dsh-opencode-mobile/docs/research/tools/asar-search.mjs`.
