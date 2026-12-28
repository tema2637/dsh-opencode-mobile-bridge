# Практический протокол iOS-клиента OpenCode Mobile для совместимого сервера

> **Статус:** итоговая редакция (статический разбор исходников, без запуска приложения и без проверки на реальном сервере).
> **Срез:** клон `opencode-mobile`, ветка `dev`, commit `62b6841b7fc8c8ef0754608f033b93c845baee7c` (2026-12-28T20:49:09Z). Клон не изменялся; все пути ниже — относительно его корня, номера строк относятся к этому commit.
> **Предмет:** что нужно реализовать серверу, чтобы официальный iOS-клиент OpenCode Mobile нормально подключался, показывал сессии и историю, отправлял сообщения и получал ответ. В конце отдельно сведены проверенные отличия Android-клиента. Всё, что не подтверждено кодом или тестами, помечено как рекомендация/необязательное.

## 0. Минимум для совместимости

Клиент работает с **OpenCode API V2** (`/api/...`), а не со старыми `/session`, `/message`, `/event`.

1. **Подключение:** `GET /auth/connect/{code}` (или ручной ввод URL/пароля) → `GET /api/info`.
2. **Home:** на холодном старте одновременно `GET /api/project`, `GET /api/session?...`, `GET /api/session/active`. Без любого из трёх первичный снимок Home не строится (`ios/OpenCode/Server/OpenCodeClient+Family.swift:5-24`; `ios/OpenCode/App/AppFeature.swift:930-960`).
3. **Чат:** `POST /api/session` для новой сессии, `GET /api/session/{id}`, `GET /api/session/{id}/message`, `POST /api/session/{id}/prompt`, длинный `GET /api/event`.
4. **Обязательный первый SSE-кадр:** `server.connected`; затем heartbeat-строки (подробно в §6).
5. **Модели:** для штатного выбора модели клиент дополнительно читает `/api/config` (голый массив), `/api/provider`, `/api/model`, `/api/model/default` (`ios/OpenCode/Server/OpenCodeClient+Catalog.swift:183-310`). Для самого текстового чата они не входят в цепочку `prompt`, но пустой каталог ухудшает UI; серверу стоит отдавать хотя бы одну модель.

Наиболее частые ошибки при реализации: обернуть `/api/project` или `/api/config` в `{"data": ...}`; отдавать `text` ассистента верхним уровнем вместо `content[]`; не прислать `server.connected`; принять prompt, но не отразить его в истории; использовать Bearer вместо Basic; отвечать редиректом на `/api/info` или `/auth/connect`.

## 1. Pairing

### 1.1 Что принимает iOS

Разбор: `OpenCodePairingLink.decode` (`ios/OpenCode/Server/OpenCodePairingLink.swift:97-100`) пробует JSON, затем deep link, затем веб-страницу, затем прямую HTTP-ссылку.

| Формат | Содержимое |
|---|---|
| JSON | `{"code":"<code>","urls":["https://host:port", "http://lan:port"],"name":"..."}`. `code` и непустой `urls` обязательны; `name` опционален. Один невалидный URL отклоняет весь payload (`:186-198,285-293`). |
| Deep link | `opencode://pair?...`, `opencode://connect?...`, `opencode-ios://pair?...`, `opencode-ios://connect?...`. Хост — ровно `pair` или `connect`; код — в query `code` или в единственном сегменте пути. Адреса — повторяемый `url` или `urls` (строка либо JSON-массив строк). Поддерживается `name`. Нет userinfo/port/fragment; неизвестные query-параметры (включая `token`, `username`, `password`) отклоняются; дубли `code`/`name` и расхождение кода в пути и query отклоняются (`:200-246`). |
| Веб-страница | `https://opencode.ai/pair#<base64url(JSON)>`, только точный хост `opencode.ai`, путь `/pair` или `/pair/`, без userinfo/port/query; payload — JSON `{code,urls,name?}` в fragment. Ошибка fragment приводит к ошибке pairing, а не к игнорированию (`:105-135`). |
| Прямая ссылка | `http(s)://<host>[:port]/auth/connect/<code>`. После `/auth/connect/` ровно один сегмент-код; завершающий `/` допустим. Query разрешён только tracking-параметрам `ref`, `s`, `si`, `fbclid`, `gclid`, `igsh` и `utm_*`; они отбрасываются. Остальные query, fragment, userinfo отклоняются (`:295-323`). |

- Код: непустая ASCII-строка из `[A-Za-z0-9_-]` (`:339-343`).
- Origin: только `http`/`https`, есть хост, порт 1…65535, нет userinfo, query, fragment, пути кроме пустого или `/`; scheme нормализуется в нижний регистр (`:325-355`).
- Loopback-адреса (`localhost`, `127/8`, `::1`) допустимы как единственные, но если среди кандидатов есть хотя бы один не-loopback, при погашении используются только не-loopback (`:32-44`; `OpenCodeServer.swift:373-375`).
- `name` очищается от control/bidi-символов, пробелы схлопываются, длина ограничивается 64 символами/графемами; пустое имя = отсутствие имени (`:248-275`).

### 1.2 Погашение кода

```http
GET /auth/connect/{code} HTTP/1.1
Host: <origin>
Accept: application/json
```

- **Без Authorization.** Клиент создаёт анонимную запись `username:"opencode", password:""`; Basic не добавляется. Служебные заголовки транспорта при этом могут присутствовать (`ios/OpenCode/Server/OpenCodeClient+Connection.swift:45-58`).
- Таймаут 15 с; редиректы **не** следуются; запрос помечен неидемпотентным и не повторяется (`:36-78`).
- Код гасится фактом GET. Клиент одновременно пробует все различные origin из ссылки. Первый успех отменяет ожидание остальных, но уже улетевшие запросы могут получить 401. Поэтому сервер должен атомарно принимать код один раз.
- Успех:

```json
{"token":"<token>","device":{"name":"Anomaly Box"}}
```

Обязателен только `token: String`. `device`, `device.name` и даже неверный тип `device.name` не должны ломать pairing; имя обрезается, пустое считается отсутствующим (`ios/OpenCode/Server/OpenCodeClient+Payloads.swift:130-151`; `ios/OpenCodeTests/PairingDeviceNameTests.swift:11-28`).
- Клиент сохраняет `url = origin`, `username = "opencode"`, `password = token`. Приоритет имени: `name` из ссылки, иначе очищенное `device.name` (`Connection.swift:58-61`).
- После погашения клиент делает **один** `GET /api/info` с новым токеном, без повторов и без редиректов. Из него опционально берутся `urls` для alternate-адресов и `hostname` для отображаемого имени. Ошибка (401/503/редирект/сеть) **не отменяет pairing** — сохраняется основной адрес без дополнительных (`Connection.swift:84-100`; `ios/OpenCodeTests/P1server2Tests.swift:211-273`).
- Если на `/auth/connect` получен 401 — клиент сообщает, что код истёк или уже использован, и не повторяет. 404 — «сервер не поддерживает pairing-ссылки». 3xx — ошибка со статусом редиректа (в тесте — 302), без перехода по `Location`. Сообщения и статусы закреплены тестами `ios/OpenCodeTests/AppFeatureTests.swift:681-764` (`:709` — точный текст 401).
- `Set-Cookie`/cookie-сессия для pairing не используются; код авторизации — сам одноразовый код.

### 1.3 Хранение и HTTP-авторизация

`OpenCodeServer` — `Codable` с обязательными `url`, `username`, `password`; `alternateURLs`, `name`, `reportedHostname`, `headers` опциональны/имеют значения по умолчанию (`ios/OpenCode/Server/OpenCodeServer.swift:6-72`). Весь объект, включая пароль и пользовательские заголовки, лежит в Keychain: элементы `saved-server` и `saved-servers` (`ios/OpenCode/Core/SharedKeys.swift:537-557`). Сохранение на сервере ничего не требует; это лишь источник для запросов.

