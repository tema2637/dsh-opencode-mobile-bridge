# Контракт протокола моста

Мост реализует подмножество HTTP/SSE-протокола OpenCode V2, необходимое мобильным клиентам OpenCode Mobile для работы с сессиями DeepSeek Harness. Это не OpenCode и не прокси к нему: каждый запрос переводится в вызовы DSH и обратно. В `/api/info` мост сообщает идентификационную строку версии `2.4.2`; это не означает наличие сервера OpenCode 2.4.2. Android 0.9.16 не меняет разбор REST/SSE по этой версии: известное версионное ветвление относится только к приёму аудиовхода, который мост не рекламирует.

Документ описывает фактическую поверхность плагина `@local/opencode-mobile-bridge` 1.0.0. Полные исследования исходников клиентов и OpenCode лежат в `docs/research/` и не входят в устанавливаемый пакет.

## 1. Транспорт и аутентификация

| Что | Где | Правило |
| --- | --- | --- |
| API | `http://<host>:4096` по умолчанию | Слушает `0.0.0.0`; порт задаётся `port`, интерфейс — `host`. |
| Страница спаривания | `http://127.0.0.1:4196/pairing` по умолчанию | Всегда только loopback; отдельный порт `adminPort`. |
| TLS | нет | Для внешнего доступа нужен собственный HTTPS-туннель/обратный прокси к порту API. |
| Аутентификация API | HTTP Basic | Имя пользователя всегда `opencode`, пароль — токен устройства. |
| Единственный маршрут без Basic | `GET /auth/connect/<code>` | Одноразовый обмен кода на токен; это также ссылка из QR. |

Все ответы API, включая ошибки, — JSON, кроме `204 No Content` и `GET /api/event` (`text/event-stream`). Ошибка имеет вид:

```json
{"_tag":"UnauthorizedError","message":"Authentication required"}
```

Без корректного `Authorization` API отвечает `401` с `WWW-Authenticate: Basic realm="OpenCode"`. Неизвестный маршрут — `404 NotFoundError`, неподдерживаемый метод — `405 MethodNotAllowedError` с `Allow`, намеренно неподдерживаемая операция — `501 NotImplementedError`.

### Спаривание

Страница `/pairing` выпускает код `base64url(16 случайных байт)` со сроком 5 минут по умолчанию. Параметр `refresh=1` заменяет текущий код. QR кодирует JSON:

```json
{"code":"<one-time-code>","urls":["http://192.168.1.10:4096"],"name":"DSH OpenCode bridge"}
```

Мобильные клиенты также понимают deep link `opencode://pair?url=<origin>&code=<code>` (или `opencode-ios://...`) и прямой адрес `<origin>/auth/connect/<code>`. Обмен:

| Запрос | Ответ | Примечание |
| --- | --- | --- |
| `GET /auth/connect/<code>` | `200 {"token":"<token>","device":{"name":"..."}}` | Код потребляется при успехе; повторное использование и истёкший код дают `401 UnauthorizedError`. |
| `GET /pairing?refresh=1[&origin=<origin>]` | HTML | Страница администратора, не часть OpenCode API. `origin` меняет только показываемые на ней адреса. |

Эндпоинт `/api/pair` из OpenCode не реализован: код создаётся только локальной страницей. Токен имеет формат `<unix-время-истечения>.<случайный base64url>`, действует 365 дней по умолчанию и хранится в памяти только как SHA-256. Токены и коды не переживают перезагрузку плагина/Host. Устройство получает `device.name`; `name` в QR описывает сервер.

Страница спаривания дополнительно проверяет loopback-адрес соединения и допустимое значение `Host`, отдаёт `Cache-Control: no-store`, CSP и `X-Frame-Options: DENY`. Её нельзя публиковать через туннель.

## 2. Общие соглашения

