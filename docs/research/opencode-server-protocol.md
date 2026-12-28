# OpenCode Server v2: протокол для совместимого эмулятора

> Статус: исследование завершено. Контракт сверен с исходниками сервера
> **2.4.2** и его OpenAPI; отдельно описаны ожидания мобильного клиента и
> минимальный объём эмулятора. Живой сервер не запускался — границы проверки
> см. в разделе 13.

## 0. Источники, версии и границы

| Что | Значение |
| --- | --- |
| Установленный сервер | `opencode v2.4.2` (`@opencode/cli` 2.4.2, npm global) |
| Тег исходников сервера | `v2.4.2`, коммит `fc31a485317970bcf6be7b431a9830aaef875731` |
| Репозиторий сервера | `https://github.com/anomalyco/opencode` |
| Машинный контракт | `packages/protocol/openapi.json` из этого тега: OpenAPI 3.1.0, **152 пути**, **542 схемы** в `components.schemas` |
| Мобильный клиент для сверки | `https://github.com/anomalyco/opencode-mobile`, ветка `dev`, локальный коммит `62b6841b7fc8c8ef0754608f033b93c845baee7c` |
| Рассматриваемая поверхность | HTTP API `/api/*`, pairing `/auth/connect/:code`, SSE `/api/event` |

Пользовательские `%APPDATA%\opencode`, `%USERPROFILE%\.config\opencode`,
установленный сервис и существующие сессии не изменялись. **Живой сервер в
исследовании не запускался**: контракт ниже получен из точных исходников
`v2.4.2` и его OpenAPI. Примеры — синтетические, собранные по схемам, а не
снятые с живого сервера. Это ограничение указано в разделе 13.

Ссылки на исходники ниже используют коммит тега. Короткая форма:
`https://github.com/anomalyco/opencode/blob/fc31a485317970bcf6be7b431a9830aaef875731/<path>#L<line>`.

Термины:

- **Durable message** — запись, которую возвращает `GET .../message`. Это уже
  не V1-сообщение с массивом `parts`.
- **Inbox item** — принятая, но ещё не доставленная агенту работа. `POST
  .../prompt` возвращает именно её.
- **Location** — каталог, в котором выполняется запрос. Большинство
  каталоговых (agent/model/config/...) маршрутов принимает
  `?location[directory]=...`; сессионные маршруты получают location из сессии.

## 1. Краткие выводы для эмулятора

1. **V1-протокола здесь нет.** Современный сервер не отдаёт `parts` в
   сообщениях и не использует старые маршруты вида
   `/session/:id/message` без `/api`. Мобильный `AGENTS.md` прямо запрещает
   V1 fallback. Эмулятор должен реализовать `/api/*` v2.
2. **Аутентификация — HTTP Basic, username всегда `opencode`.** При
   настроенном пароле без неё отвечает `401 UnauthorizedError`. Pairing-токен
   используется как пароль в Basic, а не как Bearer-токен.
3. **Токен выдаёт pairing.** `POST /api/pair` (с паролем) создаёт одноразовый
   код, `GET /auth/connect/:code` без аутентификации меняет его на токен
   сессии. Мобильный клиент вызывает именно второй маршрут и получает JSON
   `{token}`.
4. **`POST .../prompt` асинхронен.** Он возвращает `{data: Inbox.User}`, а не
   ответ ассистента. Ответ ассистента приходит событиями SSE и после
   завершения доступен в `GET .../message`.
5. **Клиент сам придумывает ID.** Мобильный клиент присылает `id` сессий
   (`^ses`) и сообщений (`^msg_`); сервер обязан принять клиентский ID и
   обеспечивать идемпотентность повтора промпта. Нельзя перегенерировать ID
   "своей" схемой.
6. **Пагинация курсорная и непрозрачная.** Мобильный клиент не разбирает
   курсор. Всегда возвращайте объект `cursor` (даже пустой), а страницы — в
   запрошенном порядке.
7. **SSE — только `data:`-кадры.** Ни `event:`, ни `id:`, ни `retry:` сервер
   не пишет. Первый кадр — `server.connected`. Переподключение без replay:
   историю нужно восстанавливать через `/message`.
8. **Каталоги обёрнуты в `{location,data}`**, а `/api/project` возвращает
   голый массив. `/api/session/active` возвращает `{data:{...}}`; в 2.4.2
   единственный статус — `running`.
9. **Лимит вложения — 20 MB**, приём идёт через `uri` (`file:`, `data:`,
   `media:`), а в durable-сообщении вложение хранится уже как base64
   `{data,mime,source}`.
10. **Мобильный клиент после каждой отправки вызывает
    `POST /api/experimental/session/{sessionID}/wait`.** Это отдельный
    long-poll с таймаутом 25 секунд; `204` означает простой. Маршрут нужен
    даже при работающем SSE: именно его успех запускает штатное обновление
    транскрипта после отправки.

## 2. Транспорт, CORS и защита от cross-site запросов

### 2.1 Общие свойства

- HTTP/1.1, JSON `application/json` с UTF-8, кроме SSE и redirect/plain-text
  ответов pairing.
- API живёт в корне origin, без версионного префикса: `/api/info`, `/api/session`.
- Мобильный клиент при каждом запросе заменяет path и query сохранённого
  адреса (`OpenCodeServer.endpoint`), поэтому API должно быть доступно в
  корне origin. Проксирование под префиксом (`https://host/opencode/api/...`)
  мобильный клиент не поддерживает.
- ID путей типизированы: `Session.ID` соответствует `^ses`;
  `Session.Message.ID` — `^msg_`. Проверка выполняется схемой запроса: ID
  другого вида даёт `400`.
- Тело ошибки — JSON с обязательным `_tag` и `message` (см. раздел 10).
- Успешные ответы обёрнуты по-разному и это не универсально: `{data}`, `{data,cursor}`,
  `{location,data}` или голый объект/массив. Смотрите каждый маршрут.
- Сервер отвечает сжатием (`HttpMiddleware.compression`) и CORS-заголовками
  `HttpMiddleware.cors` (maxAge 86400) — см. `packages/server/src/process.ts`.

### 2.2 CORS

Разрешённые origin'ы задаются в `packages/server/src/cors.ts`:

- любой `http://localhost:*` и `http://127.0.0.1:*`;
- `oc://renderer`;
- `tauri://localhost`, `http://tauri.localhost`, `https://tauri.localhost`;
- любой `https://*.opencode.ai` (включая apex `opencode.ai`);
- дополнительно `--cors` / `options.cors`;
- отсутствие Origin допустимо;
- Origin с тем же `host`, что у запроса, допустим.

CORS и проверка источника — разные вещи. `packages/server/src/request-site.ts`
отклоняет `/api/*`, если браузер пометил запрос `Sec-Fetch-Site: cross-site`
или `same-site`:

- `Sec-Fetch-Mode: navigate` отклоняется всегда;
- иначе отклоняется, если есть Origin и он не разрешён и не совпадает с Host;
- запросы без `Sec-Fetch-*` (CLI, SDK, нативный мобильный клиент) проходят;
- путь `/api/experimental/artifacts/:id/view` исключён.

Ответ — `403`:

```json
{ "_tag": "ForbiddenError", "message": "Cross-site requests to the API are not allowed" }
```

Практика для эмулятора: мобильный клиент не полагается на CORS. Достаточно
не отклонять запросы без `Sec-Fetch-*`. Если эмулятор будет вызываться из
браузера, нужно повторить список или явно настроить разрешённый origin.

### 2.3 Адреса и порты настоящего сервера

- `ServerProcess.start` требует непустой пароль (иначе ошибка
  `Missing server password`). По умолчанию bind — `127.0.0.1`.
- Если порт не задан, сервер слушает первый свободный начиная с **4096**;
  при явном порте — ровно он.
- Фоновый сервис CLI использует отдельный порт канала: на Windows
  `0x70DE` = **28894**, на остальных платформах `0xC0DE` = **49374**.
  Это не порт `opencode serve` по умолчанию.
- При bind на wildcard (`0.0.0.0`/`::`) `GET /api/info` перечисляет loopback
  и все не-internal адреса того же семейства. При явном hostname
  возвращается один URL. Без wildcard LAN-адрес в `urls` не появится.

## 3. Аутентификация

Реализация: `packages/server/src/auth.ts`,
`packages/server/src/middleware/authorization.ts`.

### 3.1 Basic

- Username всегда **`opencode`**, сравнение точное.
- Пароль берётся из конфигурации сервера. Управляемые/CLI-серверы всегда
  имеют непустой пароль; если пароль пуст или не задан, проверка выключена.
- Принимается HTTP Basic (`Authorization: Basic ...`, схема
  регистронезависима). Пароль может быть обычным паролем сервера **или**
  токеном сессии, выданным pairing.
- При неверных данных — `401` с `_tag: "UnauthorizedError"` и сообщением
  `Authentication required`.
- `WWW-Authenticate: Basic realm="Secure Area"` добавляется только если нет
  `Sec-Fetch-Mode` или он равен `navigate`; fetch из браузера без challenge.
- Вместо Basic также работает query-параметр `auth_token`: это Base64 от
  строки `opencode:<пароль или токен>` (без префикса `Basic`). Если
  `auth_token` присутствует, он имеет приоритет над Basic.
- Cookie `opencode_session_<port>` (или `opencode_session` без порта в Host)
  даёт доступ только same-origin запросу: при наличии Origin его Host должен
  совпадать с Host запроса. Иначе cookie игнорируется.

URL с токеном в query попадает в логи и историю; мобильный клиент его не
использует.

### 3.2 Токен сессии

- TTL **30 суток**.
- Формат: `<expiresEpochSeconds>.<signature>`, подпись — base64url
  HMAC-SHA256; ключ — HMAC-SHA256(пароль, `"opencode-session-v1"`).
- Проверка подписи timing-safe и срока.
- Смена пароля инвалидирует все выданные токены, потому что ключ производен
  от пароля.