- Пароль (pairing-токен или введённый вручную) превращается в `Authorization: Basic base64("<username>:<password>")`. Пользовательский `headers` применяются раньше Basic, поэтому Basic может перезаписать одноимённый пользовательский заголовок (`OpenCodeServer.swift:229-238,323-327`). При пустом пароле `Authorization` не ставится (`WireRequestTests.swift:299-300`).
- Для pairing `username` всегда `opencode`; токен — именно пароль Basic, **не Bearer**.
- `usesPairingToken` — только клиентская эвристика `^[0-9]{10,}\.[A-Za-z0-9_-]{20,}$`, не требование к формату токена (`OpenCodeServer.swift:306-307`).
- Правильный ответ на протухший/неверный пароль — 401. Это останавливает SSE-переподключение до ручного исправления учётных данных (`HomeConnectionFeature.swift:340-344,373-376`).

## 2. `GET /api/info` и проверка адреса

```json
{
  "version": "2.0.0",
  "pid": 1234,
  "urls": ["http://192.168.1.10:4096", "https://box.example"],
  "hostname": "olive-box",
  "paths": {"tmp": "/tmp"}
}
```

DTO: `ios/OpenCode/Server/OpenCodeClient+Payloads.swift:89-128`.

- Обязательны `version: String` и `pid: Int`; больше ничего. `urls?`, `hostname?`, `paths?` опциональны; если `paths` присутствует, то `tmp: String` обязателен. Для загрузки файлов клиент использует `paths.tmp`; без него вложения-файлы не загружаются (`OpenCodeClient+Files.swift:267-276`).
- Проверки минимальной версии при подключении нет. Строка `version` сохраняется; в протокольной логике она влияет на доступность аудио-входа у моделей (`Payloads.swift:229-258`), а также отображается в сведениях о подключении и диагностике (`Settings/ConnectionCard.swift:473-474`; `Server/ConnectionDoctor.swift:331-346`).
- Ответ — **прямой объект**, без `data`.
- `GET /api/info` является пробой: `followsRedirects:false`, таймаут 3.5 с (`ios/OpenCode/Server/ServerLink.swift:152`), один запрос без повторов; любой не-2xx — отказ (`OpenCodeClient+Connection.swift:13-22`). Редирект считается признаком captive portal/чужого сервера, а не успехом (`AppFeatureTests.swift:745-765`).
- Адресная идентификация (`ServerInfoPayload.identifies`, `Payloads.swift:108-127`): при наличии пароля или единственного известного адреса проверка всегда успешна. Без пароля и при нескольких адресах:
  - если проверяемый адрес **не** локальный, отсутствие `urls` допускается; если `urls` есть, хотя бы один origin должен совпасть с одним из известных кандидатов;
  - если адрес локальный (LAN/loopback), сервер обязан вернуть `urls` с известным адресом; при наличии нелокальных кандидатов сверка идёт именно с ними, иначе — с остальными.
  - При несовпадении ошибка: `A different OpenCode server answered at this address.` Это не ошибка версии.
- Если `/api/info` прислал не ту форму, сообщение: `The server response does not match the current OpenCode V2 contract.` (`ios/OpenCode/Server/OpenCodeClient+Transport.swift:227-248`).

**Рекомендация серверу:** возвращать полный пример выше, с реальным pid, `hostname` (имя компьютера), списком всех фактически доступных HTTP(S)-origin’ов и `paths.tmp`. Если сервер доступен только по одному адресу, это тоже рабочий случай.

## 3. Общие правила HTTP

- Обычные запросы: `Accept: application/json`; при теле — `Content-Type: application/json`. Успех — любой 2xx. Ответы только с `{"data": ...}`, кроме перечисленных ниже «голых» ответов.
- Basic-авторизация — см. §1.3. Пользовательские заголовки (например, Cloudflare Access) сервер должен просто принимать; клиент не требует их в ответе.
- `X-OpenCode-Capabilities: experimental-media-uri` добавляется к обычным HTTP-запросам, включая `/api/info` и SSE; сообщает, что клиент готов принимать ссылки `media:<sha256>` вместо inline-изображений (`OpenCodeClient+Transport.swift:501-512`; `OpenCodeTranscriptItem.swift:6-32`). Сервер может игнорировать этот заголовок и всегда отдавать base64.
- Диагностические заголовки: `X-OpenCode-Op` (UUID операции), `X-OpenCode-Req` (UUID конкретного запроса), `X-OpenCode-Attempt` (номер попытки, с 1). У SSE `X-OpenCode-Attempt` **нет**, а `Op`/`Req` уникальны на каждое соединение (`ios/OpenCode/Server/NetworkRetry.swift:463-478`; `ios/OpenCodeTests/PassiveNetworkWireTests.swift:35-58`). Сервер не должен их требовать и не должен использовать как идентификаторы пользователя/сессии.
- Обычные HTTP-запросы URLSession по умолчанию **следуют** редиректам. Исключения: `/api/info`-проба, `/auth/connect`, `POST /api/rpc/mobile-notifications/pair`. Совместимый сервер должен на всех API-маршрутах отвечать 200/2xx напрямую, а не редиректом. Тест на это разделение: `AppFeatureTests.swift:713-765`.
- Ошибки: 401 — специальное «сервер отверг учётные данные»; прочие не-2xx обычно дают `The server returned HTTP N.` (у SSE — `The event stream returned HTTP N.`). Если у 404 тело `{"_tag":"LocationNotFoundError"}`, клиент распознаёт «папки больше нет» (`ios/OpenCode/Server/OpenCodeClientError.swift:27-41`). `Retry-After` читается как секунды или HTTP-date (ограничение 86400 с) и влияет на повторы (`OpenCodeClientError.swift:71-81`).
- Клиент сам не разбирает `Set-Cookie` и не строит авторизацию на cookie: каждый обычный запрос несёт Basic, пока задан пароль. Не используйте cookie-сессию как замену Basic/pairing-токену.
- Swift Decodable и Android-кодек игнорируют неизвестные ключи, но строго проверяют типы и наличие обязательных полей; отсутствие опционального и `null` обычно равнозначны. Все временные метки в DTO — числа epoch-миллисекунд, не ISO-строки. `Int`-поля требуют целого JSON-числа.
- **Не все ответы завёрнуты в `data`.** Подтверждённые прямые формы:
  - `GET /api/project` → голый массив `[{...}]` (`Family.swift:9-12`; фикстура `[]`: `ios/OpenCodeTests/OpenCodeClientDecodingTests.swift:98`).
  - `GET /api/config` → голый массив `[{...}]` (`Catalog.swift:215-222`; фикстуры `[]` и `[{"type":"document",...}]`: `WireRequestTests.swift:488-573`).
  - `GET /api/info` → прямой объект.
  - `GET /api/location` → прямой объект `{"directory":"..."}`.
  - `GET /api/event` → SSE, не JSON.
- Остальные используемые формы: `/api/session...`, `/api/model...`, `/api/provider`, `/api/agent`, `/api/skill`, `/api/command`, `/api/fs/...`, `/api/plugin` → `{"data": ...}`; `/api/fs/list` имеет собственную форму `{"location":{"directory"},"data":[...]}`.

## 4. Home, проекты и сессии

### 4.1 Первичный снимок Home

`requestHomeSnapshot` (`ios/OpenCode/Server/OpenCodeClient+Family.swift:5-73`) параллельно читает:

| Запрос | Форма | Замечание |
|---|---|---|
| `GET /api/project` | голый массив `Project[]` | `[]` допустим, но статус должен быть 2xx. |
| `GET /api/session?parentID=null&archived=false&order=desc&limit=50` | `{"data":[Session], "cursor"?}` | Лимит 50; `parentID=null` — строка `null`. |
| `GET /api/session/active` | `{"data":{"<sessionID>":{"type":"busy"}}}` | Пустой словарь `{}` допустим. |

После успеха Home отдельно запрашивает метаданные активных сессий (`GET /api/session/{id}`), чтобы восстановить ancestry; это производное чтение и на построение первичного снимка не влияет (`Family.swift:164-221`; вызов — `Drawer/HomeFeature+Transcripts.swift:108-124`). Отдельно Home вызывает `GET /api/location` для стартовой папки новой сессии; ошибка здесь не обязательна для подключения (`OpenCodeClient+Connection.swift:24-33`; `HomeFeature+Connection.swift:189-198`).

`Project`: обязательны `id`, `canonical`; опциональны `name`, `repository`, `icon` (`Payloads.swift:153-170`). `icon` — объект `{"url"?:string,"override"?:string,"color"?:string}`; все три поля опциональны и неверные типы игнорируются (`ios/OpenCode/Drawer/ProjectIcon.swift:12-68`). Для минимального сервера достаточно вернуть `[]` или хотя бы один проект с `id`, `canonical` (абсолютный путь) и `name`.

`GET /api/session/active`: значение map обязано содержать `type: String`; iOS важен сам факт ключа. Ответ `{"data":{}}` — корректный «ничего не выполняется» (`Payloads.swift:322-324`).

`GET /api/location`: **прямой** объект `{"directory":"/abs/path"}`, не `data`; при отсутствии/ошибке Home просто использует fallback (`Connection.swift:24-33`).

### 4.2 DTO сессии

`SessionPayload` — `ios/OpenCode/Server/OpenCodeClient+Payloads.swift:172-200,310-320`.

```json
{
  "id": "ses_abc",
  "projectID": "prj_1",
  "title": "Fix login",
  "time": {"updated": 1789440123999, "idle": 1789440123456, "viewed": 1789440000000, "archived": 1789440124000},
  "location": {"directory": "/work/repo"},
  "model": {"id": "gpt-5.4", "providerID": "openai", "variant": "high"},
  "parentID": null,
  "agent": "build",
  "cost": 0.01,
  "metadata": {"notification": {"always": true}},
  "revert": {"messageID": "msg_1"}
}
```

- Обязательны: `id: String`, `projectID: String`, `time.updated: number`, `location.directory: String`. Остальные поля опциональны. `time.idle/viewed/archived` — числа (для `idle/viewed` Swift ждёт целое `Int64`); `updated/archived` — `Double`. Наличие `time.archived` означает архив.
- `metadata` — свободный объект; iOS читает только `metadata.notification.always: Bool` (Always Notify) и при любой другой форме молча считает false. Android это поле не читает (см. §8).
- `model` — `{id, providerID, variant?}`; `revert` — `{messageID}`.
- Даже если DSH не использует `projectID`, строку нужно прислать. Для сессий вне проекта допустим `"global"`; клиент сопоставляет такую сессию с проектом по каталогу либо формирует строку из папки (`Drawer/ProjectIcon.swift:246-281`).

### 4.3 Список, получение, создание, изменение

| Операция | Запрос и ответ |
|---|---|
| Список | `GET /api/session?…` → `{"data":[Session], "cursor"?}`. Параметры: `parentID=null`, `archived=false|true`, `order=desc`, `limit=N`, `search=…`. При следующей странице клиент отправляет **только** `limit` и `cursor=<next>` — фильтры и порядок должны быть закодированы в курсоре либо сохранены сервером. Пустой `data` завершает страницу. (`ios/OpenCode/Server/OpenCodeClient+Sessions.swift:87-160`.) |
| Получить | `GET /api/session/{id}` → `{"data":Session}` (`Sessions.swift:162-169`). |
| Создать | `POST /api/session` с телом `{"id":"<optional-client-id>","location":{"directory":"/abs/path"}}` → `{"data":Session}`. `id` опционален. С `id` операция должна быть идемпотентной: повтор возвращает ту же сессию; без `id` клиент считает её небезопасной к повтору (`Sessions.swift:339-360`). |
| Удалить | `DELETE /api/session/{id}` → любой 2xx, тело не разбирается (`Sessions.swift:362-368`). |
| Переименовать | `PATCH /api/session/{id}` `{"title":"…"}`. Ответ не декодируется. Пустой `title` означает «сгенерируй заголовок», такой запрос неидемпотентен (`Sessions.swift:171-189`). |
| Архив | `PATCH /api/session/{id}` `{"archived":true|false}` → 2xx; ответ не декодируется. После этого `GET /api/session/{id}` должен содержать/не содержать `time.archived`. iOS этого не проверяет, Android проверяет (см. §8). (`Sessions.swift:210-242`.) |
| Metadata | `PATCH /api/session/{id}` `{"metadata":{…}}` — **полная замена**, не merge. iOS для Always Notify сама объединяет новые поля с имеющимися (`Sessions.swift:244-264`). Ответ не декодируется. |
| Перенос | `POST /api/session/{id}/move` `{"directory":"/new"}` → 2xx, таймаут 15 с (`Sessions.swift:191-208`). |
| Остановка | `POST /api/session/{id}/interrupt?resume=true` → обязательно JSON `{"interrupted":true|false}`. Без поля ответ считается ошибкой (`Sessions.swift:72-85`; `WireRequestTests.swift:160-174`). |
| Compact / revert / fork | `POST …/compact` `{}`; `POST …/revert/stage` `{"messageID":"…"}`; `DELETE …/revert`; `POST …/fork` `{}` → для fork `{"data":Session}`, остальные — любой 2xx (`Sessions.swift:266-310`). |
| Read receipt | `POST …/view` `{"idle":<int64 ms>}` → 2xx, идемпотентно (`Sessions.swift:320-337`). |
| В фон | `POST …/background` без тела → 2xx (`Sessions.swift:370-376`). |
| Export | `GET /api/experimental/session/{id}/export` — сырой JSON без разбора клиентом (формат серверный) (`Sessions.swift:312-318`). |

Для списков клиент дополнительно сам фильтрует `archived` и `parentID == nil`, но сервер всё равно должен поддерживать фильтры и `order=desc`: иначе поиск/архив/дерево будут работать неправильно. Курсор можно не реализовывать: вернуть все/до `limit` записи без `cursor.next` — клиент остановится. Если курсор реализован, он должен быть непрозрачной строкой и учитывать фильтры.

Практическое замечание по отображению: `title` отсутствует → клиент показывает «Untitled session»; пустой/пробельный эквивалентен отсутствию. Список проектов и сессий лучше сразу отдавать в стабильном порядке.

## 5. Сообщения, история и отправка prompt

### 5.1 История

```http
GET /api/session/{sessionID}/message?order=desc&limit=80
```

Ответ:

```json
{"data": [Message, ...], "cursor": {"next": "opaque-token"}}
```

- Клиент читает `data` и `cursor.next`; при первой загрузке передаёт `order=desc&limit=N`, при догрузке старых — `limit=80&cursor=<next>` вместо `order` (`ios/OpenCode/Server/OpenCodeClient+Transcript.swift:136-208`). `data` при `order=desc` идёт **от новых к старым**, клиент сам разворачивает массив. Для `cursor`-страницы сервер также должен вернуть newest-first. Прочие лимиты в коде: 40 и 80; конкретное значение не является серверным контрактом, сервер обязан уважать переданный `limit`.
- Если `cursor` не нужен, не возвращайте его: клиент считает историю законченной. Если возвращаете `next`, он должен вести к более старым сообщениям; сервер отвечает за сохранение `order`/фильтра в курсоре.
- Точечное чтение: `GET /api/session/{sessionID}/message/{messageID}` → `{"data": Message}` — **объект**, не массив. Используется для сверки после стрима (`Transcript.swift:159-174`).
- `Message` — union по `type`; общие обязательные поля только `id: String` и `type: String` (`Payloads.swift:338-427`). Неизвестные типы не ломают декодирование, но не отображаются.