- `/api/project` и `/api/config` возвращают **сырые массивы**, как OpenCode. `/api/info` и `/api/location` — объекты.
- Каталожные GET-ответы используют оболочку `{"location":{"directory":"<abs path>"},"data":<...>}`. `location[directory]` в query задаёт абсолютный каталог; без него берётся `defaultDirectory` или основной каталог первого рабочего пространства DSH. Относительный путь отклоняется с `400`. Наличие каталога проверяют только `GET /api/location` (`404 LocationNotFoundError`) и создание сессии (`400 InvalidRequestError`); каталожные GET существование каталога не проверяют и возвращают нормализованный абсолютный путь в `location.directory`.
- Сессии и сообщения возвращают `{"data":[...],"cursor":{"previous":...,"next":...}}`. Курсор — непрозрачный base64url; `limit` по умолчанию 50, максимум 500. Список сессий поддерживает `order=asc|desc` (по умолчанию `desc`), `parentID` (`null` — только корневые), `archived=true|false`, `search` по title/id/каталогу. Без `parentID` возвращаются и дочерние сессии.
- Времена — целые миллисекунды Unix. `title` может быть `null`; модели и агент присутствуют, только если DSH их знает.
- Повтор запроса `prompt` с теми же `sessionId` и `id` подавляется in-memory, пока запрос выполняется и для последних 2000 успешно принятых prompt. Более старые записи вытесняются, поэтому после вытеснения записи или перезагрузки плагина повтор не гарантируется.

## 3. Маршруты

### Служебные и каталоги

| Метод и путь | Ответ | Поведение |
| --- | --- | --- |
| `GET /api/info` | `{version,pid,hostname,urls,paths:{tmp},capabilities:{persistentPty:false}}` | `version` — идентификационная строка `2.4.2`; `urls` — адреса API для клиентов. |
| `GET /api/location` | `{directory,project}` | Канонический абсолютный каталог и объект проекта. |
| `GET /api/project` | массив проектов | Рабочие пространства DSH, каталоги известных сессий и разрешённый каталог по умолчанию, без дублей. |
| `GET /api/agent` | `located(Agent[])` | Непустой список агент-пресетов DSH; `broken` пропускаются. |
| `GET /api/agent/<id>` | `located(Agent)` | `404 AgentNotFoundError`, если агента нет. |
| `GET /api/model` | `located(Model[])` | Модели только маршрутизируемых провайдеров DSH. |
| `GET /api/model/default` | `located(Model|null)` | Текущая модель по умолчанию из `modelController.catalog()`. |
| `GET /api/provider` | `located(Provider[])` | Провайдеры {`id`,`name`}. |
| `GET /api/provider/<id>` | `located(Provider)` | `404 ProviderNotFoundError`, если провайдера нет. |
| `GET /api/config` | сырой массив | Документ с моделью по умолчанию, если она задана; иначе `[]`. |
| `GET /api/config/shell` | `[]` | Оболочка не конфигурируется. |
| `GET /api/command`, `/skill`, `/form`, `/plugin`, `/shell`, `/permission/request` | `located([])` | Пустые каталоги: соответствующие функции OpenCode мост не исполняет. |
| `GET /api/integration`, `/api/experimental/job` | `{"data":[]}` | Пустые необязательные каталоги. |
| `GET /api/mcp` | `404 NotFoundError` | Не реализован; это не пустой каталог. |

Отдельного маршрута поиска модели по `<id>` нет. Поддерживаются только `GET /api/model` (список) и `GET /api/model/default`; любой другой `GET /api/model/<id>` возвращает `404 NotFoundError`.

Объект проекта: `{id,name,canonical,directory,time:{created,updated,active},sandboxes:[]}`. `id` — SHA-1 нормализованного каталога, поэтому стабилен между запросами и перезапусками. Объект агента: `{id,name,description?,mode:"primary",hidden:false}`. Если DSH вернул пустой список агентов, каталог содержит запасной `build`. Модель: `{id,modelID,providerID,name,enabled:true,status:"active",capabilities:{input:["text"]},variants:[{id:"default"},...]}`; варианты строятся из `reasoning.efforts`.

### Сессии

Объект сессии (`Session.Info`):