- Мобильный клиент не проверяет подпись и подставляет токен как пароль
  Basic. Однако он отдельно распознаёт pairing-токен регулярным выражением
  `^[0-9]{10,}\.[A-Za-z0-9_-]{20,}$` (`OpenCodeServer.usesPairingToken`) и
  по этому признаку сообщает пользователю, что пароль — токен и заменять его
  нужно новым pairing-кодом. Эмулятору стоит выдавать токен именно такой
  формы (`<10 и более цифр>.<base64url длиной от 20>`), а не произвольную
  строку: Basic-аутентификация будет работать с любой, но UI потеряет эту
  семантику. Если нужна совместимость с cookie-входом браузера и
  CLI-проверками, можно реализовать и полную HMAC-схему выше.

### 3.3 Pairing

| | |
| --- | --- |
| Создать код | `POST /api/pair`, **требует аутентификации**, тело не нужно |
| Ответ | `200 {"code":"<base64url>","expires_in":300}` |
| Обменять код | `GET /auth/connect/{code}`, **без аутентификации** |
| Обмен без HTML | `200 {"token":"<session token>"}` |
| Обмен браузером | `302 Location: /` и `Set-Cookie` |
| Код | 16 случайных байт base64url (~22 символа) |
| TTL | 5 минут |
| Одноразовость | да, успешное `consume` удаляет код; ёмкость хранилища 1000 |

Код потребляется до выдачи токена. Для браузера (`Accept` содержит
`text/html`) дополнительно ставится cookie:

```http
Set-Cookie: opencode_session_<port>=<token>; Path=/; HttpOnly; SameSite=Lax; Max-Age=2592000
```

Неуспешный обмен:

- не браузер — `401 {"_tag":"UnauthorizedError","message":"Pairing link expired or already used"}`;
- браузер — `401 text/plain`: `This pairing link expired or was already used. Run \`opencode pair\` to get a new one.`

В v2.4.2 `PairingSession` содержит только `token`. Поля `device` в ответе
сервера нет. Мобильный клиент умеет читать `device.name`, но считает его
необязательным; имя сервера при pairing он предпочитает брать из `name`
в самом QR-коде.

**Как pairing проходит у мобильного клиента** (`ios/OpenCode/Server/OpenCodePairingLink.swift`,
`OpenCodeClient+Connection.swift`, `OpenCodeClient+Requests.swift`):

1. QR/ссылка декодируется в `{origin, code, alternateOrigins, name?}`.
   Поддерживаются: JSON `{code, urls:[...], name?}`, deep link
   `opencode://pair?code=...&url=...`, `https://opencode.ai/pair#<base64url>`,
   обычная ссылка `<origin>/auth/connect/<code>`.
2. QR только с loopback-адресами отклоняется: телефон до него не дотянется.
3. Мобильный шлёт `GET /auth/connect/<code>` **анонимно** и с ожиданием
   JSON. Код одноразовый, поэтому запрос не повторяется и не следует
   редиректам. Если в коде несколько адресов, они пробуются конкурентно;
   успешный ответ отменяет остальные попытки.
4. Полученный `token` сохраняется как пароль сервера; далее все запросы —
   Basic с `opencode:<token>`.
5. После этого он запрашивает `/api/info` и может взять дополнительные
   reachable-адреса из `urls`.

Следствие для эмулятора: pairing-код должен быть атомарно одноразовым, а
успешный обмен должен вернуть JSON, не HTML. Для отладки с телефона сервер
должен быть доступен по LAN/туннелю; loopback-only pairing мобильный клиент
специально отвергает.

### 3.4 Что ещё требует внимания

- Пароль не хранится в сессии. Его задают при запуске/сервисе и передают
  клиенту при первом подключении.
- В OpenAPI все `/api/*` операции имеют `security: []`, а
  `components.securitySchemes` пуст. Это не значит "без авторизации":
  middleware вызывается до роутера в `ServerProcess.dispatch`. Формальную
  спецификацию безопасности для эмулятора нельзя брать из OpenAPI.
- `/api/info` проверяет авторизацию даже до готовности приложения: во время
  запуска он отдаёт статусную информацию только с корректным паролем.

## 4. Discovery: `/api/info`, location, project

### 4.1 `GET /api/info`

Ответ (`ServerInfo`), обязательны `version`, `pid`, `urls`, `paths`:

```json
{
  "version": "2.4.2",
  "pid": 12345,
  "hostname": "workstation",
  "urls": ["http://127.0.0.1:4096"],
  "paths": { "tmp": "C:\\Users\\user\\AppData\\Local\\Temp\\opencode" },
  "capabilities": { "persistentPty": true }
}
```

- `version` — версия приложения, иначе строка `"unknown"`.
- `pid` — PID процесса сервера.
- `hostname` — hostname ОС; в схеме nullable и не обязателен.
- `urls` — реальные адреса прослушивания, не шаблон.
- `paths.tmp` — временный каталог сервера.
- `capabilities.persistentPty` — доступность persistent PTY (nullable).
- Поля `device` нет. Отдельного `/health` в OpenAPI нет: готовность и
  идентичность клиент определяет через `/api/info`.

### 4.2 `GET /api/location`

Без параметра возвращает location по умолчанию; с
`?location[directory]=<absolute path>` — указанный. Ответ:

```json
{
  "directory": "/work/project",
  "project": {
    "id": "prj_...",
    "directory": "/work/project",
    "canonical": "/work/project"
  }
}
```

`project.id` — строка без ограничения pattern в OpenAPI. `canonical` —
абсолютный путь.

### 4.3 `GET /api/project`

Возвращает **голый массив** `Project[]`, без `{data}`. Query `archived=true`
включает архивные проекты; иначе архивные исключены.

Минимальный `Project`:

```json
{
  "id": "prj_...",
  "canonical": "/work/project",
  "time": { "created": 1767000000000, "updated": 1767000000000, "active": 1767000000000 },
  "sandboxes": []
}
```

Обязательны `id`, `canonical`, `time{created,updated,active}`, `sandboxes[]`.
Опциональны `vcs` (строка `^[a-z][a-z0-9._-]*$`), `name`, `icon{url?,override?,color?}`,
`commands{start?}`, `time.archived`.

## 5. Сессии

### 5.1 `Session.Info`

Обязательные поля:

| Поле | Тип/смысл |
| --- | --- |
| `id` | строка, `^ses` |
| `projectID` | ID проекта |
| `cost` | число (USD) |
| `tokens` | `{input,output,reasoning,cache{read,write}}`, все числа |
| `time.created`, `time.updated` | числа, epoch ms |
| `location` | `{directory, workspaceID?}` |

Опциональные: `parentID`, `fork{sessionID,boundary}`, `agent`, `model` (`{id,providerID,variant?}`),
`outcome` (`succeeded|failed|interrupted`), `time.busy`, `time.idle`, `time.viewed`,
`time.archived`, `title`, `subpath`, `metadata` (JSON-объект), `permissions`,
`revert`.

Важно: **нет** полей верхнего уровня `status` и `directory`. Статус исполнения
берётся из `/api/session/active` и событий, каталог — из `location.directory`.

### 5.2 `GET /api/session` — список, фильтры, курсоры

Query:

| Параметр | Правило |
| --- | --- |
| `limit` | положительное целое; по умолчанию **50** |
| `order` | `asc` (старые сначала) или `desc` (новые сначала, по умолчанию) |
| `search` | поиск только по `title`, без учёта регистра; `%` и `_` — wildcard |
| `parentID` | ID родителя; литерал `null` — только корневые сессии |
| `archived` | `true` — только архивные, `false` — только неархивные; отсутствие — все |
| `directory` | точный абсолютный путь каталога сессии |
| `project` | ID проекта |
| `subpath` | относительный путь сессии внутри проекта; используется вместе с `project` |
| `cursor` | непрозрачный курсор из `cursor.previous`/`cursor.next` |

Поведение:

- Сортировка — по `time.updated`, затем по `id` (в том же направлении).
- При передаче `cursor` фильтры берутся **из курсора**, остальные query-фильтры
  игнорируются. Новый `limit` уважается (по умолчанию 50).
- `cursor.previous` / `cursor.next` — направление относительно начала
  запрошенного порядка. Страница всегда возвращается в запрошенном порядке;
  для `previous` выборка идёт в обратную сторону, потом разворачивается.
- Курсоры `previous` и `next` присутствуют, если страница непуста, даже когда
  достигнут конец списка. Конца списка в ответе нет: клиент узнаёт о нём по
  пустой следующей странице.
- Курсор — base64url JSON с исходными фильтрами и якорем
  `{id,time,direction}`. Для эмулятора это внутренний формат; мобильный
  клиент его не декодирует. Важна только устойчивость между страницами.
- Некорректный курсор — `400 InvalidCursorError`.
- Если в качестве якоря указана несуществующая сессия/сообщение, страница
  пустая, а не ошибка.

Ответ:

```json
{
  "data": [ { "id": "ses_...", "projectID": "prj_...", "cost": 0, "tokens": { "input": 0, "output": 0, "reasoning": 0, "cache": { "read": 0, "write": 0 } }, "time": { "created": 1767000000000, "updated": 1767000000000 }, "location": { "directory": "/work/project" } } ],
  "cursor": { "previous": "<opaque>", "next": "<opaque>" }
}
```

`cursor` обязателен; значения `previous`/`next` nullable. В пустой странице
оба должны быть опущены/null.

### 5.3 `GET /api/session/active`

`200 {"data":{"ses_...":{"type":"running"}}}`. Ключ — ID сессии. Обязателен
префикс `^ses` из-за patternProperties. В v2.4.2 перечисление статусов
содержит только `running`; сессии, которых нет в ответе, простаивают.
Статуса `busy` в этой версии нет.

Сессия считается активной, только пока исполнение принадлежит **этому**
процессу сервера. После рестарта активность восстанавливается не сразу;
`GET /session/active` не заменяет чтение durable-истории.

### 5.4 Создание, чтение, изменение, удаление

| Метод и путь | Тело/результат |
| --- | --- |
| `POST /api/session` | необязательное тело `{id?,parentID?,title?,agent?,model?,location?,metadata?,permissions?}`; `200 {data: Session.Info}` |
| `GET /api/session/{sessionID}` | `200 {data: Session.Info}`, `404 SessionNotFoundError` |
| `PATCH /api/session/{sessionID}` | обновление title/agent/model/metadata/permissions/archived и т.п.; `204` без тела |
| `DELETE /api/session/{sessionID}` | `204`; удаляет и дочерние сессии |
| `POST /api/session/{sessionID}/fork` | форк с границей `before`/`through`; `200 {data: Session.Info}` |