Минимальные реальные формы:

```json
{"data":[
  {"id":"msg_user","type":"user","text":"Hello"},
  {"id":"msg_assistant","type":"assistant","content":[{"type":"text","text":"Hi!"}]}
]}
```

- У `user` текст лежит в **`text`**, а не в `content`. Опциональны `metadata`, `files`. Поле `content` у `user` при отображении не используется.
- У `assistant` текст лежит в **`content: [{"type":"text","text":"…"}]`**. `content` опционален; также опциональны `error`, `retry`, `tokens`, `model`. Если `tokens` присутствует, обязательны все числа `input`, `output`, `reasoning`, `cache.read`, `cache.write` (`Payloads.swift:385-442`).
- Верхнеуровневый `text` у assistant **не используется**. Ошибка может быть представлена как `{"type":"assistant",...,"error":{"type":"provider.no-route","message":"…"}}` (`ErrorPayload`: `type?`, `message?`, `status?`, `retryAfterMs?`). `retry` при наличии требует `at: number`, остальное опционально (`Payloads.swift:591-603`).
- `synthetic`: `description?`, `metadata?`; `text` намеренно не декодируется и не показывается. `shell`, `skill`, `compaction`, `model-switched`, `idle` поддерживаются, но для минимального чата не нужны; их поля — `Payloads.swift:394-425`.
- Если в истории будут инструменты DSH, они размещаются в `assistant.content` как `{"type":"tool","id":"…","name":"…","state":{"status":"…","input":…,"content":[…],"error":{…},"metadata":{…}},"time":{"created"?,"ran"?,"completed"?}}`. Элемент `content` инструмента: `{"type":"text","text":"…"}` или `file` с `mime`/`uri`/… . Это необязательная часть для текстового чата; форма подтверждена fixtures `OpenCodeClientDecodingTests.swift:771-799`.
- Самый простой совместимый сервер может отдавать только `user` и `assistant` выбранных типов; остальные типы лучше не присылать, если их UI не поддержан.

### 5.2 Prompt

`POST /api/session/{sessionID}/prompt` (`ios/OpenCode/Server/OpenCodeClient+Prompts.swift:38-59,86-174`), таймаут 30 с, идемпотентен по `id`.

```json
{
  "id": "msg_client_123",
  "text": "What does this do?",
  "files": [
    {"uri": "data:image/png;base64,iVBORw0KGgo=", "name": "photo.png"}
  ],
  "agents": [
    {"name": "build", "mention": {"text": "@build", "start": 0, "end": 6}}
  ],
  "skills": [
    {"id": "review", "mention": {"text": "@review", "start": 0, "end": 7}}
  ],
  "delivery": "steer",
  "metadata": {
    "displayText": "…",
    "comments": [],
    "attachments": [{"name":"notes.pdf","mime":"application/pdf","path":"/tmp/uploads/…/notes.pdf"}],
    "page": {"url":"https://…","title":"…","selection":"…","scroll":1.25},
    "voice": true,
    "notification": {"callbackURL": "https://…"}
  }
}
```

- Обязательны **`id`** и **`text`**; текст может быть пустым, если есть вложения. Остальные поля опускаются, если пусты. `id` генерирует клиент; повторы после потерянного ответа используют тот же `id`. Сервер обязан принять сообщение с данным `id` один раз; комментарий в коде: «first admission wins» (`Prompts.swift:53-54`). Практически это означает: сохранить пользовательское сообщение под этим `id` и на повтор вернуть 2xx, не создавая вторую запись.
- `files[]` — объединённый список вложений и @-файлов. Элемент: обязательный `uri`, опциональные `name`, `description`, `mention {text,start,end}`. Вложения-изображения (и PDF, читаемые моделью) уходят как `uri: "data:<mime>;base64,…"`; ссылка `media:<sha256>` используется, только если сервер уже выдал такой объект. Не-изображения сначала загружаются на сервер (см. §7.1) и затем передаются как path-reference в `metadata.attachments` и строках текста, а не как base64 в `files`.
- `agents[]` — **`{name: String, mention?: {text,start,end}}`**, без `id` и без остальных полей DTO. `skills[]` — **`{id: String, mention?: {text,start,end}}`**. Обе формы — `AutocompleteModels.swift:139-163`; именно они кодируются в `PromptBody` (`Prompts.swift:107-115,169-172`).
- `delivery`: `"steer"` или `"queue"`; отсутствие — поведение сервера по умолчанию. `steer` вставляет сообщение в текущий ход, `queue` ставит после завершения. Если поддерживаете очередь, отражайте её в `/inbox` и событиях `session.inbox.*`; иначе достаточно честно исполнять `steer`/`queue` внутри сервера. Ответ клиент не декодирует; **достаточно любого 2xx**, но тело не должно требовать JSON.
- `metadata` — необязательный свободный объект. iOS кладёт туда `displayText`, `comments: [String]`, `attachments: [FileReference]`, `voice`, `page`, `notification.callbackURL`; Android — `displayText`, `comments: [{type,text,comment?}]` (цитаты), `voice`, `attachments`, `page`, без notification. Серверу нужно **принимать и сохранять/игнорировать оба варианта**, не валидировать `comments` строго. При отрисовке user-сообщения iOS берёт `text` и `files`, а из `metadata.attachments` строит дополнительные файловые строки (`OpenCodeClient+Transcript.swift:292-312`); для простого текста достаточно `id`, `type:"user"`, `text`, остальное опционально.
- `POST` — только **admission**: ответ модели приходит асинхронно. Если сервер синхронно считает ответ дольше 30 с, POST упадёт по таймауту. Рекомендуется: сразу сохранить сообщение и вернуть 2xx, затем выполнять ход и публиковать результат/события. Финальное assistant-сообщение должно быть уже доступно через историю к моменту, когда клиент получает завершающее событие.
- Для нового сообщения сервер сам назначает id assistant-сообщения и переиспользует его в событиях (`assistantMessageID`).

### 5.3 Очередь, отмена, формы и разрешения

Это нужно не для самого первого текстового ответа, но требуется для полноценного UX; формы/разрешения особенно важны, если сервер будет использовать инструменты с подтверждением.

- `GET /api/session/{id}/inbox` → `{"data":[PendingInput]}`; `PendingInput` обязательные `id`, `type`, опциональные `payload {text?,description?,metadata?,files?}`, `delivery?`. `move` игнорируется; `user`, `synthetic`, `compaction` обрабатываются (`Payloads.swift:5-22`; `Prompts.swift:176-250`). `PATCH /api/session/{id}/inbox/{inputID}` с `{"delivery":"steer"|"queue"}` и `DELETE` того же пути — соответственно смена режима и отмена ожидающего; удаление уже отсутствующего должно отвечать 204 (`Prompts.swift:188-227`). Android при `PATCH` может получить 409, если статус уже изменился, и сверяет inbox; сервер вправе вернуть 409 на повтор.
- `POST /api/session/{id}/generate` — одноразовый вопрос: тело `{"prompt":"…","files?":[…],"skills?":[…]}` → `{"data":{"text":"…"}}`, таймаут 120 с; используется не для обычного чата (`Prompts.swift:63-83`). Ответ может содержать и лишние поля (`cost`), клиент берёт `text`.
- `POST /api/session/{id}/command` — `{"name":"<slash-команда>","text":"…","files?":[…],"agents?":[…],"skills?":[…],"delivery":"steer|queue"}` → любой 2xx, неидемпотентно (`Catalog.swift:117-156`).
- `POST /api/session/{id}/agent` `{"agent":"build"}` и `POST /api/session/{id}/model` `{"model":{"id":"…","providerID":"…","variant":"…"}}` → 2xx без разбора тела (`Catalog.swift:49-62,313-326`).
- `POST /api/session/{id}/interrupt?resume=true` → `{"interrupted": Bool}` — обязательный ответ для кнопки Stop; `resume=true` клиент передаёт всегда. Сервер должен остановить текущий ход; если `resume`, возобновить отложенные steer/queue по своей политике.