```json
{
  "id": "ses_... or session-...",
  "projectID": "<sha1>",
  "title": "Title or null",
  "time": {"updated": 0, "archived": 0, "viewed": 0},
  "location": {"directory": "C:\\absolute\\path"},
  "model": {"id": "model", "providerID": "provider", "variant": "optional"},
  "parentID": null,
  "agent": "optional"
}
```

`time.archived` и `time.viewed` включаются только при наличии значения; `model` и `agent` — только если DSH вернул их проекцию.

| Метод и путь | Тело/параметры | Ответ и поведение |
| --- | --- | --- |
| `GET /api/session` | `limit,order,cursor,parentID,archived,search` | `{data:Session.Info[],cursor}`. |
| `POST /api/session` | `id?`, `location.directory?`, `agent?`, `title?`, `model?` | `{data:Session.Info}`. Создаёт сессию DSH. `id` клиента передаётся в DSH как `sessionId`; если DSH его канонизировал, мост запоминает алиас. Повтор с существующим `id` возвращает её. `parentID != null` — `501`. |
| `GET /api/session/active` | — | `{"data":{"<sessionId>":{"type":"running"}}}` только для выполняющихся сессий. |
| `GET /api/session/<id>` | — | `{data:Session.Info}`; `404 SessionNotFoundError`. |
| `PATCH /api/session/<id>` | `title?`, `archived?`, `model?`, `agent?`, `metadata?` | `204`. Непустой `title` переименовывает; пустой — no-op. `archived` архивирует/восстанавливает через DSH. Модель и агент применяются теми же правилами, что отдельные маршруты. `metadata` принимается, но не сохраняется. |
| `DELETE /api/session/<id>` | — | Сначала проверяется наличие сессии (`404 SessionNotFoundError`). `204` для холодной сессии: удаляет её и дочерние средствами DSH, для каждого удалённого id публикует `session.deleted`. Живая сессия DSH (`SessionAlreadyOwnedError`/`WorkspaceSessionReleaseTimeoutError`) → `409 ConflictError`, данные остаются. Отдельное удаление subagent-сессии (`WorkspaceSessionDeleteOriginError`) → `409 ConflictError`. Persistence без поддержки удаления (`WorkspaceSessionDeleteUnsupportedError`) → `501 NotImplementedError`. Неизвестная стороне DSH сессия (`WorkspaceUnknownSessionError`) → `404 SessionNotFoundError`. |
| `POST /api/session/<id>/prompt` | `id?`, `text`, `files?`, `delivery?`, `resume?` | `{data:{id,sessionID,time:{created},type:"user",payload:{text,files?},delivery}}`. `text` обязателен как строка; пустой допустим при наличии изображения. `delivery`: `steer` (по умолчанию) или `queue`. `resume:false` — `501`. |
| `POST /api/session/<id>/interrupt?resume=true` | Пустое тело; query не влияет на поведение | Top-level `{"interrupted":true|false}` (без `data`) после `sessionController.cancel`. Android и iOS передают `resume=true`; мост этот параметр игнорирует. |
| `POST /api/session/<id>/agent` | `{"agent":"<id>"}` | `204`. Агент меняется **только у пустой сессии до первого хода**; иначе `409 ConflictError`, если это другой агент. |
| `POST /api/session/<id>/model` | `{"model":{"id","providerID","variant?"}}` | `204`. `variant` — reasoning effort DSH; `default` не передаётся. |
| `POST /api/session/<id>/fork` | `{}` | `{data:Session.Info}` новой сессии. DSH выбирает последнюю завершённую точку. Любые поля точной границы (`atSeq` и т. п.) дают `501`. |
| `POST /api/session/<id>/view` или `/viewed` | `{"idle":<number>?}` | `204`. Хранит максимальный watermark прочтения в памяти до перезагрузки. |
| `POST /api/session/<id>/background` | пустое тело | `204`. Безопасный no-op: выполнение уже идёт в DSH. |
| `POST /api/session/<id>/wait` и `POST /api/experimental/session/<id>/wait` | пустое тело | Долгий опрос: `204`, когда сессия не выполняется; `408 WaitTimeoutError`, если DSH сообщил timeout или сработал предел моста (~22,5 с). Клиент повторяет запрос. |