- `id` при создании необязателен. Если он передан и сессия уже существует,
  возвращается существующая запись без изменений — повторы безопасны.
  Мобильный клиент обычно присылает ID сам.
- `parentID` создаёт дочернюю сессию в location родителя и игнорирует
  переданный `location`.
- `location` при создании — `{directory}`; без него сервер использует свой
  рабочий каталог. После создания сессия запоминает каталог.
- Дочерняя сессия после завершения присылает родителю результат
  (`<background-result kind="subagent">`) и будит его, если у родителя нет
  отложенного revert.
- Сессии можно перемещать (`move`) и менять location; в истории появляется
  `location-switched`. После location-операций читающего клиента стоит
  перечитать каталоги/сессии: это и есть причина, по которой мобильный
  клиент делает location-scoped чтения тяжёлыми.

## 6. Сообщения и пагинация

### 6.1 `GET /api/session/{sessionID}/message`

Query:

| Параметр | Правило |
| --- | --- |
| `limit` | положительное целое; по умолчанию **50** |
| `order` | `asc` или `desc` (по умолчанию **desc**, новые первыми) |
| `cursor` | из предыдущего ответа; **нельзя** сочетать с `order` |
| `type` | фильтр по типу до пагинации; допустимые значения перечислены ниже |

- `cursor` + `order` → `400 InvalidCursorError` с сообщением
  `Cursor cannot be combined with order`.
- Невалидный курсор → `400 InvalidCursorError` `Invalid cursor`.
- `type` в курсор **не** входит: клиент обязан передавать его на каждой
  странице.
- Порядок внутри сессии — по внутреннему `seq` (порядок появления), а не по
  времени. Страницы `previous`/`next` всегда возвращаются в запрошенном
  порядке.
- В списке только доставленные durable-сообщения. Элементы inbox сюда не
  попадают.
- Ответ:

```json
{ "data": [ /* Session.Message.Info */ ], "cursor": { "previous": "<opaque>", "next": "<opaque>" } }
```

Курсоры, как и для сессий, строятся от первого/последнего элемента непустой
страницы; явного признака конца нет.

`GET /api/session/{sessionID}/message/{messageID}` → `200 {data: ...}` либо
`404` (`SessionNotFoundError` / `MessageNotFoundError`). Особые заголовки
`experimental-media-uri` меняют формат вложений: сервер оставляет `media:`
ссылки вместо base64 (см. `wantsMediaRefs` и
`packages/protocol/src/groups/message.ts`); для базового эмулятора это
необязательно.

### 6.2 Типы сообщений v2.4.2

`Session.Message.Info` — размеченное объединение по `type`:

| `type` | Назначение и обязательные поля |
| --- | --- |
| `user` | `id`, `time.created`, `text`; опционально `files`, `agents`, `skills`, `metadata` |
| `assistant` | `id`, `time.created`, `agent`, `model`, `content[]`; опционально `time.firstToken/streamed/completed`, `snapshot`, `finish`, `rawFinish`, `native`, `cost`, `tokens`, `error`, `retry`, `metadata` |
| `synthetic` | `id`, `time.created`, `text`; опционально `description`, `metadata` |
| `system` | `id`, `time.created`, `text`; опционально `description`, `metadata` |
| `agent-switched` | `id`, `time.created`, `agent`; опционально `previous`, `metadata` |
| `model-switched` | `id`, `time.created`, `model`; опционально `previous`, `metadata` |
| `location-switched` | `id`, `time.created`, `location`; опционально `projectID`, `subpath`, `previous`, `metadata` |
| `skill` | `id`, `time.created`, `skill`, `name`, `text` |
| `shell` | `id`, `time.created`, `shellID`, `command`, `status`; опционально `exit`, `output`, `time.completed` |
| `compaction` | `id`, `time.created`, `status: running|completed|failed`, `reason: auto|manual`; `summary` у running/completed, `error` у failed; опционально `model`, `native`, `cost`, `tokens` |
| `idle` | `id`, `time.created`, `outcome: succeeded|failed|interrupted`; опционально `error` |

Допустимые значения query `type`:
`agent-switched, model-switched, location-switched, user, synthetic, system,
skill, shell, assistant, compaction, idle`.

Ключевые формы:

```json
{
  "id": "msg_01...",
  "time": { "created": 1767000000123 },
  "type": "user",
  "text": "Привет",
  "metadata": { "client": "example" }
}
```

```json
{
  "id": "msg_01...",
  "time": { "created": 1767000000200, "firstToken": 1767000000250, "completed": 1767000000700 },
  "type": "assistant",
  "agent": "build",
  "model": { "id": "gpt-example", "providerID": "example" },
  "content": [
    { "type": "reasoning", "text": "..." },
    { "type": "text", "text": "Ответ" },
    { "type": "tool", "id": "call_1", "name": "read", "state": { "status": "completed", "input": {}, "content": [{ "type": "text", "text": "..." }] }, "time": { "created": 1767000000300, "completed": 1767000000400 } }
  ],
  "finish": "stop",
  "cost": 0.0,
  "tokens": { "input": 0, "output": 0, "reasoning": 0, "cache": { "read": 0, "write": 0 } }
}
```

`content[]` ассистента использует типы `text`, `reasoning`, `tool`. У
инструмента состояния: `streaming{status,input}`, `running{status,input,metadata}`,
`completed{status,input,content}` (content минимум 1), `error{status,input,error}`.
`finish`: `stop|length|tool-calls|content-filter|error|unknown`.
Сообщения `compaction` в v2.4.2 — отдельный тип с `status`, а не V1 `parts`.

Для отображения транскрипта мобильный клиент использует и список сообщений,
и дельты SSE. Durable-сообщения должны быть согласованы с уже отправленными
событиями: после окончания стрима повторный `GET` обязан вернуть финальный
`content`/`time.completed`, иначе UI разойдётся с сервером.

## 7. Prompt, inbox, прерывание, вложения

### 7.1 `POST /api/session/{sessionID}/prompt`

Тело:

| Поле | Обязательно | Смысл |
| --- | --- | --- |
| `text` | да | текст пользователя |
| `id` | нет | клиентский `msg_...`; идемпотентность |
| `files` | нет | массив `PromptInput.FileAttachment` |
| `agents` | нет | упоминания агентов `{name, mention?}` |
| `skills` | нет | `{id, mention?}` |
| `metadata` | нет | объект, не показывается модели |
| `delivery` | нет | `steer` (по умолчанию) или `queue` |
| `resume` | нет | `false` — только положить в inbox, не запускать агента |

Ответ `200 {data: Session.Inbox.User}`:

```json
{
  "data": {
    "id": "msg_01...",
    "sessionID": "ses_...",
    "time": { "created": 1767000000123 },
    "type": "user",
    "payload": { "text": "Привет", "files": [], "metadata": {} },
    "delivery": "steer"
  }
}
```

- **Ответ означает только приём в inbox.** Описание операции прямо говорит:
  возврат происходит после постановки в очередь, а не после завершения агента.
  Для ожидания завершения сервер предлагает `POST /api/experimental/session/:sessionID/wait`
  или события `session.execution.*`; ответ затем читают через `GET .../message`.
- `delivery: "steer"` доставляется перед следующим вызовом модели, даже
  посреди работы. `queue` ждёт окончания текущей работы и доставляется по
  одному. По умолчанию — `steer`.
- `resume: false` не будит исполнителя. Сообщение будет доставлено при
  следующем запуске.
- Идемпотентность: тот же `id` в той же сессии с тем же типом возвращает
  исходный элемент (и при `resume: true` снова будит исполнителя). Повторное
  использование `id` в другой сессии или для другого типа/доставки даёт
  `409 ConflictError`.
- Неуспешный `Skill.LoadError` — `502`; неизвестный skill — `400
  InvalidRequestError` с `field: "skills"`; ошибка вложения — `400` с
  `field: "files"`.
- Ошибка подготовки до admission не создаёт durable-записей; staged revert
  применяется только после успешной подготовки и до постановки в inbox.
- Если сессия архивная, успешный пользовательский ввод её разархивирует.

### 7.2 Inbox

- `GET /api/session/{sessionID}/inbox` → `{data: Session.Inbox.Info[]}` без
  пагинации, **от старых к новым**. Включает user, synthetic, compaction, move.
- Элемент: `{id, sessionID, time.created, type, payload, delivery}`.
  `payload` у user — `{text, files?, agents?, skills?, metadata?}`.
- Доставленные user/synthetic переезжают в `session.message.list`; inbox и
  список сообщений не должны пересекаться.
- `PATCH /api/session/{sessionID}/inbox/{inboxID}` с телом
  `{"delivery":"steer"|"queue"}` → `204`. Смена на `steer` будит исполнение.
  Для уже доставленного/отменённого элемента либо при переводе в тот же
  режим возвращается `409 ConflictError` с сообщением вида
  `Pending input cannot change to <delivery>: <inboxID>`.
- `DELETE /api/session/{sessionID}/inbox/{inboxID}` → `204`. Отменяет ещё не
  доставленный элемент. Если элемент уже нельзя отменить (доставлен,
  отменён, не найден среди pending), это **не ошибка**: внутренний конфликт
  проглатывается, ответ всё равно `204`. `404` возвращается только когда нет
  самой сессии. Для мобильного это важно: отмена по кнопке идемпотентна.

### 7.3 `POST /api/session/{sessionID}/interrupt`

Ответ — **не обёрнут в `data`**:

```json
{ "interrupted": true }
```

- Query `resume=true` после остановки продолжает работу с ожидающими
  `steer`-элементами, compaction и move, но не с `queue`-сообщениями;
  `resume=false` оставляет их ждать следующего запуска. Мобильный клиент
  всегда передаёт `resume=true`.
- Поле `interrupted` относится к текущему процессу сервера: `true` — активное
  исполнение было прервано, `false` — в этом процессе у сессии ничего не
  исполнялось (в том числе если её исполняет другой процесс).

- Отдельного V1 `/abort` в v2 нет; остановка — `interrupt`.
- После прерывания durable-история и SSE должны сойтись: исполнение
  завершается `session.execution.interrupted`/`session.idle`, активная сессия
  пропадает из `/api/session/active`, а ожидающие элементы остаются по
  правилам `resume`.

### 7.4 Вложения

В prompt вложение — адрес, а не байты:

```json
{
  "uri": "file:///work/project/spec.md?start=1&end=40",
  "source": { "type": "uri", "uri": "file:///work/project/spec.md?start=1&end=40" },
  "name": "spec.md",
  "description": "Фрагмент ТЗ",
  "mention": { "start": 10, "end": 15, "text": "@spec" }
}
```

- `uri` обязателен. Поддерживаются `file:` (файл, каталог или фрагмент строк
  `start/end`), `data:` URL, а также `media:`-ссылка, которую вернул сервер.
- `source` — `{type:"inline"}` или `{type:"uri",uri}`.
- Лимит 20 MB. Каталог читается как отсортированный листинг.
- Сервер материализует вложение и сохраняет его в durable-сообщении как
  `Prompt.FileAttachment` с обязательными `data` (base64), `mime`, `source`.
  В prompt-запросе поля `data`/`mime` не передаются.
- Изображения png/jpeg/gif/webp/bmp нормализуются; остальные типы
  передаются провайдеру как есть.
- Мобильный клиент передаёт вложения в `files` как `data:` URL с `name`.
  Для изображений его собственный лимит — не более 16 штук, по 20 000 000
  байт каждое и не более 32 000 000 байт суммарно. После отправки эмулятор
  должен сохранить эти вложения в durable user-сообщении (`data` в base64),
  иначе картинки исчезнут из транскрипта после перечитывания.
- Для эмулятора, который не исполняет модели, достаточно честно принимать и
  сохранять `text`, `files` и `metadata`, синтезируя ответ ассистента; но
  контракт приёма URI и лимит нужно соблюдать, иначе мобильный клиент
  столкнётся с неожиданными `400`/`413` на вложениях.

### 7.5 Прочие входы в исполнение

- `POST .../command` — выполнить команду по имени; `204`. Использует те же
  файлы/упоминания и `delivery`. Неизвестная команда → `404`/`400` с
  соответствующими `_tag`.
- `POST .../generate` — одноразовая генерация текста без изменения истории
  (ответ `{data:{text,tokens,cost}}`); в v2.4.2 маршрут помечен как
  generate и может быть недоступен без настроенной модели.
- `POST .../shell` — запуск shell-команды, `POST .../compact` — сжатие.
- `POST /api/experimental/session/{sessionID}/wait` — ожидание завершения
  **именно этого** исполнения. Пока сессия исполняется в текущем процессе,
  запрос висит; когда она простаивает, сразу возвращает `204` без тела.
  Мобильный клиент использует его после каждой отправки (см. §11.3).
- `POST /api/session/{sessionID}/view` с телом `{"idle": <epoch ms>}` → `204`
  фиксирует, что пользователь увидел переход в простой, и порождает событие
  `session.viewed`. Для базового сценария необязателен, но нужен для
  корректных отметок непрочитанного в мобильном клиенте.
- Переключение агента/модели создаёт сообщения `agent-switched` /
  `model-switched` и события `session.agent.selected` / `session.model.selected`.
  Мобильный UI меняет выбранную модель немедленно, поэтому события и
  обновление `Session.Info` важнее, чем факт реального запуска модели.

## 8. SSE `/api/event`

Реализация: `packages/server/src/handlers/event.ts`,
`packages/server/src/event-feed.ts`.

### 8.1 Кадры и заголовки

```http
HTTP/1.1 200 OK
content-type: text/event-stream
cache-control: no-cache, no-transform
x-accel-buffering: no
x-content-type-options: nosniff
```

Формат каждого кадра:

```text
data: {"id":"evt_...","type":"session.text.delta","data":{"sessionID":"ses_...","assistantMessageID":"msg_...","ordinal":0,"delta":"При"}}

```

- **Нет** SSE-полей `event:`, `id:`, `retry:`. Имя события находится внутри
  JSON в `type`; идентификатор — в `id`.
- Первый кадр всегда `server.connected` с только что сгенерированным id и
  `data: {}`. Он отправляется даже при фильтре `types` (фильтр к нему не
  применяется).
- Пустые строки — разделитель кадров (`\n\n`).
- Каждые 15 секунд — комментарий `: heartbeat\n\n`. Это не событие.
- У коннекта нет replay: `Last-Event-ID` не обрабатывается; буфер —
  4096 событий на подписчика; переполнение завершает **только этого**
  подписчика, остальные продолжают получать поток.
- Query `types` — повторяемый фильтр: `?types=session.text.delta&types=session.idle`.
  Принимает значения из перечисления событий. Сервер кодирует события по
  схеме один раз и рассылает готовый JSON.

### 8.2 Конверт события

В v2.4.2 конверт события шире, чем просто `{id,type,data}`. Пример
durable-события:

```json
{
  "id": "evt_synthetic_0001",
  "created": 1767000000250,
  "type": "session.text.ended",
  "durable": {
    "aggregateID": "ses_synthetic_0001",
    "seq": 12,
    "version": 1
  },
  "data": {
    "sessionID": "ses_synthetic_0001",
    "assistantMessageID": "msg_synthetic_assistant_0001",
    "ordinal": 0,
    "text": "Готово."
  }
}
```

- `id` — `Event.ID` с префиксом `evt_`; `created` — время публикации;
  `metadata` — необязательный объект.
- `durable` есть у persisted-событий (начало/конец исполнения, шага, текста,
  inbox, изменения сессии) и отсутствует у промежуточных дельт.
  `aggregateID` для событий сессии — её ID; `seq` — монотонный номер в
  рамках агрегата; `version` — числовая версия схемы события (в 2.4.2
  встречаются 1 и 2, у перечисленных в этом разделе событий — 1).
- `location` — необязательное поле верхнего уровня с `{directory,
  workspaceID?}`. Для каталоговых событий (`agent.updated`,
  `model.updated`, `provider.updated` и др.) сервер его присылает, и
  мобильный клиент читает именно **верхнеуровневый** `location.directory`,
  чтобы инвалидировать каталог только для нужного каталога проекта. Внутри
  `data` этих событий полезной нагрузки, на которую опирается мобильный
  клиент, нет.
- Первый кадр потока — `server.connected` — особый: у него только `id`,
  `type` и `data: {}`, без `created` и `durable`.
- У мобильного декодера есть отдельная ветка для кадра с полем `_tag`: такой
  кадр считается ошибкой сервера и обрывает обработку. В публичном
  объединении `V2Event` v2.4.2 `_tag` нет; обычные события не должны его
  содержать.
- Мобильный клиент не использует `id`, `created`, `metadata` и `durable`:
  он декодирует `type`, `data` и (только для трёх каталоговых событий)
  верхнеуровневый `location`. Поэтому эмулятор может опустить часть
  формальных полей конверта без поломки мобильного UI, но для совпадения с
  настоящим сервером и для строгих клиентов конверт стоит отдавать целиком.

`type` — имя из объединения `V2Event`; `data` — типизированный payload. В
v2.4.2 публичное объединение содержит **102 варианта**. Группы, полезные для
мобильного транскрипта:

| Группа | События |
| --- | --- |
| Жизненный цикл исполнения | `session.execution.started`, `session.execution.succeeded`, `session.execution.failed`, `session.execution.interrupted`, `session.idle` |
| Шаги | `session.step.started`, `session.step.first-token`, `session.step.streamed`, `session.step.ended`, `session.step.failed` |
| Текст | `session.text.started`, `session.text.delta`, `session.text.ended` |
| Reasoning | `session.reasoning.started`, `session.reasoning.delta`, `session.reasoning.ended` |
| Инструменты | `session.tool.input.started`, `session.tool.input.delta`, `session.tool.input.ended`, `session.tool.called`, `session.tool.progress`, `session.tool.success`, `session.tool.failed` |
| Inbox | `session.inbox.enqueued`, `session.inbox.delivered`, `session.inbox.cancelled`, `session.inbox.delivery.changed` |
| Ретраи/сжатие | `session.retry.scheduled`, `session.compaction.started`, `session.compaction.delta`, `session.compaction.ended`, `session.compaction.failed` |
| Ревёрт | `session.revert.staged`, `session.revert.cleared`, `session.revert.committed` |
| Сессия | `session.created`, `session.renamed`, `session.moved`, `session.archived`, `session.unarchived`, `session.deleted`, `session.forked`, `session.viewed`, `session.usage.updated`, `session.agent.selected`, `session.model.selected`, `session.metadata.updated`, `session.permissions`, `session.instructions.updated`, `session.synthetic`, `session.skill.activated` |
| Ожидание пользователя | `permission.asked`, `permission.replied`, `form.created`, `form.replied`, `form.cancelled` |
| Справочники | `agent.updated`, `model.updated`, `provider.updated`, `command.updated`, `config.updated`, `skill.updated`, `project.updated`, `models-dev.refreshed`, `plugin.updated` |
| Статус | `session.status` (payload схемы `SessionStatusUpdated`), `session.idle` |
| Остальное | телеметрия установки, PTY/persistent PTY, shell, job, MCP, worktree, RPC и др. |

`session.status` передаёт `{sessionID,status}`, где `status` — объект
`SessionStatus` (`idle`, `retry` или `busy`); отдельного события
`session.busy` в этой версии нет. Внутренние события
`session.message.content.updated` и `session.usage.recorded` имеют схемы, но
**не входят** в публичное объединение `V2Event` v2.4.2 и сервером в
`/api/event` не публикуются. Мобильный клиент при этом умеет обрабатывать
`session.message.content.updated`; это одно из расхождений версий, на
которое эмулятору не стоит опираться при заявленной версии 2.4.2.

Обязательные поля `data` для событий, которые чаще всего нужны эмулятору
(остальные поля смотрите в схемах; полный перечень — в
`fixtures/opencode-v2.4.2-openapi.json`, `V2Event` → `anyOf`):