Pending requests (опционально, если инструменты запрашивают разрешения/вопросы):

```http
GET /api/permission/request?location[directory]=/work/repo
GET /api/form?location[directory]=/work/repo
```

- Permission: `{"data":[PermissionRequest]}`; обязательны `id`, `sessionID`, `action`, `resources: [String]`; опциональны `save: [String]?`, `metadata?`, `source?`. `source` требует `messageID` и `id`; `metadata.files[0].patch/file` используется для preview (`ios/OpenCode/Server/OpenCodeClient+Requests.swift:29-72`; `OpenCodePendingRequests.swift:3-25`; fixture `OpenCodeClientDecodingTests.swift:737-748`).
- Form: `{"location"?:{"directory"?},"data":[FormRequest]}`; у `FormRequest` обязательны `id`, `sessionID`, `title`, `fields[]`, опционален `metadata?`. У поля обязательны `key`, `type` (`string|number|integer|boolean|multiselect|external`), остальные — `title`, `description`, `required`, `when`, `format`, `options`, ... (`ios/OpenCode/Composer/FormModels.swift:44-162`). `sessionID:"global"` — глобальная форма; для её ответа нужен `location[directory]` из конверта (`Requests.swift:222-261`).
- Ответ на permission: `POST /api/session/{sessionID}/permission/{requestID}/reply` `{"decision":"once"|"always"|"reject","message?"}`. Ответ на форму: `POST /api/session/{sessionID}/form/{formID}/reply` `{"answer":{...}}`. Отмена: `DELETE /api/session/{sessionID}/form/{formID}[?message=…]`. Для глобальной формы добавляется `location[directory]=…`; session-scoped — без него. Ответы 2xx; 404 на уже снятый запрос клиент считает «больше не ждём» (`Requests.swift:154-368`; тесты `OpenCodeClientDecodingTests.swift:690-735`).

## 6. Realtime: SSE `GET /api/event`

### 6.1 Соединение и тайминги

- Длинный `GET /api/event`; заголовки: `Accept: text/event-stream`, `Authorization: Basic …`, `X-OpenCode-Capabilities: experimental-media-uri`, а также `X-OpenCode-Op`/`X-OpenCode-Req` (без `X-OpenCode-Attempt`) (`OpenCodeClient+Events.swift:647-663`; `PassiveNetworkWireTests.swift:45-58`).
- Только HTTP/1.1 chunked или HTTP/2; сервер не должен посылать `Content-Length` и не должен закрывать поток после первого события. 401 останавливает переподключения; иной не-2xx/сбой — ошибка потока с последующим retry (`HomeConnectionFeature.swift:340-377`).
- Транспортный idle timeout у iOS — 90 с (`ios/OpenCode/Server/OpenCodeTransport.swift:92-104`), но приложение раньше убивает «молчащий» поток через watchdog.
- **Watchdog** (`OpenCodeClient+Events.swift:460-529`):
  - `connectDeadline = 4.5 s` — за это время должна прийти **хотя бы одна строка** после открытия потока;
  - `idleDeadline = 45 s` — тишина дольше 45 с (три пропущенных heartbeat по 15 с) завершает соединение;
  - сервер поставляет `server.connected` сразу при открытии и `: heartbeat` каждые 15 с.
- **`server.connected` обязателен для состояния Connected.** `HomeConnectionFeature` выставляет `connected = true` и отправляет `.serverConnected` только при получении события `.connected`; без него UI остаётся в `reconnecting`, даже если HTTP 200 и идут heartbeat'и (`ios/OpenCode/Drawer/HomeConnectionFeature.swift:353-359`). Поэтому первый data-кадр должен быть именно `server.connected`. Если первая строка вообще не пришла за 4.5 с, watchdog рвёт соединение (`Events.swift:724-730`).
- Подключение после успешного Home snapshot открывает Home, поэтому first frame задерживать нельзя.

### 6.2 Формат кадров

Формат зафиксирован комментарием в клиенте и обоими парсерами: **одна строка `data: {json}` на событие, без `event:`, `id:` и многострочных `data:`**, плюс комментарии `: heartbeat` (`Events.swift:680-698`; Android `LiveEvents.kt:140-155`).

```text
data: {"type":"server.connected","data":{}}

: heartbeat

data: {"type":"session.execution.started","data":{"sessionID":"ses_1"}}

data: {"type":"session.text.ended","data":{"sessionID":"ses_1","assistantMessageID":"msg_a","ordinal":0,"text":"Hello"}}

data: {"type":"session.step.ended","data":{"sessionID":"ses_1","assistantMessageID":"msg_a"}}

data: {"type":"session.execution.succeeded","data":{"sessionID":"ses_1"}}

: heartbeat
```

- Клиент читает строки; `data:` должно быть в начале строки, без ведущих пробелов. После `data:` допускается пробел; JSON должен быть одной строкой. `event:`/`id:` не используются; `Last-Event-ID` серверу слать не нужно и клиент его не отправляет.
- `server.connected` может быть без `data` (`{"type":"server.connected"}`) — payload не обязателен; fixture с `data:{}` также валиден (`OpenCodeEventDecodingTests.swift:6-40`).
- Пустые строки, heartbeat и нераспознанные типы игнорируются. Невалидный JSON или несовпадающая форма `data` обычно отбрасываются без разрыва потока; кадр с `"_tag"` трактуется как серверная ошибка и **рвёт поток** (`Events.swift:880-888`). Не используйте `_tag` для штатных ошибок.
- Максимум одного кадра — 16 MiB; внутренняя буферизация — 128 событий, переполнение намеренно закрывает поток, чтобы клиент перечитал REST (`Events.swift:694-696`; `EventBatcher`). Не отправляйте огромные base64 в событиях; лучше storage + REST.
- Любая строка, включая heartbeat, сбрасывает watchdog. Полезно также отвечать на прокси с `Cache-Control: no-cache`, `X-Accel-Buffering: no` и немедленно flush'ить ответ (рекомендация реализации; клиентских проверок этих заголовков нет).

### 6.3 События

Конверт: `{"type":"<event>","data":{…}}`. Набор обрабатываемых типов — `Events.swift:768-788,890-1053`; Android поддерживает тот же набор (`LiveEvents.kt:441-459`). Дополнительные поля не ломают декодирование, но обязательные поля конкретного типа должны иметь правильные типы.