`files` в `prompt` принимает встроенные изображения двумя формами: `{uri:"data:image/<png|jpeg|webp|gif>;base64,...",name?}` или `{data:"<base64>",mime:"image/...",name?}`. Если изображение не распознано ни одной из двух форм, `data:`-URI с не-image MIME даёт `400`, а нераспознанный `data:image/...` или объект с не-image `mime` молча игнорируются. Не-data ссылки и `media:` не реализованы и игнорируются. Изображения сохраняются как вложения DSH.

`agents`, `skills` и `metadata` в `prompt` принимаются, но не используются: упоминания не активируют агента или навык, `metadata` не сохраняется и не возвращается в истории.

Неподдерживаемые действия `command`, `compact`, `revert`, `move`, `generate`, а также `GET /api/experimental/session/<id>/export` возвращают `501`. `GET /api/session/<id>/permission` и `/form` отдают `{"data":[]}`, а их `POST` — `501`.

Очередь: `GET /api/session/<id>/inbox` всегда возвращает `{"data":[]}`, потому что очередь DSH не отражается как очередь OpenCode. `DELETE`/`PATCH` элемента inbox — `501`. При этом `delivery=queue` действительно передаётся в DSH.

Удаление ограничено самим DSH: его `workspaceRegistry.deleteSession` предназначен для холодных сессий, а использованная сессия остаётся живой в Host, пока DSH не освободит её holder (например, при перезапуске Host). В интерфейсе установленного DSH удаление сессий вообще не предусмотрено, доступны архивация и восстановление. Мост не обходит это ограничение и не удаляет файлы вручную; `DELETE` живой сессии — честный `409`, а не тихий перенос в архив. Отдельное удаление subagent-сессии возвращает `409 ConflictError`; persistence без поддержки удаления — `501 NotImplementedError`; неизвестная стороне DSH сессия — `404 SessionNotFoundError`.

### История

| Метод и путь | Параметры | Ответ |
| --- | --- | --- |
| `GET /api/session/<id>/message` | `limit`, `order=asc|desc` (по умолчанию `desc`), `cursor`, `type?` | `{data:Message[],cursor}`. `cursor` нельзя сочетать с `order`; фильтр `type` проверяется по известным типам OpenCode. |
| `GET /api/session/<id>/message/<messageId>` | — | `{data:Message}` или `404 MessageNotFoundError`. |

Мост отдаёт три вида сообщений:

```json
{"id":"msg_...","type":"user","text":"Hello","files":[{"data":"<base64>","mime":"image/png","name":"image-1"}],"time":{"created":0}}
{"id":"msg_...","type":"assistant","content":[{"type":"text","text":"pong"}],"time":{"created":0},"tokens":{"input":1,"output":1,"reasoning":0,"cache":{"read":0,"write":0}},"model":{"id":"...","providerID":"..."},"agent":"cordis"}
{"id":"idle_...","type":"idle","outcome":"succeeded","time":{"created":0}}
```

У assistant `content` может содержать `{"type":"text","text":...}`, `{"type":"reasoning","text":...}` и `{"type":"tool","id","name","state","time"}`. `state` имеет `status: "running"|"completed"|"error"` и `input` (разобранный JSON аргументов; невалидный JSON остаётся строкой). У завершённого вызова есть `content`, времена выполнения, при наличии — `metadata` и `error`. Оборванный tool без результата получает `status:"error"` с типом `aborted`/`missing-result`. `idle.outcome` — `succeeded|failed|interrupted`; при `failed` есть `error:{message,type}`.

Пользовательское сообщение имеет `id`, равный `id` запроса `prompt` (DSH `source.rpcId`). У assistant id детерминирован: `msg_` + первые 24 hex SHA-1 от `("assistant",sessionId,turn,step,attemptOrdinal)`, где `attemptOrdinal` — число предыдущих `assistant/attempt` для того же `turn+step` (с нуля). Одни и те же правила применяются к live-потоку и к `assistant/message` в журнале, поэтому потоковая карточка примиряется с историей. `idle_` — хэш от session id, turn и seq события `turn/end`.