| Событие | Обязательные поля `data` |
| --- | --- |
| `session.execution.started`, `session.execution.succeeded`, `session.idle` | `sessionID` |
| `session.execution.failed` | `sessionID`, `error` |
| `session.execution.interrupted` | `sessionID`, `reason` (`user`, `shutdown`, `superseded`, `inactivity`) |
| `session.step.started` | `sessionID`, `assistantMessageID`, `agent`, `model{id,providerID}`, `started` |
| `session.step.first-token`, `session.step.streamed` | `sessionID`, `assistantMessageID` |
| `session.step.ended` | `sessionID`, `assistantMessageID`, `finish`, `cost`, `tokens{input,output,reasoning,cache{read,write}}` |
| `session.step.failed` | `sessionID`, `assistantMessageID`, `error` |
| `session.text.started`, `session.reasoning.started` | `sessionID`, `assistantMessageID`, `ordinal` |
| `session.text.delta`, `session.reasoning.delta` | `sessionID`, `assistantMessageID`, `ordinal`, `delta` |
| `session.text.ended`, `session.reasoning.ended` | `sessionID`, `assistantMessageID`, `ordinal`, `text` |
| `session.tool.input.started` | `sessionID`, `assistantMessageID`, `id`, `name` |
| `session.tool.input.delta` | `sessionID`, `assistantMessageID`, `id`, `delta` |
| `session.tool.input.ended` | `sessionID`, `assistantMessageID`, `id`, `text` |
| `session.tool.called` | `sessionID`, `assistantMessageID`, `id`, `input`, `executed` |
| `session.tool.progress` | `sessionID`, `assistantMessageID`, `id`, `metadata` |
| `session.tool.success` | `sessionID`, `assistantMessageID`, `id`, `content[]` (минимум один), `executed` |
| `session.tool.failed` | `sessionID`, `assistantMessageID`, `id`, `error`, `executed` |
| `session.inbox.enqueued` | `sessionID`, `inboxID`, `item{type,payload,delivery}` |
| `session.inbox.delivered`, `session.inbox.cancelled` | `sessionID`, `inboxID` |
| `session.inbox.delivery.changed` | `sessionID`, `inboxID`, `delivery` |
| `session.status` | `sessionID`, `status` (объект `SessionStatus`) |
| `session.created` | `sessionID`, `projectID`, `location`, `slug`, `version` |
| `session.moved` | `sessionID`, `location`, `projectID` |
| `permission.asked` | `id`, `sessionID`, `action`, `resources[]` |
| `permission.replied` | `sessionID`, `requestID`, `reply` |
| `form.created` | `form` (объект `Form.Info`) |
| `form.replied` | `id`, `sessionID`, `answer` |
| `form.cancelled` | `id`, `sessionID` |

Текстовые события (`session.text.*`) и события шага — основной поток для
мобильного транскрипта. Текстовые `delta` содержат только приращение;
`session.text.ended` обязан нести полный финальный `text` — мобильный
клиент без него событие отбрасывает. Аналогично `session.tool.success`
передаёт результат в `content[]`; мобильный клиент склеивает текстовые
части этого массива. `session.reasoning.*` мобильный клиент обрабатывает
как индикатор размышления, но текст reasoning не показывает.

### 8.3 Минимальная последовательность для эмулятора

Чтобы UI собрал один ответ ассистента, недостаточно послать final message.
Нужна согласованная последовательность. Для пользовательского сообщения в
изначально простаивающую сессию исходники v2.4.2 дают такой порядок:

1. HTTP-обработчик принимает `POST .../prompt` в inbox и публикует
   `session.inbox.enqueued` (с полным `item`) до ответа `200`.
2. Координатор запускает исполнение и публикует `session.execution.started`
   **до** первого drain.
3. Runner готовит контекст и продвигает inbox: публикуется
   `session.inbox.delivered`; проектор переносит элемент из inbox в durable
   user-сообщение.
4. `session.step.started` с `assistantMessageID`, агентом, моделью и
   временем начала шага.
5. При первом выводе провайдера — `session.step.first-token`, затем
   `session.text.started` / `session.reasoning.started` /
   `session.tool.input.started` и соответствующие `delta`/`ended` или
   `session.tool.called` / `progress` / `success` / `failed`.
6. По завершении шага — `session.step.ended` (или `session.step.failed`);
   durable assistant-сообщение к этому моменту должно содержать финальный
   `content` и `time.completed`.
7. `session.execution.succeeded` (или `failed`/`interrupted`); в durable
   историю добавляется сообщение `idle`, затем публикуются `session.idle` и
   `session.status`.

Ключевое отличие от наивной последовательности: в v2.4.2
`session.execution.started` идёт **раньше** `session.inbox.delivered`, потому
что доставка происходит внутри runner при подготовке контекста, а старт
исполнения — в координаторе до первого drain. Порядок между разными
сессиями не транзакционный. Для одной сессии конец исполнения не должен
приходить раньше финального контента.

В синтетическом lab самого мобильного репозитория
(`ios/scripts/test_session_lab.py`) ожидается другой порядок:
`inbox.enqueued` → `inbox.delivered` → `execution.started` →
`step.started`. Это требование их тестового эмулятора, а не поведение
настоящего сервера 2.4.2. SSE-декодер мобильного клиента разбирает события
поштучно и не требует именно такого порядка; для совпадения с настоящим
сервером эмулятору следует придерживаться порядка из исходников.

Если эмулятор упрощает пайплайн, для мобильного клиента желательно
сохранить как минимум: `inbox.enqueued` с `item`, `execution.started`,
`inbox.delivered`, события текста с общим `assistantMessageID`, финальные
durable user/assistant-сообщения, `execution.succeeded` и успешный ответ
`204` от `/api/experimental/session/{sessionID}/wait` после того, как
финальное сообщение уже читается. Именно на эти два сигнала опираются
штатное завершение отправки и снятие индикатора выполнения в мобильном
клиенте; одного только финального сообщения в истории для этого недостаточно.

## 9. Каталоги, конфигурация и ожидание пользователя

Большинство этих маршрутов принимает
`?location[directory]=<absolute path>` (deepObject) и возвращает
`{location:{directory}, data:...}`. Без location используется каталог по
умолчанию. Если каталог неизвестен — `404 LocationNotFoundError`.

| Маршрут | Ответ `200` |
| --- | --- |
| `GET /api/agent` | `{location, data: Agent.Info[]}` |
| `GET /api/agent/{agentID}` | `{location, data: Agent.Info}` |
| `GET /api/model?types=<...>` | `{location, data: Model.Info[]}`; `types` по умолчанию `chat` |
| `GET /api/model/default` | `{location, data: Model.Info|null}` |
| `GET /api/provider` | `{location, data: Provider.Info[]}` |
| `GET /api/provider/{providerID}` | `{location, data: Provider.Info}` |
| `GET /api/command` | `{location, data: Command.Info[]}` |
| `GET /api/config` | `Config.Entry[]` (голый массив `document`/`directory`) |
| `GET /api/config/shell` | голый массив `ConfigShell.Option[]` |
| `GET /api/skill` | `{location, data: Skill.Info[]}` |
| `GET /api/permission/request` | `{location, data: Permission.Request[]}` |
| `GET /api/form` | `{location, data: Form.Info[]}` |
| `GET /api/plugin` | `{location, data: Plugin.Info[]}` |

`GET /api/config` — исключение: он возвращает голый массив, а не
`{location,data}`. `GET /api/skill`, напротив, обычный каталоговый конверт;
мобильный клиент декодирует его как `DataPayload`. `GET /api/model/default`
для мобильного клиента необязателен: он читает его best-effort и работает
со старыми V2-серверами без этого маршрута.

Минимальные формы:

```json
// Agent.Info (обязательны id, name, request, mode, hidden, permissions)
{
  "id": "build",
  "name": "Build",
  "request": { "settings": {}, "headers": {}, "body": {} },
  "mode": "primary",
  "hidden": false,
  "permissions": []
}
```

```json
// Model.Info: обязательны id, modelID, providerID, name, capabilities, variants, time.released, cost, status, enabled, limit{context,output}
{
  "id": "example-model",
  "modelID": "example-model",
  "providerID": "example",
  "name": "Example Model",
  "capabilities": { "tools": true, "input": ["text", "image"], "output": ["text"] },
  "variants": [],
  "time": { "released": 1760000000000 },
  "cost": [],
  "status": "active",
  "enabled": true,
  "limit": { "context": 128000, "output": 8192 }
}
```

```json
// Command.Info
{ "name": "test", "description": "Run the test suite" }
```

```json
// Permission.Request: обязательны id, sessionID, action, resources[]
{ "id": "perm_...", "sessionID": "ses_...", "action": "bash", "resources": ["git status"] }
```

`Permission.Reply` — `once`, `always` или `reject`. `Form.Info` — `{id,sessionID,title,metadata?,fields[]}`;
поля формы имеют типы (string/number/integer/boolean/multiselect/external) и
варианты. Мобильный клиент опрашивает ожидающие разрешения и формы по
location и по сессии:

- `GET /api/session/{sessionID}/permission` → `{data: Permission.Request[]}`;
- `GET /api/session/{sessionID}/form` → `{data: Form.Info[]}`;
- `GET /api/session/{sessionID}/permission/{requestID}` →
  `{data: Permission.Request}`; отсутствующий/уже отвеченный запрос —
  `404 PermissionNotFoundError`.
- `POST /api/session/{sessionID}/permission/{requestID}/reply` с телом
  `{"decision":"once"|"always"|"reject","message"?}` → `204`.
- `GET /api/session/{sessionID}/form/{formID}` → `{data: Form.Detail}`
  (состояние формы и ответ, если он уже дан);
  `POST /api/session/{sessionID}/form/{formID}/reply` с телом
  `{"answer":{...}}` → `204`; отмена —
  `DELETE /api/session/{sessionID}/form/{formID}?message=<причина>` → `204`.
  Для уже отвеченной формы reply/delete даёт `409 FormAlreadySettledError`.
- события `permission.asked` / `form.created` дублируют информацию для
  realtime; HTTP-списки нужны для восстановления после переподключения.

Для минимального текстового эмулятора разумно вернуть хотя бы один агент
(`mode: "primary"`, не hidden), одну модель, пустые или минимальные
permissions/forms, и не присылать permission/form события, если UI не должен
показывать запросы.

## 10. Ошибки

Все ошибки — JSON-объекты с `_tag`. Основные схемы (OpenAPI
`*ErrorEncoded`):