| `type` | Обязательное `data` | Что делает iOS |
|---|---|---|
| `server.connected` | — | Переводит поток/подключение в Connected. **Первый кадр.** |
| `session.execution.started` | `sessionID` | Сессия становится Working. |
| `session.execution.succeeded` / `.failed` | `sessionID` | Ход завершён, сессия Idle; инициируется сверка run-state по REST. Для открытой сессии это также вызывает чтение истории (`SessionFeature+PendingInputs.swift:307-333`). |
| `session.execution.interrupted` | `sessionID`; `reason` опционален | Завершает ход; кадр с `reason == "superseded"` игнорируется (steer сразу начинает следующий). |
| `session.created` | `sessionID`; `parentID?` | Upsert сессии. `session.forked` — новый root, `parentID` игнорируется. |
| `session.renamed` | `sessionID`, `title` | Обновляет заголовок. |
| `session.deleted`, `session.archived`, `session.unarchived` | `sessionID` | Убирает/скрывает/возвращает сессию. |
| `session.viewed` | `sessionID`, `idle` (number, ms) | Обновляет watermark прочтения; эхо собственных POST подавляется. |
| `session.moved` | `sessionID`; `location.directory` опционален | Переносит сессию; без location инвалидирует историю. |
| `session.revert.staged` | `sessionID`, `revert.messageID` | Staged undo. `session.revert.cleared/committed` — только `sessionID`. |
| `session.inbox.cancelled` | `sessionID`, `inboxID` | Убирает элемент очереди. |
| `session.inbox.enqueued` | `sessionID`; `inboxID` и `item {type,payload?,delivery?}` — для немедленного показа | С `inboxID` и item показывает постановку сразу; без них клиент перечитывает inbox. |
| `session.inbox.delivery.changed`, `.delivered` | `sessionID`; для `.delivered` `inboxID?` | Перечитать очередь/историю. |
| `session.step.started` / `.streamed` / `.ended` / `.failed` | `sessionID`, `assistantMessageID` | Жизненный цикл шага. `.ended/.failed` — durable boundary: клиент читает сообщение через REST. |
| `session.text.started` / `.delta` / `.ended` | `sessionID`, `assistantMessageID`, `ordinal`; `.delta` → `delta:string`, `.ended` → `text:string` | Живой текст. `.ended` — durable boundary → сверка REST. |
| `session.reasoning.started` / `.delta` / `.ended` | `sessionID`, `assistantMessageID`, `ordinal` | Индикатор размышления; текст reasoning не показывается и намеренно не декодируется. |
| `session.tool.input.started` | `sessionID`, `assistantMessageID`, `id`, `name` | Начало tool call. |
| `session.tool.input.delta` | `sessionID`, `assistantMessageID`, `id`; `delta?` | Аргументы инструмента. |
| `session.tool.input.ended` | `sessionID`, `assistantMessageID`, `id`; `text?` | Конец аргументов. |
| `session.tool.called` | `sessionID`, `assistantMessageID`, `id`; `input?` | Инструмент вызван. |
| `session.tool.progress` | `sessionID`, `assistantMessageID`, `id`; `metadata?` | Прогресс. |
| `session.tool.success` | `sessionID`, `assistantMessageID`, `id`; `content?:[{type,text?}]`, `metadata?` | Успех; durable boundary. |
| `session.tool.failed` | `sessionID`, `assistantMessageID`, `id`; `error?:{message?,type?}`, `content?`, `metadata?` | Ошибка; durable boundary. |
| `session.message.content.updated`, `session.synthetic`, `session.instructions.updated`, `session.agent.selected`, `session.model.selected`, `session.permissions`, `session.retry.scheduled`, `session.compaction.started/ended/failed`, `session.shell.started/ended` | `sessionID` | Инвалидация истории → перечитать REST. |
| `project.updated` | `id`, `canonical`; опционально `name`, `repository`, `icon` | Обновляет проект. |
| `model.updated` / `provider.updated` / `agent.updated` | — | Сброс каталогов; необязательное поле верхнего уровня конверта `location?: {directory?}` определяет scope (в `data` его класть не нужно). |
| `permission.asked` / `form.created` | `sessionID` **или** `form.sessionID` | Внимание/красная точка; `"global"` превращается в отсутствие ID. |
| `permission.replied` / `form.replied` / `form.cancelled` | `sessionID` | Снимает внимание/перечитывает запросы. |
| `shell.created` | `info` с `status:"running"` | Показать запущенный shell (ephemeral). |
| `shell.exited` / `shell.deleted` | `id` | Убрать shell. |
| `experimental.job.updated` | `data.info` — job DTO | Фоновая задача. |
| `rpc.opencode.goal.changed` | `data.sessionID`, `goal?` | Цель сессии. |

`_tag` (fail-кадр) и неизвестные типы не входят в таблицу: первый рвёт поток, вторые игнорируются.

### 6.4 Минимальный рабочий сценарий ответа

Для чата достаточно следующего (поля — строго по таблице):

1. На открытие потока сразу отправить `data: {"type":"server.connected","data":{}}` и далее heartbeat каждые 15 с.
2. `POST /api/session/{id}/prompt` сохраняет user-сообщение с присланным `id`, затем (после 2xx) публикует `session.execution.started` с `sessionID`.
3. Сервер генерирует ответ и **сначала** сохраняет assistant-сообщение в хранилище с выбранным `id` (например `msg_a`), затем отправляет:
   - `session.text.started` `{sessionID, assistantMessageID:"msg_a", ordinal:0}`;
   - при потоковой генерации — `session.text.delta` с `delta` и тем же `ordinal`;
   - `session.text.ended` с **полным** `text` (он же дублируется в сохранённом assistant-сообщении);
   - `session.step.ended` `{sessionID, assistantMessageID:"msg_a"}`;
   - `session.execution.succeeded` `{sessionID}`.
4. После durable boundary клиент сам делает `GET /api/session/{id}/message` (или точечное чтение) и должен увидеть финальный текст. Если сервер не желает отдавать дельты, можно не слать `delta`, но `text.started/ended` (или хотя бы `text.ended` и/или `session.message.content.updated`) нужны, чтобы живой экран обновился непосредственно от SSE; одного `execution.succeeded` достаточно для остановки индикатора и запуска run-state сверки, но не заменяет поток текста.
5. При ошибке генерации сохраните assistant-сообщение с `error` (или `idle` с `outcome:"failed"`), завершите ход через `session.execution.failed`; текст ошибки в самом событии не передаётся.

Порядок в одном потоке — порядок строк; глобального sequence нет. Если между событиями было переподключение, клиент перечитает состояние по REST, поэтому хранилище всегда должно быть источником истины.

### 6.5 Переподключение

- `Last-Event-ID`/cursor/resume нет. После обрыва клиент переподключается и заново читает снимок/историю; при следующем открытии потока iOS дополнительно забывает кэши проектов и моделей (не старше 30 с) (`Events.swift:673-676`; `HomeConnectionFeature.swift:314-413`).
- Сервер не обязан хранить журнал событий. Он обязан обеспечить, чтобы после реконнекта REST-состояние было полным и согласованным.
- Не отвечайте 401 на временные проблемы — это окончательно остановит поток. 5xx/timeout/разрыв допустимы и приведут к retry.

## 7. Необязательные возможности

### 7.1 Вложения и файлы

- **Изображения** отправляются inline как `data:` URI в `files[].uri` и показываются на сервере как part вложения. Для отображения в истории iOS ждёт у user-сообщения `files[]` с `mime`, начинающимся с `image/`, и либо `data` (base64), либо `uri`/`source.uri` вида `media:<sha256>`; поле `bytes`, `width`, `height`, `name` опциональны, а у объекта `source` обязательно поле `type` (`Payloads.swift:452-557`). Простого возврата исходного `{"uri":"data:...","name":"..."}` **недостаточно** для рендера: сервер должен нормализовать вложение в DTO с `mime` + `data` (или media-ссылкой). Если изображения не поддерживаются, чат всё равно работает текстом.
- Комментарий в `AttachmentFileType.swift:10-12` фиксирует, что сервер отвергает inline-вложения больше **20 МиБ**; порог клиента — `20 * 1024 * 1024` байт, и более крупные файлы уходят path-маршрутом. При чтении истории iOS принимает не более 16 inline-изображений, не более 20 000 000 байт на изображение и 32 000 000 байт суммарно (`Payloads.swift:446-450`). Это клиентские лимиты/ожидания; серверный лимит можно ниже, но тогда вложение не отправится.
- **Не-изображения** (`/api/experimental/fs/write`):