В историю попадают только сообщения текущей поверхности DSH (`readSurface`) и только пользовательские события с `source.kind === "user"`. Служебный контекст, synthetic/system/skill/shell и compaction в ленту сообщений не попадают. Результаты инструментов вкладываются в `tool.state` соответствующего assistant-сообщения; отдельными сообщениями они не выводятся. Вложения assistant-изображений не поддерживаются. Сообщения сортируются по возрастанию `seq` DSH и затем разворачиваются для `order=desc`.

## 4. SSE

`GET /api/event` требует Basic, сразу отвечает `200 text/event-stream` и отдаёт кадры:

```text
data: {"id":"evt_<uuid>","type":"server.connected","data":{}}

data: {"id":"evt_<uuid>","type":"session.text.delta","data":{"sessionID":"...","assistantMessageID":"...","ordinal":0,"delta":"pong"}}

: heartbeat
```

Первое событие — `server.connected` (отправляется даже при фильтре). `?types=<type>` можно повторять; фильтруются все события, кроме начального. `: heartbeat` уходит при простое каждые 10 секунд по умолчанию. Кадры не имеют SSE `id`, журнал доставленного не хранится, `Last-Event-ID` не поддерживается; при подключении воспроизводится только текущее незавершённое состояние ответа, а полную историю клиент перечитывает через `/message`. Переполнение очереди медленного клиента (4096 событий/4 МиБ) разрывает поток, чтобы не блокировать мост.

Основные события:

| Семейство | `type` | `data` |
| --- | --- | --- |
| Жизненный цикл | `session.created`, `session.renamed`, `session.archived`, `session.unarchived`, `session.deleted`, `session.forked`, `session.viewed` | `sessionID`; `created` может содержать `parentID`, `renamed` — `title`, `forked` — `parentID`, `viewed` — `idle`. |
| Выборы и фон | `session.model.selected`, `session.agent.selected`, `session.retry.scheduled` | `sessionID`; у выбора модели есть `model`, у агента — `agent`. |
| Выполнение | `session.execution.started`, `session.execution.succeeded`, `session.execution.failed`, `session.execution.interrupted` | `sessionID`; у interrupted — `reason`. |
| Шаги | `session.step.started`, `session.step.ended`, `session.step.failed` | `sessionID`, `assistantMessageID`. |
| Контент | `session.message.content.updated` | `sessionID`; сигнал перечитать сообщения. |
| Текст | `session.text.started`, `session.text.delta`, `session.text.ended` | `sessionID`, `assistantMessageID`, `ordinal`; у delta — `delta`, у ended — полный `text`. |
| Reasoning | `session.reasoning.started`, `session.reasoning.delta`, `session.reasoning.ended` | те же поля, что у текста. |
| Инструменты | `session.tool.input.started`, `session.tool.input.delta`, `session.tool.input.ended`, `session.tool.called` | `sessionID`, `assistantMessageID`, `id`; started добавляет `name`, delta — `delta`, ended — полный `text`, called — разобранный `input`. |
| Сжатие контекста | `session.compaction.started`, `session.compaction.ended`, `session.compaction.failed` | `sessionID`; failed добавляет `error.message`. |

`session.idle` (`{"sessionID":...}`) — дополнительный кадр из серверного OpenAPI. Мост публикует его после execution-события, но официальные Android и iOS в исследованном срезе его не обрабатывают и завершают ход по `session.execution.succeeded`/`.failed`/`.interrupted`.

Live-события группируются по `chunk.index` потока DSH — индексу блока контента, а не по номеру кадра транспорта. Поэтому reasoning, текст и tool с разными индексами не склеиваются в одну часть. При завершении шага или начала нового attempt незавершённые live-части закрываются; состояние живёт в памяти и не сохраняется. События только уведомляют; источником истины для UI остаются REST-запросы истории/сессий.