| `_tag` | Доп. поля | Когда |
| --- | --- | --- |
| `UnauthorizedError` | — | нет/неверные учётные данные, неверный или использованный pairing-код |
| `ForbiddenError` | — | cross-site запрос к `/api/*` |
| `InvalidRequestError` | `kind?`, `field?` | ошибка валидации/приложения |
| `InvalidCursorError` | — | невалидный курсор или cursor+order |
| `SessionNotFoundError` | `sessionID` | нет сессии |
| `MessageNotFoundError` | `sessionID`,`messageID` (см. схему) | нет сообщения |
| `ConflictError` | `resource?` | конфликт ID/типа при повторе |
| `ServiceUnavailableError` | `service` | сервис недоступен (например, генерация) |
| `CommandNotFoundError` | `command` | неизвестная команда |
| `SessionBusyError` | — | операция несовместима с занятой сессией |
| `UnknownError` | `ref?` | внутренняя ошибка |

Примеры:

```json
{ "_tag": "UnauthorizedError", "message": "Authentication required" }
```

```json
{ "_tag": "InvalidCursorError", "message": "Cursor cannot be combined with order" }
```

```json
{ "_tag": "InvalidRequestError", "message": "Attachment exceeds the 20971520 byte limit: ...", "field": "files", "kind": null }
```

Внимание: для вложенных ошибок OpenAPI генерирует собственные имена
(`AgentNotFoundErrorEncoded`, `LocationNotFoundErrorEncoded` и т.п.). На
проводе `_tag` обычно совпадает с именем ошибки без суффикса `Encoded`;
для эмулятора важно сохранять `_tag` и `message`, а клиентский разбор
опирается в первую очередь на HTTP-статус и `_tag`.

## 11. Сверка с мобильным клиентом

Сверка выполнена по iOS-клиенту из `anomalyco/opencode-mobile` (ветка `dev`,
коммит `62b6841b7fc8c8ef0754608f033b93c845baee7c`). Пути `ios/OpenCode/...`
ниже — относительно корня мобильного репозитория. **Android-клиент не
разбирался**; его поведение может отличаться. Мобильный репозиторий новее
сервера 2.4.2, поэтому его схемы нельзя автоматически считать частью
контракта 2.4.2.

### 11.1 Что клиент вызывает

Ниже — сгруппированная инвентаризация `/api/...` и `/auth/...`, извлечённая
из Swift-строк клиента (включая интерполяцию). Она охватывает основные
функции, но не является полным перечнем OpenAPI и не раскрывает
динамически устанавливаемые плагинные RPC.

| Область | Фактически вызываемые маршруты |
| --- | --- |
| Соединение | `GET /api/info`, `GET /api/location` |
| Home | `GET /api/project`; `GET /api/session?parentID=null&archived=false&order=desc&limit=50`; `GET /api/session/active` |
| Сессии | `GET|POST /api/session`; `GET|PATCH|DELETE /api/session/{sessionID}`; `POST /api/session/{sessionID}/fork`, `/move`, `/compact`, `/background` |
| Запуск и ожидание | `POST /api/session/{sessionID}/prompt`, `/interrupt`, `/view`, `/agent`, `/model`, `/command`, `/generate`, `/revert/stage`; `DELETE /api/session/{sessionID}/revert`; `POST /api/experimental/session/{sessionID}/wait`; `GET /api/experimental/session/{sessionID}/export` |
| Сообщения | `GET /api/session/{sessionID}/message`; `GET /api/session/{sessionID}/message/{messageID}` |
| Inbox | `GET /api/session/{sessionID}/inbox`; `PATCH|DELETE /api/session/{sessionID}/inbox/{inboxID}` |
| Каталоги | `GET /api/agent`, `/api/model`, `/api/model/default`, `/api/provider`, `/api/command`, `/api/config`, `/api/skill` |
| Permissions/forms | `GET /api/permission/request`, `/api/form`; `GET /api/session/{sessionID}/permission`, `/permission/{requestID}`, `/form`, `/form/{formID}`; `POST .../permission/{requestID}/reply`, `POST .../form/{formID}/reply`; `DELETE .../form/{formID}` |
| Файлы | `GET /api/fs/find`, `/api/fs/list`, `/api/fs/read/{path}`; `POST /api/experimental/fs/write` |
| Shell/job | `GET /api/shell`, `/api/shell/{id}`, `/api/shell/{id}/output`; `GET /api/experimental/job`; `POST /api/experimental/job/{id}/cancel` |
| Возможности/интеграции | `GET /api/mcp`, `/api/plugin`, `/api/integration`; OAuth-маршруты `/api/integration/{id}/connect/oauth...`; `POST /api/experimental/mcp/{name}/connect|disconnect`; `GET /api/experimental/client-mcp`; `/api/experimental/voice/models`, `/api/experimental/voice/session` |
| Plugin RPC | `POST /api/rpc/{rpcID}/{method}`; клиент использует, в частности, `/api/rpc/opencode.goal/get` и `/api/rpc/mobile-notifications/pair` |
| Файлы машины | `GET /api/experimental/machine/file/list`, `/api/experimental/machine/file/read` |

Что важно в этих вызовах:

- Home делает три чтения параллельно. `/api/project` возвращает голый массив;
  `/api/session` — `{data,cursor}`; `/api/session/active` — `{data:{<ses>:
  {type:"running"}}}`. При первом подключении без кэша проектов ошибка любого
  из трёх чтений валит снимок Home.
- Мобильный клиент сам генерирует ID сессии и пользовательского сообщения и
  ожидает, что сервер сохранит именно их. Перегенерация ID сервером ломает
  сопоставление оптимистичного сообщения, SSE и durable-ответа.
- Для следующей страницы списка сессий клиент шлёт только `cursor` и
  `limit`; все фильтры (`search`, `parentID`, `archived`, `order`) должны
  быть зашиты в курсор. Для сообщений, наоборот, `cursor` нельзя сочетать с
  `order`, а `type` в курсор не входит.
- Курсор для клиента непрозрачен. Пустая страница означает конец, даже если
  в ответе всё ещё присутствует `cursor.next`.
- `/api/skill` вызывается и с `location[directory]`, и без location (в
  загрузке возможностей сервера). Оба варианта должны возвращать
  `{location,data}`.
- Отсутствующие в OpenAPI 2.4.2 семейства `/api/experimental/machine/file/*`
  и необязательные плагинные RPC разобраны в §11.5.

### 11.2 Соединение, аутентификация и форматы

- Проверка соединения — `GET /api/info` без следования редиректам и с
  авторизацией. Мобильный клиент проверяет `urls`: при подключении без
  пароля и нескольких кандидатах-адресах должен быть пересекающийся origin,
  иначе ответ считается пришедшим от другого сервера. Для pairing-токена
  (непустой пароль) достаточно успешного ответа с корректным паролем.
  Эмулятор должен перечислять в `urls` реально доступные ему origin'ы, а не
  только условный loopback-адрес.
- Pairing: мобильный клиент вызывает только `GET /auth/connect/{code}` без
  авторизации; `POST /api/pair` он не вызывает — код создаёт CLI/браузер.
  Полученный `token` становится паролем Basic (username `opencode`).
  Поле `device` в ответе необязательно; v2.4.2 его не отдаёт. Мобильный
  клиент отдельно распознаёт токен регулярным выражением
  `^[0-9]{10,}\.[A-Za-z0-9_-]{20,}$`, поэтому эмулятору следует выдавать
  токен такой формы. Ссылки только на loopback мобильный клиент отклоняет.
- Авторизация запросов — только HTTP Basic. Мобильный клиент не использует
  `auth_token` в query, session-cookie или Bearer для обычных вызовов.
  Значение `Authorization` он ставит, если пароль непустой.
- API должно жить в корне origin: `OpenCodeServer.endpoint` заменяет и path,
  и query сохранённого адреса. Обратный прокси с префиксом сломает все
  маршруты.
- Форматы ответов не унифицированы. Клиент использует разные обёртки:
  голый объект/массив (`/api/info`, `/api/project`, `/api/config`),
  `{data}` (session create/get, active, inbox), `{data,cursor}`
  (session/message list), `{location,data}` (каталоги) и `{data,location}`
  для отдельных файловых чтений. Сводить их к одному виду нельзя.
- Swift-декодеры игнорируют неизвестные поля объектов. Обязательные поля
  конкретных схем, наоборот, нужны: например, у элемента сообщения
  обязательны `id` и `type`, и только после этого разбираются остальные
  поля. Ошибки клиент в первую очередь классифицирует по HTTP-статусу и
  `_tag`.
- Мобильный `AGENTS.md` запрещает fallback на V1. Эмулятор не может
  подменить v2 старыми маршрутами `/session/...`.

### 11.3 Отправка prompt и ожидание ответа

1. Клиент генерирует `id` сообщения (`msg_...`) и вызывает
   `POST /api/session/{sessionID}/prompt` с телом
   `{id,text,files?,agents?,skills?,metadata?,delivery?}`. Он отправляет
   вложения как `data:`-URL с `name`, передаёт упоминания файлов/агентов/
   скиллов и кладёт в `metadata` (`displayText`, `attachments`, `page`,
   `notification`, признак voice) данные для отображения, не предназначенные
   модели. Ответ prompt клиент не разбирает — ему важен только успешный
   статус и идемпотентность при повторе с тем же `id`.
2. После принятия он вызывает
   `POST /api/experimental/session/{sessionID}/wait` с таймаутом 25 секунд.
   Если запрос завершился ошибкой раньше 20 секунд, клиент считает это
   быстрой неудачей, проверяет `/api/session/active` и до 12 раз повторяет
   с задержкой, пока сессия числится активной. Долгий таймаут при активной
   сессии переводится в новый wait без задержки. Если же сессия уже не
   активна, ошибка wait трактуется как завершение ожидания.
3. Успешный wait или подтверждённая неактивность приводят к
   `replyCompleted`: экран заново читает транскрипт (обычно
   `GET .../message?order=desc&limit=40` с разворотом). Голосовой сценарий
   ищет ответ ассистента в новых страницах сообщений.
4. Отдельно клиент подписан на `/api/event`. SSE даёт живой текст, но не
   заменяет wait: без маршрута wait штатное завершение отправки не
   срабатывает.

Из этого следует требование к эмулятору: к моменту ответа `204` на wait
финальное assistant-сообщение уже должно быть видно в
`GET /api/session/{id}/message`, а его `id`, `content`, `time.completed` и
ошибка/токены должны совпадать с SSE. Возврат `204` до фиксации финального
сообщения создаёт гонку, в которой экран может перечитать ещё старый
транскрипт. Если эмулятор генерирует ответ синхронно, он всё равно обязан
вернуть из prompt элемент inbox, а не готовый ответ ассистента.