```http
POST /api/experimental/fs/write?location[directory]=/work/repo&path=/tmp/uploads/<uuid>/<name>
Content-Type: application/octet-stream
Accept: application/json
Authorization: Basic …
<сырые байты файла>
```

  Ответ — `{"data":{"path":"<абсолютный путь>"}}`. Путь строится как `<paths.tmp>/uploads/<uuid>/<sanitized-name>`; сначала читается `/api/info`, и если `paths.tmp` нет — вложения-файлы недоступны. Размер таймаута 120 с, загрузка идемпотентна по фиксированному пути (`OpenCodeClient+Files.swift:226-367`). После загрузки клиент кладёт `{"name","mime","path"}` в `metadata.attachments` и строку ``Attached file: `<path>` `` в модель-видимый текст (`ComposerFileAttachment.swift:8-26`). Для рендера чипа достаточно вернуть `metadata.attachments` (`OpenCodeClient+Transcript.swift:300-308`); серверу нужно сохранить сам файл по пути, если он реально читает вложение.
- **Раздача файлов:** `GET /api/fs/read/<relative-path>?location[directory]=<session dir>` с Basic (маркированные изображения), `GET /api/experimental/machine/file/read?path=<machine>:<path>` (опционально), `GET /api/fs/list` → `{"location":{"directory"},"data":[{"path","type":"directory|file"}]}`. Всё это нужно только для браузера файлов/рендера картинок, не для чата (`OpenCodeServer.swift:332-369`; `OpenCodeClient+Files.swift:370-395`).
- **`media:<sha256>`** — расширение, которое клиент рекламирует заголовком; сервер может его не использовать. Если использует: `GET /api/experimental/media/{64-hex}` отдаёт blob, поддерживает `Authorization`, ETag (значение — хеш) и `If-None-Match` → 304; превью — `GET /api/experimental/media/{hash}/{320w|640w|1280w}` с приблизительными ограничениями 16/64/192 КиБ (`MediaReferenceClient.swift:496-535`; `MediaPreviewLoader.swift:6-19,574-595`). Это отдельный необязательный контракт для изображений; без него отдавайте inline.
- `GET /api/fs/find?location[directory]=…&query=…&type=file&limit=…` → `{"data":[{"path":"…"}]}` — автодополнение @-файлов (`Catalog.swift:78-114`). `GET /api/fs/list`, `/api/fs/find` можно вернуть пустыми `data: []`, если не поддерживаются, но не ломайте форму там, где ответ ожидается.

### 7.2 Каталог моделей, агентов, команд

Клиент вызывает это при открытии/смене сессии; неуспех `/api/model` валит загрузку каталога, остальные ошибки частично терпимы (`Catalog.swift:183-310`).

- `GET /api/config?location[directory]=…` → **голый массив** записей. iOS берёт последнюю запись, где удалось прочитать `model`, и только у записей с `type:"document"` смотрит `info.model` в одной из двух форм: строка `"provider/model#variant"` или объект `{"providerID":"…","model":"…","variant"?: "…"}`. Неизвестные типы записей, ошибки формы и `404` дают «модель не настроена». Пример: `[{"type":"document","info":{"model":"openai/gpt-5.4#high"}}]` (`Payloads.swift:274-308`; `WireRequestTests.swift:542-573`). Для iOS это способ узнать модель, явно выбранную в конфиге, и отличить её от fallback сервера.
- `GET /api/provider?location[directory]=…` → `{"data":[{"id":"openai","name?":"OpenAI"}]}`. Обязателен `id`; имя опционально (`Payloads.swift:202-211`).
- `GET /api/model?location[directory]=…` → `{"data":[ModelInfo]}`. У `ModelInfo` обязательны `modelID`, `providerID`, `name`, `enabled: Bool`, `status: String`; опциональны `id`, `canonical`, `package`, `capabilities.input[]`, `limit.context`, `variants[{id}]`. iOS оставляет только `enabled == true && status == "active"`; `variant` с id `"default"` отбрасывается (`Payloads.swift:213-271`). Простейший валидный элемент: `{"modelID":"local","providerID":"dsh","name":"DSH","enabled":true,"status":"active"}`.
- `GET /api/model/default?location[directory]=…` → `{"data": ModelInfo | null}`; вызов необязательный, 404 допустим. Ответ нужен iOS, чтобы отличить настроенную модель от собственного fallback сервера; сам клиент по конфигу решает, какую модель предпочесть для новой сессии (`Catalog.swift:202-206,285-290`).
- `GET /api/agent?location[directory]=…` → `{"data":[{"id?","name?","description?","mode?","hidden?","model?"}]}`. В декодере `name` при отсутствии берётся из `id` (и наоборот), поэтому на практике нужно прислать хотя бы одно осмысленное из двух; обычно присылают оба. `mode` по умолчанию `"subagent"`, `hidden` — false (`AutocompleteModels.swift:10-53`). Для @-упоминаний iOS оставляет `!hidden && mode != "primary"`; для переключателя primary-агента — `!hidden && (mode == "primary" || mode == "all")` (`Catalog.swift:20-46`; `AgentPicker.swift:29-33`).
- `GET /api/skill?location[directory]=…` → `{"data":[{"id","name","description?"}]}` (`AutocompleteModels.swift:3-8`).
- `GET /api/command?location[directory]=…` → `{"data":[{"name":"…","description?":"…"}]}` — slash-команды; обязателен только `name` (`AutocompleteModels.swift:55-63`). Если команды не поддерживаются, верните `{"data":[]}`.
- `/api/config`, `/api/model/default` и `/api/provider` считаются необязательными при загрузке каталога: ошибка любого из них не мешает загрузить список `/api/model` (`Catalog.swift:202-290`). `/api/model` — обязательная часть каталога; для `/api/agent`, `/api/skill`, `/api/command`, если отвечаете, используйте правильные конверты.
- `/api/plugin` и `POST /api/rpc/mobile-notifications/pair` относятся к iOS-плагину уведомлений (callback-URL, публичные ключи). Для pairing и чата они не требуются; полный контракт уведомлений в этом отчёте не разбирается.

## 8. Сравнение с Android-клиентом

Android в этом же срезе уже портирован на V2 и использует те же маршруты/конверты/SSE. Проверено по `android/server/src/main/kotlin/ai/opencode/server/...`; отличия ниже — это отличия **клиентов**, а не разные серверные API. Один сервер может обслуживать оба.