SSE моста — мобильно совместимое подмножество, а не полная схема `V2Event` 2.4.2: конверт содержит только `id`, `type`, `data` (без `created`/`durable`); `session.execution.failed` и `session.step.failed` не несут `error`; `session.message.content.updated` — расширение, отсутствующее в публичном `V2Event` 2.4.2. Мобильные клиенты из `docs/research` эти упрощения и расширение обрабатывают; строгий клиент, проверяющий OpenAPI 2.4.2, поток не примет.

## 5. Маппинг на DSH

| OpenCode-сущность | Источник DSH |
| --- | --- |
| Проект | `workspaceRegistry.list()`, `cwd` сессий и разрешённый каталог по умолчанию; `id` — SHA-1 канонического пути. |
| Сессия | `sessionController.list()/create()/rename()`; title/model/agent берутся из проекций `sessionSummary`, `archived` — из `workspaceRegistry.archivedSessionIds`, `viewed` — память моста. |
| Агент | `agentPresets.remoteExportList()`; поле `mode` всегда `primary`. |
| Провайдер/модель | `modelController.catalog()`; только `routableProviders`; reasoning efforts → `variants`, выбор → `sessionController.selectModel`. |
| История | `sessionQuery.readSession()` (полный журнал для tool/usage/ids) + `readSurface()` (какие сообщения показывать); вложения — `sessionController.attachment()`. |
| Prompt | `sessionController.prompt({requestId: body.id, sessionId, mode: delivery, content})`. |
| Стоп | `sessionController.cancel()`. |
| Ожидание | `sessionController.wait({sessionId, timeoutMs:20000})`. |
| Создание/форк | `sessionController.create/fork`. |
| Удаление/архив | `workspaceRegistry.deleteSession/archiveSession/unarchiveSession`. |

## 6. Отличия от настоящего OpenCode

- Версия и часть DTO подогнаны под клиентов; серверных сущностей OpenCode (полный конфиг, плагины, команды, MCP, PTY, job, permissions, forms) нет. Пустые списки означают «не поддерживается», а не «пусто в DSH». `/api/mcp` при этом не реализован и отвечает `404 NotFoundError`. Соответствующие изменяющие операции возвращают `501`.
- Спаривание вынесено на отдельную loopback-страницу. `POST /api/pair` отсутствует, браузерный cookie-вход не реализован, устройство получает только JSON-токен Basic.
- Очередь DSH не проецируется в inbox; `queue`/`steer` передаются, но редактировать или отменять конкретный ожидающий элемент через OpenCode API нельзя.
- `DELETE /api/session/<id>` удаляет только холодную сессию DSH (`204`, вместе с дочерними). Живая сессия удерживает write-handle, поэтому её удаление требует освобождения со стороны DSH (в текущей версии — вплоть до перезапуска Host) и возвращает `409 ConflictError` (`SessionAlreadyOwnedError` или `WorkspaceSessionReleaseTimeoutError`), без частичного удаления. Отдельное удаление subagent-сессии запрещено (`WorkspaceSessionDeleteOriginError`, `409`); persistence без поддержки удаления даёт `501 NotImplementedError`; неизвестная стороне DSH сессия — `404 SessionNotFoundError`. Архивация через `PATCH archived` работает независимо.
- Агент назначается только до первого хода; fork — только от последнего завершённого хода. `metadata` не сохраняется. Сам факт архива хранит DSH, но точное `time.archived` и отметка `viewed` живут в памяти моста.
- Вложения ограничены встроенными изображениями во входящем prompt; файловых маршрутов, PDF/офисных документов, загрузки файлов и изображений в ответах assistant нет.
- SSE не является журналом событий: нет `id:`/`Last-Event-ID`, нет воспроизведения завершённого хода. Live-поток — перевод `agent/assistant-stream`, durable-история — перевод журнала DSH.
- `/api/session/active` строится по `running` из списка DSH, а не по отдельному реестру OpenCode. `/api/info.capabilities` сообщает только `persistentPty:false`; остальные capability-поля OpenCode отсутствуют.
- `view`/`viewed` и `archivedAt` живут в памяти моста; после его перезагрузки `viewed` теряется, а `time.archived` может быть заменён временем обновления сессии. Токены и коды спаривания тоже теряются.