Остановка и управление очередью:

- `POST /api/session/{sessionID}/interrupt?resume=true` — клиент всегда
  передаёт `resume=true` и ожидает голый объект `{"interrupted":bool}`.
- Отмена ещё не доставленного prompt — `DELETE .../inbox/{inboxID}`
  (идемпотентный `204`); смена `queue` ↔ `steer` —
  `PATCH .../inbox/{inboxID}` с `{"delivery":...}`. Мобильный клиент умеет
  менять решение, пока отправка ещё не подтверждена.
- `POST /api/session/{sessionID}/view` используется для отметок
  прочитанного; это необязательный, но простой в реализации маршрут.

### 11.4 Ожидания от SSE

Мобильный клиент держит один поток `/api/event` на сервер, шлёт
`Accept: text/event-stream` и не передаёт фильтр `types`. Ему нужны
немедленный `server.connected` (watchdog на подключение — 4,5 секунды) и
тишина не дольше 45 секунд (три пропущенных heartbeat при интервале 15
секунд). При обрыве он переподключается и восстанавливает состояние через
HTTP; `Last-Event-ID` и replay не используются.

`OpenCodeClient+Events.swift` обрабатывает следующие группы:

- исполнение: `session.execution.started`, `succeeded`, `failed`,
  `interrupted`;
- сессии и история: `session.created`, `forked`, `viewed`, `renamed`,
  `moved`, `deleted`, `archived`, `unarchived`, `synthetic`,
  `instructions.updated`, `agent.selected`, `model.selected`, `permissions`,
  `retry.scheduled`, `compaction.started/ended/failed`, `shell.started/ended`,
  `session.message.content.updated`;
- revert: `session.revert.staged/cleared/committed`;
- inbox: `session.inbox.enqueued/delivered/cancelled/delivery.changed`;
- контент: `session.step.started/streamed/ended/failed`,
  `session.text.started/delta/ended`, `session.reasoning.started/delta/ended`,
  `session.tool.input.started/delta/ended`, `session.tool.called/progress/
  success/failed`;
- ожидание пользователя: `permission.asked/replied`,
  `form.created/replied/cancelled`;
- shell/project: `shell.created/exited/deleted`, `project.updated`;
- каталоги: `agent.updated`, `model.updated`, `provider.updated`;
- специальные ветки: `experimental.job.updated`,
  `rpc.opencode.goal.changed`.

Ключевые требования к payload:

- `session.execution.*` несут `sessionID`. `interrupted` с причиной
  `superseded` клиент игнорирует: это steer, а не завершение сессии.
- `session.inbox.enqueued` должен содержать `item` (`type`, `payload`,
  `delivery`): по нему клиент показывает ожидающий ввод ещё до чтения
  inbox. `inbox.delivered`/`cancelled` несут `inboxID`.
- У контентных событий обязательны `sessionID`, `assistantMessageID`;
  у текстовых — ещё `ordinal`. `session.text.delta` без `delta` и
  `session.text.ended` без финального `text` отбрасываются. Текстовые
  события `reasoning` клиент использует только как индикатор, сам текст не
  показывает.
- `session.step.ended`/`failed` обновляют контекст и usage; события шага
  должны нести `assistantMessageID`.
- Инструменты: `session.tool.input.started` требует `name`,
  `input.delta` — `delta`, `input.ended` — `text`, `tool.called` — `input`,
  `tool.success`/`failed` — `id` и результат/ошибку. Результат инструмента
  мобильный клиент склеивает из текстовых элементов `content[]`, а
  `metadata` использует как метаданные инструмента.
- `permission.asked` должен нести `sessionID` (или `form.sessionID` для
  `form.created`), чтобы клиент знал, какой сессии показать запрос.
- Для каталоговых `agent/model/provider.updated` мобильный клиент читает
  только **верхнеуровневый** `location.directory`; `data` ему не нужен.
  Отсутствие `location` расширяет инвалидацию на каталог по умолчанию.
- События с полем `_tag` считаются ошибкой потока и прерывают его; обычные
  события v2.4.2 такого поля не содержат.

`session.idle`, `session.status`, `session.step.first-token`,
`session.usage.updated`, `session.skill.activated` и
`session.metadata.updated` в `handledTypes` мобильного клиента не входят.
Реальный сервер 2.4.2 их или аналогичные (`session.idle`, `session.status`)
всё равно публикует, поэтому эмулятор для совпадения с сервером может их
слать, но мобильный UI на них не опирается. `session.message.content.updated`
мобильный клиент обрабатывает, однако в публичное объединение `V2Event`
v2.4.2 это событие не входит (см. §8.2).

### 11.5 Версионные расхождения

- Жёсткой проверки минимальной версии сервера в мобильном клиенте не
  найдено: подключение к серверу с `version: "2.4.2"` не блокируется.
  Значение `/api/info.version` используется как признак возможностей, а не
  как протокольный handshake.
- Версия влияет на аудио-возможности моделей. `ModelInfoPayload.acceptsAudio`
  требует версию не ниже 2.5.1 для части Google-провайдеров и не ниже 2.5.2
  для Responses-провайдеров (для dev-сборки — `0.0.0-dev-1437` и выше).
  Поэтому при честно заявленной версии 2.4.2 мобильный клиент уберёт
  аудиовход из возможностей модели, даже если эмулятор пришлёт
  `capabilities.input` с `audio`.
- `session.message.content.updated` обрабатывается мобильным клиентом, но в
  публичном `V2Event` v2.4.2 отсутствует. Опираться на него как на
  обязательное событие сервера 2.4.2 нельзя.
- `/api/experimental/machine/file/list` и `/api/experimental/machine/file/read`
  отсутствуют в OpenAPI 2.4.2. Это более новые маршруты для просмотра файлов
  на машине; на сервере 2.4.2 соответствующая функция недоступна.
- `requestGenerate` мобильного клиента отправляет на
  `POST /api/session/{sessionID}/generate` поля `files` и `skills`. В схеме
  запроса v2.4.2 у этого маршрута есть только `prompt` и
  `additionalProperties: false`. Генерация без вложений/скиллов совместима,
  а с ними на 2.4.2, по исходникам, получит `400 InvalidRequestError`.
- Маршруты `/api/model/default`, `/api/config` и `/api/provider` мобильный
  клиент читает best-effort: комментарий в коде прямо допускает старые
  V2-серверы без default-model маршрута, а ошибки config/provider не валят
  загрузку каталога. `/api/agent` и `/api/model` нужны для полноценного
  композера, а `/api/skill`, `/api/mcp`, `/api/integration` — для экрана
  возможностей.
- Специальные RPC-вызовы `opencode.goal/get` и
  `mobile-notifications/pair` требуют соответствующего плагина. Общий
  маршрут `POST /api/rpc/{rpcID}/{method}` в 2.4.2 есть, но наличие
  конкретного плагина не гарантируется.
- Синтетический lab мобильного репозитория
  (`ios/scripts/test_session_lab.py`) ожидает порядок
  `inbox.delivered` → `execution.started`, отличающийся от порядка
  исходников сервера (см. §8.3). Это не контракт сервера.

## 12. Минимальный эмулятор: обязательное ядро и приоритеты

Ниже — практическая граница между тем, без чего мобильный клиент не
пройдёт основной сценарий, и тем, что можно добавить позже. Это
рекомендации по объёму работ, а не дополнительные требования протокола.
Полный перечень маршрутов сервера — в OpenAPI (152 пути); реализовывать их
все для мобильного клиента не нужно.

### 12.1 Уровень A — без этого не работает основной сценарий

| Что | Минимальные маршруты | Примечание |
| --- | --- | --- |
| Аутентификация | middleware на `/api/*`, Basic с username `opencode` | `/auth/connect/{code}` не требует авторизации; ошибка — `401 UnauthorizedError` |
| Идентификация | `GET /api/info` | `version`, `pid`, `urls`, `paths.tmp`; адреса должны позволять клиенту опознать сервер |
| Home | `GET /api/project`, `GET /api/session`, `GET /api/session/active` | при первом подключении все три обязательны; project — голый массив, active — карта `ses_` → `{type:"running"}` |
| Сессии | `POST /api/session`, `GET /api/session/{sessionID}` | принимать клиентский `id`; повтор с тем же `id` возвращает ту же сессию |
| Транскрипт | `GET /api/session/{sessionID}/message`, `GET /api/session/{sessionID}/message/{messageID}` | `id`, `type`, `time`; курсорная пагинация |
| Отправка | `POST /api/session/{sessionID}/prompt` | вернуть элемент inbox, не ответ ассистента; повторы по `id` идемпотентны |
| Завершение | `POST /api/experimental/session/{sessionID}/wait` | `204` после фиксации финального состояния; отдельный long-poll, не V1 wait |
| Остановка | `POST /api/session/{sessionID}/interrupt` | голый `{interrupted}`; мобильный шлёт `resume=true` |
| Поток | `GET /api/event` | немедленный `server.connected`, heartbeat 15 с, события `session.execution.*` и текст |
| Базовый транспорт | HTTP/1.1, JSON UTF-8 | SSE только `data:`-кадрами; API в корне origin |

Минимальный сквозной сценарий: Home читает проект, корневые сессии и
`active` → `POST /api/session` с `id` и `location` → открывается
`/api/event` → `POST .../prompt` → эмулятор публикует
`inbox.enqueued`, `execution.started`, `inbox.delivered`, шаг и текст,
сохраняет assistant-сообщение и публикует `execution.succeeded` (при
необходимости `session.idle`/`session.status`) → `wait` отвечает `204` →
клиент перечитывает `message` и видит тот же финальный ответ.

### 12.2 Уровень B — нужно для полноценного мобильного интерфейса

- **Каталоги композера:** `GET /api/agent`, `/api/model`, `/api/provider`,
  `/api/skill`, `/api/command` с `location[directory]`. Достаточно вернуть
  один primary-агент, одну enabled-модель с корректными `capabilities`
  (массивы строк) и пустые либо минимальные остальные списки. Это снимает
  необходимость в настоящих провайдерах и исполнении моделей.
  `GET /api/config` и `GET /api/model/default` желательны, но, по коду
  клиента, не обязательны для старых V2-серверов.