| Аспект | iOS | Android | что должен уметь сервер |
|---|---|---|---|
| Pairing payload | JSON/deep links/`opencode.ai/pair#`/direct; `name` чистится до 64 | Те же схемы; `name` только trim; `opencode-ios` тоже поддерживается (`OpenCodePairingLink.kt:15-17,224-281`) | Отдавать стандартный payload. Не добавлять query к `/auth/connect/<code>`: Android отклоняет любые query/fragment, iOS — все, кроме tracking. |
| Погашение | GET без auth, 15 с, redirects off; после успеха один `/api/info` | То же (`LiveConnection.kt:36-84`) | Одноразовый код, `{token,device?}`, 401 для использованного. |
| `/api/info` health | `version` + `pid`; опционально `urls,hostname,paths.tmp`; redirects off | `version` + `pid` + `urls?`; те же redirects/identity (`LiveConnection.kt:27-34`; `Payloads.kt:125-129`) | Возвращать объединённый набор; лишние поля Android игнорирует. |
| Session DTO | `time {updated,idle?,viewed?,archived?}`; есть `metadata.notification.always` | `time {updated,busy?,idle?,viewed?,archived?}`; **нет** `metadata` в `SessionPayload` (`Payloads.kt:206-218,287-295`) | Обязательные поля одинаковы. `busy` можно не слать (его нет в iOS DTO и iOS игнорирует). `metadata` для Android игнорируется; для Always Notify нужен iOS-формат. |
| Список сессий | `parentID=null&archived=false&order=desc&limit=50`; фильтры; cursor | Те же параметры; фильтрует сама (`LiveSessions.kt:84-160`) | Поддерживать фильтры/лимит; курсор общий. |
| Архив | PATCH → 2xx; проверки нет | PATCH, затем GET и требует `time.archived != null`, иначе «сервер не поддерживает архивацию» (`LiveSessions.kt:176-199`) | Реально устанавливать `time.archived`; после PATCH последующий GET должен отражать состояние. |
| Prompt body | `id,text,files?,agents?,skills?,delivery?,metadata?`; `notification.callbackURL` умеет; `comments: [String]` | То же; `metadata` без notification, `comments` — объекты цитат `{type,text,comment?}`, `id` nullable только у transient-генерации (`LivePrompts.kt:96-177`) | Принимать любые `metadata`; `id/text` обязательны; дедупликация по `id`; `agents/skills`-формы одинаковые. |
| Каталог моделей | `/api/config` (голый массив), `/api/provider`, `/api/model`, `/api/model/default` | В `LiveCatalog.kt` этого среза `/api/config` не читается; используются `/api/model`, `/api/model/default`, `/api/provider` | Если отдаётся `/api/config`, он должен быть голым массивом: ошибка чтения не ломает загрузку `/api/model`, но лишает iOS сведений о выбранной в конфиге модели. Android к маршруту не обращается. |
| SSE | `/api/event`, 4.5 с/45 с watchdog, `server.connected` первым, `data:` + `: heartbeat` | Тот же формат и те же watchdog-константы (`LiveEvents.kt:140-163,219-297`); тот же набор событий | Один поток удовлетворяет обоим; заголовки `Op/Req` и capabilities Android тоже шлёт, `Attempt` у SSE нет в обоих. |
| SSE headers | Op/Req + capabilities, без Attempt; Authorization | Op/Req + capabilities, Authorization; без Attempt (`LiveEvents.kt:116-124`) | Не требовать заголовков. |
| Вложения | Inline images/PDF в `files`; остальные — upload + path refs | Тот же `/api/experimental/fs/write`, те же `PromptBody.File`/path refs (`LiveFiles.kt:135-156`; `LivePrompts.kt:109-111`) | Общий путь загрузки. |
| Хранилище | Keychain (`saved-server/saved-servers`) | Keystore-шифрование (`SharedKey.keychain`; `LiveSharedBytes.kt`) | На протокол не влияет. |

Дополнительные клиентские отличия, не требующие ветвления сервера: Android разбирает direct-link строже (только чистый путь без query/fragment), его `deepLinkURL` также генерирует `opencode-ios://pair`; Android после pairing предпочитает адреса, перечисленные в самой ссылке (`preferredURLs`), и тоже игнорирует сбой post-redeem `/api/info`. iOS-клиент использует `keychain`-обёртку; Android — AES-Keystore поверх no-backup файлов. Для DSH-сервера всё это означает: **делайте один общий V2-контракт с полным набором полей `/api/info`, session/time, prompt agents/skills и SSE**; специфичные поля (`metadata`, `busy`, `preferredURLs`) должны быть безвредны для второй платформы.

## 9. Тесты и fixtures как исполняемая спецификация

Наиболее полезные опоры при реализации:

- `ios/OpenCodeTests/OpenCodeEventDecodingTests.swift:6-40` — точные SSE-кадры (connected, execution/text/reasoning/tool) и глобальные формы `sessionID:"global"`. Полный набор событий — `:41-265`.
- `ios/OpenCodeTests/WireRequestTests.swift:186-239` — точные тела prompt/command/generate и id-дедупликация на уровне ожиданий; `:160-174` — `interrupt?resume=true` и обязательный `interrupted`; `:488-573` — `/api/config` как голый массив из `document` и `info.model` в обеих формах.
- `ios/OpenCodeTests/AppFeatureTests.swift:681-711` — одноразовый pairing-код, 401 без повтора; `:713-765` — запрет редиректов для pairing и health при обычном redirect-follow для остальных запросов.
- `ios/OpenCodeTests/P1server2Tests.swift:211-273` — post-redeem `/api/info` 503/302 не ломает pairing, запрос ровно один и с `probeTimeout`.
- `ios/OpenCodeTests/PairingDeviceNameTests.swift:11-28` — `device.name` опционален и lenient.
- `ios/OpenCodeTests/OpenCodeClientDecodingTests.swift:67-116` — обязательные поля Session/time/archive и фильтрация архивных; `:690-748` — permission/form DTO и ответы; `:771-799` — tool state fixtures; `:509-536` — inbox/synthetic.
- `ios/OpenCodeTests/PassiveNetworkWireTests.swift:35-58` — SSE без `X-OpenCode-Attempt`, уникальные Op/Req; `:60-70` — внешние картинки не получают серверные correlation-заголовки.
- `ios/OpenCodeTests/WireFixture.swift` — URLProtocol-фикстура с JSON/SSE/открытыми/зависшими ответами; удобный образец ожидаемых форм запросов.
- Android: `android/server/src/test/kotlin/ai/opencode/server/OpenCodeEventDecodingTests.kt`, `PairingDeviceNameTests.kt`, `OpenCodeClientDecodingTests.kt`, `ConnectionHealthTests.kt`; `android/server/src/main/.../live/WireRequestTests`-аналоги в `android/server/src/test/.../WireRequestTests.kt`.

Эти тесты подтверждают, что минимальные JSON-примеры выше декодируются обоими клиентами; они не заменяют сквозную проверку с живым сервером и UI.

## 10. Быстрый чек-лист серверу

1. `GET /api/info` → прямой JSON с `version`, `pid`, желательно `urls`, `hostname`, `paths.tmp`; без редиректов.
2. `GET /api/project` → **голый массив**; `GET /api/session` → `{"data":[]}`; `GET /api/session/active` → `{"data":{}}`. Все три должны отвечать до открытия SSE.
3. `GET /auth/connect/{code}` → одноразовый `{"token":…}`; 401 на повтор; 404 если не поддерживается; без `Authorization`-требований.
4. `POST /api/session` → `{"data":Session}` (идемпотентно при переданном клиентом `id`); `GET /api/session/{id}` → `{"data":Session}`; `GET /api/session/{id}/message` → `{"data":[user/assistant...]}`; user — `text`, assistant — `content[].text`.
5. `POST /api/session/{id}/prompt` → 2xx, сохранить user с тем же `id`, работать асинхронно; повтор того же `id` не создаёт дубль.
6. `GET /api/event` → немедленно `data: {"type":"server.connected","data":{}}`, heartbeat `: heartbeat` каждые 15 с, единая строка на событие; хранить финальный текст до `text.ended`/`execution.succeeded`.
7. Для обычного UI: `/api/location` (прямой `{directory}`), `/api/config` (**голый массив**), `/api/provider`, `/api/model`, `/api/model/default`, `/api/agent`, `/api/skill`, `/api/command` — с правильными конвертами; `POST …/interrupt` → `{"interrupted":bool}`.
8. Для обоих клиентов: выставлять `time.archived`; отдавать `time.updated` числом; не требовать `busy`/`metadata`; принимать оба варианта `metadata.comments`; не добавлять query к pairing direct-link.

Если сервер реализует пункты 1–6, официальный iOS-клиент уже сможет подключиться, открыть существующую сессию или создать новую, отправить текст и получить ответ; остальные пункты нужны для богатого UI, вложений, очередей и уведомлений.