## 7. Состояние проверки

| Уровень | Что проверено | Ограничения |
| --- | --- | --- |
| Интеграционные тесты | `node --test test\\bridge.test.js`: 7 тестов, 7 pass. Покрыты спаривание/auth, каталоги, сессии, prompt/model/agent/fork/wait/interrupt, durable-история и вложения, SSE live, reconciliation id, повтор текущего незавершённого live-состояния при подключении (не журнальный replay), фильтр и heartbeat. | DSH заменён контролируемым fake; реальный сетевой клиент и iOS не участвуют. Особые исходы `DELETE`, кроме `SessionAlreadyOwnedError` (он покрыт fake-DSH-тестом), — `WorkspaceSessionReleaseTimeoutError` (409), `WorkspaceSessionDeleteOriginError` (409), `WorkspaceSessionDeleteUnsupportedError` (501) и `WorkspaceUnknownSessionError` (404) — подтверждены только чтением кода. Живое наблюдение DSH подтверждает итог `409` для живой сессии, но не различает две внутренние ветки; холодное удаление проверено только на fake-DSH. |
| Живой DSH | `/api/info`, `/api/agent` (5 пресетов), `/api/model` (19 моделей), `/api/project` (3 проекта), список сессий, создание сессии, prompt с реальной моделью, SSE до `session.execution.succeeded` (мост также эмитировал `session.idle`), совпадение live/durable id, чтение истории, `wait` `204` после простоя. `DELETE` живой сессии: `409 ConflictError`, сессия остаётся `200`. `PATCH archived:true`: `204`, после чего сессия скрыта из списка `archived=false` и видна при `archived=true`. | Проверки выполнялись на установленном локальном профиле `desktop`; конкретные названия/числа зависят от профиля. Удаление холодной сессии вживую не проверялось: обе использованные тестовые сессии оставались живыми; этот путь покрыт интеграционным тестом с fake-DSH. |
| Android release | Официальное приложение `ai.opencode.mobilecode` 0.9.16 на эмуляторе: pair через поддерживаемый deep link (подтверждение на экране), загрузка проектов, создание сессии, отправка текста, отображение потокового ответа `pong`; API/DSH-журнал содержат `user`, `assistant`, `idle(succeeded)` с тем же текстом; ранее созданная тестовая сессия открылась в клиенте с сохранённой историей. | На странице присутствует SVG-элемент QR-кода; тест проверяет только наличие такого элемента, но не декодирует QR. Корректность закодированного QR камерой или декодером не проверялась. Pairing проверен эквивалентной deep-link-доставкой. Проверены основная лента и история, не все экраны настроек. |
| OpenTunnel | Необязательный helper создал отдельный туннель и направил его корневой маршрут на API моста `127.0.0.1:4096`. Через публичный HTTPS-адрес: анонимный `/api/info` вернул `401`; страница спаривания с origin туннеля содержала этот HTTPS-адрес; одноразовый код, выданный страницей, успешно погашен через туннель; аутентифицированные `/api/info`, `/api/project` и список сессий вернули `200`. | Мобильное приложение через туннель не запускалось: живая проверка Android выше шла по локальному/эмуляторному пути. Через туннель опубликован только API; страница спаривания `4196` остаётся loopback-only. |
| iOS | Статический разбор исходников и форматов в `docs/research/ios-protocol.md`; реализация учитывает эти схемы. | Реальный iOS-клиент не запускался: нужны macOS/устройство или симулятор. Runtime-подтверждения для iOS нет. |

Две тестовые сессии, созданные во время проверки, заархивированы в профиле `desktop`: они скрыты из обычного списка и доступны в архиве. Удалить их без остановки DSH Host нельзя, потому что использованная сессия остаётся живой и удерживает write-handle; после остановки/перезапуска DSH, когда сессии станут холодными, удаление можно будет повторить штатным `DELETE` (вживую путь холодного удаления не проверялся). Постоянных учётных данных, тестовых токенов или pairing-кодов в репозитории нет.