- **Inbox и очередь:** `GET .../inbox`, `PATCH .../inbox/{id}`,
  `DELETE .../inbox/{id}`. Они нужны для отображения ожидающих сообщений,
  смены `queue`/`steer` и отмены. Повторная отмена должна быть `204`.
- **Переключение агента/модели:** `POST .../agent` и `POST .../model` с
  телами `{agent}` и `{model:{id,providerID,variant?}}`; одновременно
  обновлять `Session.Info` и публиковать `session.agent.selected` /
  `session.model.selected`.
- **Управление сессией:** `PATCH /api/session/{id}` (title, archived,
  metadata), `DELETE /api/session/{id}`, `POST .../view`.
- **Ожидание пользователя:** `GET /api/permission/request` и `GET /api/form`
  по location, списки и reply-маршруты по сессии. Для простого эмулятора
  достаточно возвращать пустые массивы и не присылать события запросов;
  форматы ответов должны совпадать с §9.
- **Pairing:** `POST /api/pair` (для CLI/браузера, с авторизацией) и
  `GET /auth/connect/{code}` (без авторизации, атомарно одноразовый).
  Токен — в форме, распознаваемой мобильным regex; браузерный вход можно
  не реализовывать, если не нужен.
- **Метаданные и история:** `session.created`, `session.renamed`,
  `session.moved`, `session.archived/unarchived`, `session.deleted`,
  `session.viewed`, inbox- и execution-события; durable-сообщения `idle`
  при завершении исполнения.
- **Смена location:** `POST /api/session/{id}/move` и локационные поля;
  соответствующие события `session.moved`/`location-switched`.
- **Вложения:** сохранять `files` пользовательского сообщения с base64
  `data`, `mime`, `source`; для файлов из рабочей области —
  `POST /api/experimental/fs/write` (тело octet-stream, ответ
  `{location,data:{path}}`) и `GET /api/fs/read/{path}`. Без `paths.tmp` или
  маршрута записи мобильный клиент покажет загрузку файлов недоступной, но
  обычный текст продолжит работать.

### 12.3 Уровень C — можно не реализовывать

- shell/PTY/persistent PTY, `/api/shell/*`, `/api/experimental/job/*`,
  worktree, MCP, плагины, интеграции и OAuth;
- голосовые и машинные файловые маршруты, медиа-хранилище, уведомления;
- `/api/session/{id}/compact`, `fork`, `background`, `revert/*`,
  `/api/experimental/session/{id}/export`, import/stats;
- `/api/session/{id}/generate` и `/command` — если не нужны голосовая
  генерация и слэш-команды (браузер файлов и автодополнение без
  `/api/fs/find` тоже можно не делать);
- внутренние служебные каналы CLI, порты сервиса 28894/49374, полный
  браузерный cookie-вход и CORS сверх минимального. Мобильный клиент
  использует Basic и не зависит от CORS.

### 12.4 Правила реализации, которые важнее числа маршрутов

1. **Никогда не перегенерируйте клиентские ID.** Сессия и сообщение
   приходят с ID от клиента; сервер использует их в durable-записях и
   событиях. ID должны соответствовать `^ses` и `^msg_`, события — `^evt_`.
2. **Идемпотентность — по естественным ключам.** Повтор prompt с тем же
   `id` в той же сессии и с тем же типом/доставкой возвращает исходный
   inbox-элемент; конфликт типа/сессии/доставки — `409 ConflictError`.
   Создание сессии с существующим `id` возвращает существующую запись.
   Отмена inbox — no-op `204` для уже недоступного элемента.
3. **Inbox — одноразовый переход.** После `inbox.delivered` элемент уходит
   из `GET .../inbox` и не исчезает бесследно, а становится durable
   user/synthetic-сообщением. Идемпотентный повтор prompt не должен
   создавать вторую durable-копию.
4. **Курсоры непрозрачны для клиента.** Храните фильтры и якорь внутри
   курсора; не полагайтесь на то, что следующие страницы повторно пришлют
   фильтры. Для сообщений запрещайте `cursor` вместе с `order`.
5. **Финальное состояние — до завершения ожидания.** Сначала durable
   assistant, затем события завершения и готовность `wait`; SSE может
   отдавать дельты раньше, но финальный ID и содержимое должны совпасть.
   При ошибке исполнения используйте `execution.failed` с ошибкой и
   durable `idle`/`error`, а не только закрытие HTTP-соединения.
6. **SSE — отдельный долгоживущий поток.** Немедленный
   `server.connected`, heartbeat каждые 15 секунд, без replay. При
   переполнении буфера/медленном клиенте достаточно разорвать его поток:
   мобильный клиент переподключится и перечитает состояние по HTTP.
7. **Ошибки — с `_tag` и понятным статусом.** `400` для валидации и
   курсора, `401` для auth, `404` для отсутствующей сущности, `409` для
   конфликта, `503` для недоступного генератора. В SSE не отправляйте
   кадры с `_tag` как обычные события.
8. **Дополнительные поля ответов безопасны, обязательные — нет.**
   Мобильные декодеры игнорируют неизвестные поля, но не простят
   отсутствие `id`, `type`, `assistantMessageID`, `sessionID` и
   `data`-обёрток там, где их ждут. Строгость к неизвестным полям в
   запросах можно ослабить для будущих версий клиента, но это уже
   отклонение от `additionalProperties: false` сервера.
9. **Версия — честная.** Если эмулируется контракт 2.4.2, отдавайте
   `"version":"2.4.2"` (или полную строку версии этого формата). Заявлять
   более новую версию без реализации её возможностей опасно: мобильный
   клиент начнёт разрешать аудио и ожидать новые события/маршруты.

## 13. Ограничения исследования и воспроизводимость

- **Живой сервер не запускался.** Контракт получен из точных исходников
  `v2.4.2`, его OpenAPI и кода мобильного клиента. Не проверены на
  практике точный порядок кадров под нагрузкой, гонки при параллельных
  prompt/steer, реальные заголовки промежуточного прокси, сжатие,
  тайм-ауты, производительность и совместимость с настоящими
  провайдерами моделей. Последовательность событий в §8.3 — вывод из
  кода, а не наблюдаемый дамп.
- **Версия сервера точная:** установленный `opencode v2.4.2`, тег
  `v2.4.2`, коммит `fc31a485317970bcf6be7b431a9830aaef875731`. Копия
  OpenAPI в фикстурах сверена с ним по SHA-256.
- **Мобильный клиент — iOS.** Android-версия не разбиралась. Мобильный
  репозиторий новее сервера и находится на отдельном коммите
  `62b6841b7fc8c8ef0754608f033b93c845baee7c`; его схемы не являются
  доказательством поведения сервера 2.4.2.
- **Проверены основные группы маршрутов**, а не все 152 пути OpenAPI.
  Плагинные RPC, провайдерские протоколы, база данных, работа с медиа и
  CLI-служебные каналы описаны только там, где они нужны мобильному
  клиенту.
- **CORS и браузерный pairing** не проверялись живым браузером; логика
  взята из `cors.ts`, `request-site.ts` и `auth.ts`. Мобильный клиент
  CORS не использует.
- **Секретов нет.** Реальные пароли, pairing-коды, токены, ID сессий и
  пользовательские данные не включались. Все примеры синтетические.

Воспроизведение:

1. Взять репозиторий `https://github.com/anomalyco/opencode`, тег `v2.4.2`,
   коммит `fc31a485317970bcf6be7b431a9830aaef875731`. Машинный контракт —
   `packages/protocol/openapi.json` (OpenAPI 3.1.0, 152 пути, 542 схемы).
2. Исходники HTTP-слоя — `packages/server/src` (`auth.ts`,
   `middleware/authorization.ts`, `handlers/session.ts`,
   `handlers/event.ts`, `event-feed.ts`, `cors.ts`, `request-site.ts`);
   ядро сессий — `packages/core/src/session*` (`execution.ts`,
   `run-coordinator.ts`, `inbox.ts`, `runner/llm.ts`,
   `runner/publish-llm-event.ts`, `message-updater.ts`, `projector.ts`).
3. Мобильный клиент — `https://github.com/anomalyco/opencode-mobile`, ветка
   `dev`, коммит `62b6841b7fc8c8ef0754608f033b93c845baee7c`. Основные
   проверенные файлы: `ios/OpenCode/Server/OpenCodeClient+Family.swift`,
   `OpenCodeClient+Prompts.swift`, `OpenCodeClient+Sessions.swift`,
   `OpenCodeClient+Events.swift`, `OpenCodeClient+Payloads.swift`,
   `OpenCodeClient+Transcript.swift`, `OpenCodeClient+Files.swift`,
   `OpenCodeServer.swift`.
4. Сверять маршруты мобильного клиента с ответами OpenAPI. Для
   `GET /api/...` и `POST /api/...` проверять и обёртку, и схему payload;
   для SSE — имена `type` из `V2Event` и обязательные поля.

## 14. Фикстуры

Сырые машиночитаемые материалы лежат в [`fixtures/`](fixtures/README.md).
Папка содержит 20 JSON-файлов (включая копию OpenAPI), три SSE-файла и
README:

- `fixtures/opencode-v2.4.2-openapi.json` — точная копия OpenAPI сервера;
  SHA-256 `ad2b140ce534035fb7f36ac516c443b69cc453512d9ab1c4fc388499af5ca376`.
- HTTP-примеры: `info`, `location`, `project-list`, `session-list`,
  `session-create-request/response`, `session-active`, `messages-page`,
  `prompt-request/response`, `inbox`, `interrupt`, `pair-create`,
  `pair-session`, `pair-error`, `agent-list`, `model-list`, `skill-list`,
  `errors`.
- SSE-примеры: `sse-server-connected.txt`, `sse-text-stream.txt` (порядок
  из исходников 2.4.2), `sse-catalog-events.txt` (верхнеуровневый
  `location`).

Все JSON-файлы разбираются парсером JSON. Тела ответов и отдельные примеры
проверены по схемам OpenAPI v2.4.2, а все 18 SSE-кадров — по публичному
объединению `V2Event`. Фикстуры **синтетические**: они не сняты с живого
сервера. Pairing-токен, pairing-код, курсоры и ID вымышлены и не годятся для
реального подключения. Полное описание каждого файла — в
[`fixtures/README.md`](fixtures/README.md).
