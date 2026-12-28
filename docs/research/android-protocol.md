# Android-клиент OpenCode Mobile: протокол для совместимого сервера

Исследован клон `opencode-mobile`, ветка `dev`, коммит `62b6841` (`feat(ios): load right-sized image previews after text (#422)`). Клон не изменялся; приложение не запускалось. Все пути ниже даны относительно `android/`, если не указано иное. Строки — по этому коммиту.

Это **V2-контракт**: Android-клиент не использует старые маршруты вида `/session` или `/provider` без `/api`, не запрашивает `/api/config` вообще и не зависит от OpenAPI-описания. Ответы декодируются локальными DTO; неизвестные JSON-поля игнорируются, но обязательные поля должны присутствовать и иметь точный тип. Клиентский JSON-кодек: `server/src/main/kotlin/ai/opencode/server/internal/JsonReading.kt:23-27` (`ignoreUnknownKeys = true`, `explicitNulls = false`, `encodeDefaults = true`).

## 1. Краткий минимальный контракт

1. `GET /auth/connect/{code}` без Authorization → `200 {"token": "...", "device"?: {"name": "..."}}`. Токен сохраняется как пароль Basic-аутентификации, username всегда `opencode`.
2. `GET /api/info` с `Authorization: Basic ...` → `{"version":"…","pid":123,...}`. Для сервера без пароля с несколькими адресами дополнительно применяется проверка списка `urls` (см. §3.1). У pairing-сервера пароль есть.
3. `GET /api/project` и `GET /api/session?parentID=null&archived=false&order=desc&limit=50` и `GET /api/session/active` — домашний снимок.
4. `GET /api/session/{id}/message?…` — история; `POST /api/session/{id}/prompt` — отправка; `POST /api/session/{id}/interrupt?resume=true` — отмена.
5. `GET /api/model`, `/api/agent`, `/api/command` с `location[directory]` — каталоги для выбора модели/агента/команды; ответы `{data:[…]}`.
6. `GET /api/event` (`Accept: text/event-stream`, Basic) — единственный real-time транспорт для чата. Формат: строки `data: {json}`; сервер присылает `server.connected` сразу после открытия и затем heartbeat с интервалом около 15 с (молчание более 45 с считается обрывом).

Полный минимальный маршрут и точные DTO — в следующих разделах.

## 2. Pairing

### 2.1. Какие ссылки принимаются

Единый разбор — `server/src/main/kotlin/ai/opencode/server/OpenCodePairingLink.kt`. Открытые системой ссылки разбираются строго (`decode`, строки 90-96), вставленный/отсканированный текст — более терпимо (`decodeCopied`, 134-150).

Поддерживаемые формы:

| Форма | Пример | Условия |
| --- | --- | --- |
| JSON-объект | `{"code":"Ab3_x-9Q","urls":["http://192.168.1.10:4196"],"name":"Box"}` | Ровно строковый `code`, массив строковых `urls`; `name` необязателен. |
| Страница pairing | `https://opencode.ai/pair#<base64url(JSON)>` | Только https, хост `opencode.ai`, путь `/pair` или `/pair/`, без query/порта/учётных данных. Fragment — base64url (с padding или без) JSON той же формы. |
| Deep link | `opencode://pair?code=…&url=…` или `opencode-ios://pair?...` | Схема `opencode` или `opencode-ios`; authority/host `pair` или `connect`. |
| HTTP endpoint | `http://host:4096/auth/connect/<code>` | Ровно 4 сегмента пути: пустой, `auth`, `connect`, `<code>`. |
| Текст вокруг ссылки | вывод `opencode pair`, ссылка в предложении/скобках, перенесённая строка | Только для `decodeCopied`; извлекаются URL-ы регуляркой, завершающая пунктуация отбрасывается. |

Правила кода (`OpenCodePairingLink.kt:328-329`): непустая строка из `A-Z a-z 0-9 - _`. Длина не проверяется. Base64url-декодер фрагмента принимает алфавит URL-safe и `=` (`169-176`).

Deep link (`224-271`):
- `code` — обязателен в query либо как один сегмент пути; если заданы оба, они должны совпадать.
- Адреса — один или несколько query-параметров `url`, и/или `urls` (JSON-массив строк либо одна строка).
- `name` — необязателен, повтор запрещён; пустой считается отсутствием имени.
- Любой неизвестный параметр (`token`, `username`, `password`, `label` и т.п.) отклоняет ссылку. Query не может быть пустым. Логин/пароль/порт/fragment в deep link запрещены.

Адрес сервера (`originProblem`, `296-316`): только `http` или `https`, непустой host, без userinfo, query, fragment и пути (кроме `/`). Один плохой адрес отклоняет весь код. Адреса нормализуются до `scheme://authority`; порт по умолчанию не дописывается. Первый адрес — основной, остальные — alternate.

### 2.2. Проверка перед спариванием

`app/src/main/kotlin/ai/opencode/app/AppFeaturePairing.kt:71-83`:
- `validatePairing` вызывает `decodeCopied`.
- Если код не распознан, но содержит структурно верный payload с плохим адресом, показывается этот адрес и причина (`unusableAddress`).
- **Только loopback-адреса запрещены**: если все адреса из кода `127.0.0.1`, `localhost`, `::1` и т.п., приложение отказывается ещё до сети.
- При нескольких адресах loopback-адреса отбрасываются, если есть хотя бы один не-loopback (`redeemOrigins`, `OpenCodePairingLink.kt:43-53`).
- HTTPS не обязателен. Открытый HTTP разрешён только к частным адресам: RFC1918, link-local, CGNAT `100.64/10`, loopback, IPv6 ULA/link-local, localhost и доменам без точки, `.local`, `.ts.net`, `.netbird.cloud`, `.netbird.selfhosted`, `.home.arpa`, `.internal` (`server/src/main/kotlin/ai/opencode/server/TransportSecurity.kt:12-48`). Публичный HTTP отвергается платформенным cleartext-исключением. Для внешнего/IP-адреса нужен HTTPS.

Сканирование QR и вставка текста передают содержимое в этот один валидатор; та же функция используется для ссылок, открытых из других приложений, браузера и транскрипта (`MainActivity.kt:305-316`, `AppFeaturePairing.kt:96-121`). **QR и вставка сразу запускают redeem после успешной локальной проверки**: `AppFeature.pair` вызывает `validatePairing`, затем `redeem`, без отдельного экрана подтверждения (`app/src/main/kotlin/ai/opencode/app/AppFeature.kt:954-992`). Подтверждения `pendingPairing` требует только внешняя/неожиданная ссылка: deep link, ссылка из браузера или транскрипта (`AppFeaturePairing.kt:92-141`). Поэтому для QR-кода с недоступным адресом сетевой запрос выполняется сразу, а повторно использовать отвергнутый сервером код нельзя.

### 2.3. HTTP-обмен

`server/src/main/kotlin/ai/opencode/server/live/LiveConnection.kt:36-84`:

- Метод: **GET**.
- Путь: `/auth/connect/{code}` (код подставляется как сегмент без дополнительного percent-encoding; допустимый алфавит безопасен).
- **Без Authorization**: создаётся анонимный `OpenCodeServer(username="opencode", password="")` (`45-51`). Код — одноразовый credential.
- Таймаут 15 с на попытку; ровно одна отправка на адрес (`RetryPolicy.once`, `RequestIdempotency.Unsafe`).
- Редиректы запрещены. Параллельно опрашиваются все пригодные адреса; первый успех отменяет остальные. Один код расходуется уже при получении запроса, поэтому повтор GET недопустим.
- Ожидается HTTP 2xx и JSON:

```json
{
  "token": "1700000000.signature-or-any-opaque-token",
  "device": { "name": "My Laptop" }
}
```

`token` обязателен, строка. `device.name` необязателен; отсутствие или неверный тип не ломают pairing. Имя обрезается; пустое = нет имени (`live/Payloads.kt:169-181`). Точный формат токена клиент не проверяет; он лишь распознаёт pairing-токен регуляркой `^[0-9]{10,}\.[A-Za-z0-9_-]{20,}$` для UI/диагностики (`OpenCodeServer.kt:302-303`). В Basic можно вернуть любой токен, но для сходства лучше такой формат.

После успеха клиент создаёт `OpenCodeServer(url=origin, username="opencode", password=token, name=link.name ?: session.device.name)` (`LiveConnection.kt:53-54`). Затем делает **обычный авторизованный `GET /api/info`** (необязательный, ошибки глотаются) и берёт из него `urls` и `hostname` (`75-83`). Итоговый сервер:
- `url` — первый ответивший адрес;
- `alternateURLs` — остальные адреса из кода и `info.urls`, без loopback/невалидных/дублей;
- `preferredURLs` — адреса из самого кода (они имеют приоритет при гонке);
- `reportedHostname` — очищенное `info.hostname` (если есть);
- `name` — имя из ссылки, иначе `device.name`; имя из `info.hostname` используется только как запасное отображаемое имя.

### 2.4. Ошибки pairing

`LiveConnection.kt:99-115`, `OpenCodeClientError.kt`:
- Любой адрес ответил `401` (и ни один не преуспел) → сообщение «код истёк/уже использован», те же настройки pairing.
- Иначе любой `404` → «сервер не поддерживает такой pairing; обновите Desktop/CLI либо введите адрес вручную».
- Иначе возвращается последняя транспортная/HTTP-ошибка. Клиент различает недоступный хост, таймаут, TLS и т.п.
- При открытии ссылки неверный формат → «не похоже на pairing-код»; loopback → отдельное понятное сообщение; плохой адрес → причина с адресом (без userinfo/query/fragment, ≤80 символов).
- Сервер может также вернуть обычный JSON ошибки; клиент для `/auth/connect` его не разбирает специально: важен статус.

### 2.5. Хранение

Сервер — `@Serializable data class OpenCodeServer` (`OpenCodeServer.kt:25-52`): `url`, `username`, `password`, `alternateURLs`, `name`, `headers`, `preferredURLs`, `reportedHostname`. Сохраняется целиком в keychain/защищённое хранилище как `savedServers`; активный — `savedServer` (`ServerSharedKeys.kt`, `docs/parity/server.md:57`). Пароль/токен не логируется. Идентификатор для дедупликации — `username + "|" + отсортированные candidateURLs` (`OpenCodeServer.kt:70-74`), поэтому смена активного адреса не создаёт дубль. Ручной ввод принимает URL, username и пароль; пустой username означает `opencode` (`app/src/main/kotlin/ai/opencode/app/AppFeature.kt:183-190`, `AppFeatureServers.kt:56-69`). Для совместимого сервера достаточно pairing.

## 3. Определение совместимого сервера и `/api/info`

### 3.1. Health probe

`LiveConnection.kt:27-34` → `GET /api/info`:
- Таймаут 3.5 с, одна попытка, **без редиректов**, без повторов; probe не расходует одноразовые коды.
- Авторизация обычная Basic, если в записи сервера есть пароль.
- Заголовки: `Accept: application/json`, `Authorization`, capability/correlation (см. §4). `User-Agent` не задаётся явно (OkHttp по умолчанию).
- Ответ обязан декодироваться в `ServerInfoPayload`:

```json
{
  "version": "2.1.0",
  "pid": 12345,
  "urls": ["http://192.168.1.10:4096"]
}
```

Обязательны `version` (строка) и `pid` (целое число). `urls` — необязательный массив строк; неизвестные поля игнорируются (`live/Payloads.kt:124-149`). Пустой `version` не запрещён, но версия влияет на каталог моделей и аудиовходы.
- Ответ иной формы, HTML, 401 или любой иной не-2xx считаются несовместимым/недоступным сервером. `401` не принимается как «сервер жив» (`LiveConnection.kt:20-25`).
- Проверка идентичности (`ServerInfoPayload.identifies`, `137-149`) включается только при **пустом пароле и более чем одном адресе** (`password.isNotEmpty() || candidateURLs.size <= 1` → проверка не нужна). После pairing пароль есть, поэтому проверка не применяется. Для сервера без пароля с несколькими адресами: если ответ пришёл на нелокальный адрес и `urls` отсутствует, это принимается; если `urls` есть, он должен пересекаться с любым из наших адресов. Для ответа на локальный адрес `urls` обязателен и должен пересекаться с нашими **нелокальными** адресами, если они есть, иначе с остальными локальными. Это защита от чужого OpenCode по тому же LAN-адресу.
- `hostname` в `info` необязателен (строка); используется только для имени. `paths.tmp` нужен только для загрузки файлов (`InfoPayload`, `Payloads.kt:183-187`).

### 3.2. Версия и capability

- `version` сохраняется в `OpenCodeReadCache` как версия сервера (`LiveConnection.kt:33`) и влияет на приём аудио по моделям (порог 2.5.x/2.5.2, dev-сборки ≥1437; `Payloads.kt:247-271`). Это не строгий gate подключения: неизвестная версия просто отключает аудиовходы.
- В запросах рекламируется `X-OpenCode-Capabilities: experimental-media-uri` (`LiveTransport.kt:63-75`). Сервер вправе его игнорировать и отдавать inline-base64; клиент поддерживает оба варианта.
- Проверки минимальной версии в pairing/health нет; нужна лишь форма `/api/info` и последующих DTO.
- Никаких `serverID`/`capabilities`/флагов в ответе `/api/info` клиент не требует. `agent.updated`, `model.updated` и т.п. — только SSE-события.

## 4. HTTP-транспорт и авторизация

`LiveTransport.kt:287-348`, `OpenCodeServer.kt:156-165, 219-240`.

Каждый обычный запрос:
- `Accept: application/json`.
- `Authorization: Basic base64("opencode:" + token)` при непустом пароле. Это **Basic**, не Bearer. Username по умолчанию для pairing — `opencode`; произвольный сохранённый username также кодируется.
- `X-OpenCode-Capabilities: experimental-media-uri`.
- `X-OpenCode-Op: <UUID uppercase>` — идентификатор логической операции; стабилен между retry.
- `X-OpenCode-Req: <новый UUID uppercase>` — на каждую попытку.
- `X-OpenCode-Attempt: <1,2,…>` — номер попытки.
- Пользовательские заголовки сохранённого сервера (например, Cloudflare Access) добавляются до Basic; Basic всегда перекрывает `Authorization`.
- `User-Agent` явно не задаётся; OkHttp добавляет свой.
- Тела с JSON: `Content-Type: application/json`; пустое тело для POST/PUT/PATCH без контента отправляется нулевой длины без Content-Type. PUT/PATCH/POST без body допустимы.
- Таймаут по умолчанию 10 с (connect/read/write). Длинные операции: prompt 30 с, `/wait` 25 с, загрузка 120 с, каталог моделей 60 с, агенты/команды/навыки 20 с.
- Редиректы по умолчанию следуются (кроме pairing, probes и push). 401/403/любой не-2xx — исключение; тело ошибки обычно не является DTO и не должно парситься как успешный ответ.
- Успех — любой 2xx; тело декодируется, если метод объявлен возвращающим DTO. Для POST, чей результат не нужен, тело может быть пустым/любым и не парсится.

Точные заголовки SSE: `Accept: text/event-stream`, Basic, `X-OpenCode-Op`, `X-OpenCode-Req`, capability; `X-OpenCode-Attempt` не ставится (`LiveEvents.kt:118-123`).

Формат ошибок и статусов:
- Клиент не требует конкретного JSON-тела ошибки, но разбирает несколько тегов, чтобы показать причину: `404` с `_tag: "LocationNotFoundError"` означает исчезнувшую папку (только при таком теге, не при любом 404); `_tag: "CommandExecutionError"` — причину отказа команды, например превышение лимита; `_tag: "InvalidRequestError"` с `field: "files"|"skills"` или `kind: "integration_authorization"` — причину отказа prompt/подключения (`OpenCodeClientError.kt:92-113`, `WireRequestTests.kt:66-103`). В остальных случаях показывается HTTP-статус.
- `401` → «учётные данные отклонены»; `403` специальной ветки не имеет (общее «HTTP 403»), но и не считается успехом. `404` на `/api/info`/pairing имеет особые подсказки; `404` на сессии трактуется как отсутствие сессии. `422` — обычная не-2xx ошибка без повтора; `_tag: "InvalidRequestError"` из неё может дать текст причины, но не является обязательным.
- `408`, `429` и `5xx` считаются временными в соответствии с политикой конкретного запроса; для идемпотентных запросов также `502/504/520-527/530`; `Retry-After` (секунды или HTTP-date) уважается. Для неидемпотентного POST, который мог дойти, повтора нет. `/wait` повторяется отдельно: `408` при активной сессии — штатный сигнал переармировать ожидание (`LiveSessions.kt:25-65`).
- Серверные события ошибок: SSE-кадр с `_tag` → соединение завершается ошибкой (клиент не пытается частично применить кадр). См. §6.

## 5. Базовые REST-запросы и DTO

### 5.1. Home snapshot: projects + sessions + active

`live/LiveFamily.kt:35-70`. Три параллельных GET:

1. `GET /api/project` — **без query**, ожидает голый массив (не `{data:…}`):

```json
[
  {
    "id": "proj_123",
    "canonical": "C:\\work\\repo",
    "name": "My Repo",
    "repository": "owner/repo",
    "icon": { "...": "необязательно" }
  }
]
```

`ProjectPayload`: обязательны `id` (string) и `canonical` (string); `name`, `repository`, `icon` необязательны (`live/Payloads.kt:189-204`). Клиент показывает `name` либо выводит имя из canonical/repository. `canonical` — директория проекта. `id` сохраняется, но для сессий обязателен `projectID`. Иконка — произвольный объект, который умеет разбирать `OpenCodeProjectIcon`; можно не присылать.

2. `GET /api/session?parentID=null&archived=false&order=desc&limit=50`:

```json
{
  "data": [
    {
      "id": "ses_abc",
      "projectID": "proj_123",
      "title": "Fix build",
      "time": {
        "updated": 1760000000000,
        "busy": 1760000000123,
        "idle": 1760000000456,
        "archived": null
      },
      "location": { "directory": "C:\\work\\repo" },
      "model": { "id": "model-id", "providerID": "provider-id", "variant": "high" },
      "parentID": null,
      "agent": "build",
      "cost": 0.0123,
      "revert": { "messageID": "msg_..." }
    }
  ],
  "cursor": { "next": "opaque-next-page-token" }
}
```

Точные обязательные поля `SessionPayload` (`Payloads.kt:206-218`): `id` (string), `projectID` (string), `time` (object с обязательным `updated` числом — epoch миллисекунды), `location` (объект с обязательным `directory`, строка). Всё остальное необязательно: `title` (string), `model` ({id, providerID, variant?}), `parentID`, `agent`, `cost`, `revert.messageID`; внутри `time` — `busy`, `idle`, `viewed` (число), `archived` (число epoch-ms). `title` отсутствует/пустой → локальный placeholder «Untitled session». `time.updated` обязателен, иначе весь Home падает. Top-level `cursor.next` необязателен. `data` обязателен. Пустой список валиден.

`requestHomeSnapshot` отбрасывает сессии с `time.archived`, даже если сервер проигнорировал `archived=false`. `parentID=null` — буквальная строка `null` в query (как в URL); OkHttp отправит её так. `limit=50` — максимум не гарантируется клиентом, сервер сам решает. Клиент затем дедуплицирует/запрашивает родителей активных через `GET /api/session/{id}`.

3. `GET /api/session/active` — ожидает `{ "data": { "<sessionID>": { "type": "..." }, ... } }`:

```json
{ "data": { "ses_abc": { "type": "running" } } }
```

`ActiveSessionPayload` требует только строковое `type`; значение не интерпретируется при разборе, важен сам факт наличия ключа. `data` — объект (может быть пустым). Ошибка любого из трёх запросов валит Home snapshot; порядок приоритета ошибок: projects → sessions → active (`LiveFamily.kt:49-54`). Поэтому для минимального подключения все три должны вернуть 2xx и корректные типы; `/api/session/active` можно вернуть `{ "data": {} }`.

### 5.2. Список сессий, поиск, архив

- `GET /api/session?parentID=null&archived=false&order=desc&limit=50` — Home (выше).
- `GET /api/session?parentID=null&archived=false&order=desc&limit=N&search=<text>` — поиск/упоминания; `includeEmptySearch=true` может прислать `search=` пустым (`LiveSessions.kt:81-129`).
- `GET /api/session?parentID=null&archived=true&order=desc&limit=N[&search=…]` — архив.
- `GET /api/session?limit=N&search=…&parentID=null&archived=false&order=desc` — drawer-страницы (`requestSessionPage`, `88-113`). Для продолжения передаётся только `limit` и `cursor=<next>`; сервер должен сам помнить фильтры для cursor. Если `data` пуст, пагинация считается оконченной даже при наличии cursor.
- `GET /api/session?parentID=<id>&order=desc&limit=100` — дети семейства (subagents); `archived` здесь не передаётся.
- Home и списки принимают как `{data:[...], cursor?}`, так и (в некоторых путях) `{data:[...]}` без cursor; `SessionsPayload` имеет необязательный cursor.

Все элементы — `SessionPayload` из §5.1. `GET /api/session/{id}` возвращает `{ "data": SessionPayload }`; обязательны те же поля. `404` в поиске родителей активных означает «сессии нет» и не валит Home (`LiveFamily.kt:95-127`).

### 5.3. Создание сессии

`live/LiveSessions.kt:244-254`:

```http
POST /api/session
Content-Type: application/json

{
  "id": "ses_client_generated_optional",
  "location": { "directory": "C:\\work\\repo" }
}
```

- Body: `id` необязателен (клиент может генерировать собственный id; тогда повтор idempotent), `location.directory` обязателен. `Location` — вложенный объект, не query.
- Ожидается `2xx` и `{ "data": SessionPayload }`. Если `id` передан, повтор с тем же id должен вернуть ту же сессию (клиент на это рассчитывает). Без `id` POST не повторяется после неопределённой доставки.
- В query `location[directory]` здесь **не** используется: директория передаётся в body.

### 5.4. Прочие операции с сессиями (не минимальный маршрут, но клиент их вызывает)

`LiveSessions.kt`:
- `DELETE /api/session/{id}` — удалить (тело ответа не важно).
- `PATCH /api/session/{id}` с `{"title":"..."}` (или пустой строкой — тогда сервер генерирует название); 10 с, для пустого title 60 с.
- `PATCH /api/session/{id}` с `{"archived":true|false}`; клиент после архивации перечитывает сессию и проверяет `time.archived != null`, иначе считает сервер старым.
- `POST /api/session/{id}/move` с `{"directory":"..."}` — перенос.
- `POST /api/session/{id}/compact` с `{}`.
- `POST /api/session/{id}/revert/stage` с `{"messageID":"..."}`; `DELETE /api/session/{id}/revert` — отмена revert.
- `POST /api/session/{id}/fork` с `{}` → `{data: SessionPayload}`.
- `GET /api/experimental/session/{id}/export` — байты экспорта (60 с).
- `POST /api/session/{id}/view` с `{"idle":<epoch-ms>}` — отметка прочтения; клиент ждёт SSE-эхо `session.viewed` и сам его подавляет.
- `POST /api/session/{id}/background` — перевести блокирующие shell в фон.

### 5.5. Отправка prompt, выбор агента/модели, команды

#### `POST /api/session/{id}/prompt`

Таймаут 30 с; JSON. Тело — `PromptBody` (`live/LivePrompts.kt:123-177`), запрос отправляется через `perform` и тело ответа не разбирает (`67-93`). Минимальная форма, которую реально шлёт Android:

```http
POST /api/session/ses_abc/prompt
Content-Type: application/json

{"id":"msg_01ABC","text":"hello","delivery":"steer"}
```

Поля тела:

| Поле | Обязательность и формат |
| --- | --- |
| `id` | В DTO nullable, но оба штатных пути отправки всегда передают его: это id сообщения пользователя, сгенерированный клиентом (`msg_…`). Сервер должен принять этот id и вернуть сообщение с ним в истории. |
| `text` | Обязательная строка. Может быть пустой, если содержимое несут вложения. |
| `files` | Необязательный массив `{"uri":"data:image/png;base64,AQ==","name":"shot.png"}`. `uri` обязателен; `name`, `description`, `mention` необязательны. `uri` — `data:`-URL или ссылка `media:<64hex>` (последняя рекламируется capability; для минимального сервера достаточно inline). |
| `agents` | Необязательный массив `{"name":"build","mention":{"text":"@build","start":0,"end":6}}`; `name` обязателен, `mention` необязателен. |
| `skills` | Необязательный массив `{"id":"review","mention":{…}}`. |
| `delivery` | Android передаёт `"steer"` или `"queue"` (enum `OpenCodeDelivery`, `model/Models.kt:460-468`). Поле необязательно в DTO, но композер передаёт его явно. |
| `metadata` | Необязательный объект для отображения цитат/страницы/голоса и вложений: `displayText`, `comments`, `attachments`, `page`, `voice`. Минимальный сервер может сохранить его как есть и вернуть в `user.metadata`; без него текст и вложения всё равно отображаются. |

Пример с вложением и явными полями — из `WireRequestTests.kt:194-215`:

```json
{
  "id": "msg_1",
  "text": "hello",
  "files": [{"uri": "data:image/png;base64,AQ=="}],
  "delivery": "steer"
}
```

Ответ клиентом не читается: подходит любой 2xx, в том числе `{}` или `{"data":{"id":"msg_1"}}`. **Допуск по id одноразовый** (первый допуск побеждает): повтор с тем же `id` должен вернуть 2xx, не создавая второго сообщения и не запуская второй ход. Android опирается на это после потерянного ответа: если POST оборвался после отправки, он ищет сообщение через `GET /api/session/{id}/message/{messageID}`, а при отсутствии — в `GET /api/session/{id}/inbox` (`SessionFeatureDelivery.kt:364-408`). Поэтому принятое сообщение должно быть сразу доступно по `message/{id}`; поставленное в очередь — по `/inbox`. Для минимального сервера без очереди достаточно сразу сохранить `user`-сообщение и начать ход. iOS-фикстура независимо моделирует то же правило: повтор id возвращает 200 и не исполняется заново (`ios/scripts/session-lab.py:4003-4017`).

При отправке в новый черновик клиент сначала создаёт сессию (§5.3), затем может переключить агента/модель и только потом отправляет prompt. **Полей `agent` и `model` в теле prompt нет.**

#### Переключение агента и модели

Оба запроса идут с JSON и не требуют разбирать ответ (достаточно 2xx); оба идемпотентны (`live/LiveCatalog.kt:58-66, 167-171`):

```http
POST /api/session/ses_abc/agent
{"agent":"build"}
```

```http
POST /api/session/ses_abc/model
{"model":{"id":"model-id","providerID":"provider-id","variant":"high"}}
```

`variant` необязателен; `id` и `providerID` обязательны. Клиент вызывает эти методы перед prompt только для выбранного/изменившегося агента или модели; при повторной попытке отправки — идемпотентно (`SessionFeatureDelivery.kt:306-363`). Если сервер хранит выбранную модель в сессии, он должен принимать её здесь, а в `SessionPayload.model` возвращать последнюю выбранную. При отсутствии выбора можно не присылать ни одного из этих запросов.

#### `POST /api/session/{id}/command`

Тело `CommandBody` (`LiveCatalog.kt:95-128`), 30 с. Поле аргументов называется **`text`**, а не `arguments`:

```json
{
  "name": "goal",
  "text": "ship it",
  "files": [{"uri":"data:text/plain;base64,SGVsbG8=","name":"notes.txt"}],
  "agents": [{"name":"build"}],
  "skills": [{"id":"review"}],
  "delivery": "steer"
}
```

Обязательны `name` и `text`; остальные поля необязательны и имеют ту же форму, что в prompt. Android передаёт аргументы команды строкой в `text` (`SessionFeatureSend.kt:418-455`); `files` здесь — только файлы из автодополнения. Ответ не читается, подходит любой 2xx. Сервер исполняет команду сам; текст ответа может прийти как обычный assistant-контент по SSE. В отличие от prompt, после `/command` клиент не вызывает `/wait`: завершение приходит по SSE и обновлению истории. При отказе команды `500` с `_tag: "CommandExecutionError"` и `message` даёт пользователю причину (`WireRequestTests.kt:83-98`). Список доступных команд даёт `GET /api/command` (§7).

Встроенная команда `/compact` особенная: при её отправке клиент не вызывает `/command`, а вызывает `POST /api/session/{id}/compact` с телом `{}` (`SessionFeatureSend.kt:414-417`, `LiveSessions.kt:202-204`). Для минимального сервера можно не объявлять `compact` в `/api/command`; если объявить, действие всё равно пойдёт в `/compact`.

### 5.6. История сообщений

#### Запросы

- При открытии сессии: `GET /api/session/{id}/message?order=desc&limit=12` (`LiveTranscript.kt:69-76`, лимит `SessionFeature.firstFrameFetchLimit = 12`). Ответ — `{"data":[MessagePayload], "cursor":{"next":"<opaque>"}?}`. `order=desc` — **сначала новые**; клиент разворачивает массив для отображения (`LiveTranscript.kt:110-114`). Меньшее число сообщений допустимо.
- Для подгрузки старых сообщений: `GET /api/session/{id}/message?limit=80&cursor=<next>` (`LiveTranscript.kt:86-103`). При наличии `cursor` параметр `order` не передаётся; фильтры и позицию должен помнить сервер. Курсор — непрозрачная строка. Если старых сообщений больше нет, не присылайте `cursor.next`; пустой/отсутствующий курсор означает конец истории.
- Точечное перечитывание после SSE-границы или при сверке приёма: `GET /api/session/{id}/message/{messageID}` → `{"data": MessagePayload}` — именно объект, не массив (`LiveTranscript.kt:78-84`, `Payloads.kt:309-319`). Если сообщения ещё нет, 404; при неудачной отправке это ожидаемо.
- Для голосовых сценариев клиент иногда читает последние 40 сообщений (`order=desc&limit=40`); это вне минимального чата.

`MessagesPayload` требует только `data` (массив). `cursor.next` необязателен. `MessagePayload` в любом типе требует `id` (string) и `type` (string). Неизвестные `type` и неизвестные поля игнорируются; несовпадение типа необязательного поля обычно отбрасывает только это значение, но обязательные `id`/`type` ломают сообщение.

#### Типы сообщений

| `type` | Что клиент показывает / какие поля читает |
| --- | --- |
| `user` | Текст, цитаты, файлы и изображения. `id`, `type`; необязательны `text`, `metadata`, `files`. Простейшее сообщение: `{"id":"msg_01ABC","type":"user","text":"hello"}`. `files[]` — массив `FilePayload` (не `type:"file"`, см. ниже). |
| `assistant` | Части ответа: `content[]`, ошибка `error`, повтор `retry`, `tokens`, `model`, `time`. Для обычного ответа достаточно `{"id":"msg_a1","type":"assistant","content":[{"type":"text","text":"Hello"}]}`. |
| `idle` | Конец хода. Показывает ошибку только при `outcome:"failed"` и наличии `error`; для успешного ответа не нужен. `outcome` и `error` необязательны, но `error` читается только у `failed`. |
| `shell`, `skill`, `compaction`, `model-switched`, `synthetic` | Дополнительные типы UI (shell-команда, skill, компактация, смена модели, служебное уведомление). Минимальный сервер может их не присылать. Поля: `shell` — `shellID,status,exit,command,output.output`; `skill` — `name`; `compaction` — `status,error,tokens,summary,providerContext`; `model-switched` — `model,previous`; `synthetic` — `description,metadata`. |

`assistant.content[]` — только части с обязательным строковым `type` (`Payloads.kt:581-613`):

- `{"type":"text","text":"…"}` — Markdown-текст. Пустой/пробельный текст не создаёт строку.
- `{"type":"reasoning","text":"…"}` — reasoning; на Android отображается только при включённом Show Thinking.
- `{"type":"tool","id":"call_1","name":"shell","state":{…}}` — вызов инструмента. Если `state` нет, показывается завершённый инструмент с именем по умолчанию; для реального отображения передавайте `id`, `name`, `state`.
- Части с иным `type` игнорируются. **Файлы ответа ассистента не оформляются отдельной `file`-частью в `assistant.content`: изображения/видео приходят внутри `tool.state.content`.**

`tool.state` (`Payloads.kt:615-672`):

```json
{
  "status": "completed",
  "input": {"command": "ls"},
  "content": [
    {"type": "text", "text": "README.md"},
    {"type": "file", "mime": "image/png", "name": "shot.png", "uri": "data:image/png;base64,AQ=="}
  ],
  "error": {"type": "permission.rejected", "message": "Denied"},
  "metadata": {"path": "."}
}
```

Все поля `state` необязательны, но `status` определяет отображение: `streaming`, `running`, `completed`, `error`; неизвестное значение трактуется как `completed`. `input` — произвольный JSON. Текстовые элементы `content[].type=="text"` складываются в вывод инструмента. Файловые элементы `{"type":"file",...}` дают изображения/видео только при MIME `image/*` или `video/*`; картинка должна иметь `uri` с data-URL того же MIME (`data:<mime>;base64,...`) либо `media:<64hex>`; для обычного текстового файла достаточно `mime` (остальное не отображается). Ошибка инструмента — объект `{type?,message?,status?,retryAfterMs?,response?}`; `error.message` показывается пользователю. `session.tool.*` события используют те же `id`/`name`/`content`/`error`, чтобы live-строка совпала с итоговой строкой истории.

`FilePayload` для `user.files` (`Payloads.kt:427-548`) — это **не** объект с `type:"file"`. Для картинки минимально нужны `mime` и base64 в `data`:

```json
{
  "files": [
    {
      "mime": "image/png",
      "data": "AQ==",
      "name": "shot.png",
      "source": {"type": "inline"}
    }
  ]
}
```

`source.type:"inline"` и `bytes` необязательны; `source` помогает отличить вложение от упоминания. `data` — чистый base64, не data-URL; `uri` может содержать `media:<hash>` или data-URL, но для user-изображений Android берёт `data` (или media-hash), а не `uri`-data-URL. Для файла-вложения (например, PDF) нужны `mime` и `data`; текстовые файлы дополнительно показываются карточкой. `metadata.attachments` может добавлять ссылки на файлы в тексте сообщения, но для минимального сервера достаточно `files`.

Итоговая строка ответа должна иметь тот же `id`, что и `assistantMessageID` в SSE. После `session.text.ended`/`session.step.ended` клиент делает точечный `GET /message/{id}` и затем обновляет окно истории; после `server.connected` — перечитывает снимок. Если финальное сообщение ещё не сохранено в этот момент, клиент может увидеть временную пустоту до следующего чтения, поэтому сохраняйте его до отправки завершающего SSE-события.

### 5.7. Завершение хода и interrupt

После успешного принятия prompt (2xx) клиент автоматически вызывает `POST /api/experimental/session/{id}/wait` (`SessionFeatureSend.kt:799-812`):

- таймаут 25 с; тело ответа не читается; 2xx означает, что ход завершён. Обычно это `204`, но подходит любой 2xx;
- `408` при ещё активной сессии — нормальный ответ, после которого Android проверяет `GET /api/session/active` и переармирует ожидание; быстрые ошибки повторяются с backoff до 12 раз (`LiveSessions.kt:25-65`);
- этот вызов не является каналом текста: токены идут по SSE. Он нужен для автоматического обновления истории после завершения хода; если маршрута нет, ошибка проглатывается и UI может продолжать работать по SSE, но для совместимого сервера его стоит реализовать;
- `POST /api/experimental/session/{id}/wait` без тела и без query.

Остановка хода:

```http
POST /api/session/ses_abc/interrupt?resume=true

```

Тело пустое, query `resume=true`, ожидается 200 и **top-level** `{"interrupted": true}` (или `false`, если ход уже неактивен). Это не `{data: ...}`. Ответ разбирается в `InterruptPayload` (`Payloads.kt:749-750`, `LiveSessions.kt:73-79`), отсутствие поля — ошибка. Сервер должен остановить активный ход и послать в SSE `session.execution.interrupted` с `data.sessionID`; без `reason:"superseded"` клиент считает этот ход завершённым. После ошибки interrupt клиент перечитывает сессию и не повторяет его вслепую (`SessionFeatureRun.kt:265-275`), поэтому важна согласованность `/wait`, `/api/session/active` и SSE после остановки.

## 6. SSE `/api/event`

### 6.1. Подключение и framing

`live/LiveEvents.kt:81-217`:
- `GET /api/event`; `Accept: text/event-stream`; Basic; capability; `X-OpenCode-Op`, `X-OpenCode-Req`; без `Last-Event-ID`/`If-None-Match`.
- Для `/api/event` используется **не WebSocket**, а обычный HTTP-поток; OkHttp читает тело построчно (`readUtf8Line`).
- Обрабатываются только строки, начинающиеся с `data:`. Остальные строки (`event:`, `id:`, `retry:`, пустые) не порождают событий, но любая прочитанная строка обновляет watchdog. Многострочные `data:` не склеиваются: каждая `data:`-строка должна быть самостоятельным JSON-объектом. Комментарии `: heartbeat` допустимы.
- После `data:` JSON парсится как объект конверта. Обязателен строковый `type`; строковый `_tag` означает серверную ошибку и завершает поток с ошибкой. Если `type` не входит в обрабатываемый набор, `data` не разбирается и кадр игнорируется.
- Полезная нагрузка события — в поле `data` (объект; для `server.connected` может отсутствовать/быть `null`). Для `experimental.job.updated` это `{"info": {…}}`, для `rpc.opencode.goal.changed` — `{"sessionID":"…","goal":{…}|null}`. В общем случае `data` декодируется терпимо: несовпадение типа любого поля обнуляет весь `data`, но не рвёт поток (событие может стать пустым/неприменимым).
- Envelope-поля вне `data` (`sessionID`, `id` и т.п.) не читаются.
- Лимит одного `data:`-кадра — 16 MiB UTF-8; превышение — ошибка потока.
- `server.connected` нужно прислать сразу после открытия потока: только это событие переводит Home в состояние «подключено» (`HomeConnectionFeature.kt:443-452`). Watchdog ждёт первую строку 4.5 с, затем допускает не более 45 с тишины; стандартный интервал heartbeat — 15 с. Любая строка (включая комментарий и пустую) сбрасывает таймер, но комментарий `: heartbeat` — документированный способ.
- `401` на SSE → ошибка авторизации; любой не-2xx → ошибка потока. После EOF/ошибки поток закрывается. **Автоматического reconnect/resume внутри SSE-клиента нет**: внешний цикл Home заново открывает `/api/event` с backoff, а после нового `server.connected` перечитывает REST-снимки. При `401` этот цикл прекращается насовсем; прочие ошибки ретраятся (`HomeConnectionFeature.kt:400-509`). `Last-Event-ID`, номера событий, replay и ack-протокола нет.

### 6.2. Порядок и батчинг

`EventBatcher` держит до 128 событий, отправляет соседние дельты одного текста/reasoning/tool-input одной пачкой примерно через 75 мс либо сразу при достижении 256 событий (`EventBatcher.kt:46-60, 177-203, 272-275`). В потоке нет номеров/последовательностей, поэтому **порядок отправки сервером должен сохраняться**: клиент применяет кадры в полученном порядке. При нехватке места дельты фоновых сессий могут отбрасываться; при переполнении 128-слотового буфера поток завершается ошибкой, и Home переподключается/перечитывает историю. Ack, replay, `Last-Event-ID` и подтверждений нет. Для минимального сервера безопасно слать события по одному и держать поток открытым с heartbeat.

### 6.3. Обрабатываемые типы и payload

`HANDLED_TYPES` — `LiveEvents.kt:440-462`. Ниже — как клиент их применяет.

- `server.connected` — без data; сигнал живости/начала потока.
- `session.execution.started` → `ExecutionStarted(sessionID)`.
- `session.execution.succeeded` / `.failed` → `ExecutionEnded(sessionID)`; `.interrupted` с `data.reason == "superseded"` игнорируется, иначе `ExecutionEnded(sessionID)`.
- `session.created` → `SessionCreated(sessionID, parentID)`; `session.forked` → `SessionCreated(sessionID, null)`. Для UI важно: новая сессия в списке.
- `session.renamed` (`sessionID`, `title`) → переименование.
- `session.deleted` (`sessionID`) → удаление из списка/семейства.
- `session.archived` / `session.unarchived` (`sessionID`) → архив.
- `session.moved` (`sessionID`, `location.directory`) → перенос; при отсутствии/невалидной location приходит `MessageInvalidated`.
- `session.viewed` (`sessionID`, `idle`) → водяной знак прочтения; собственное эхо подавляется по receipt.
- `session.revert.staged` (`sessionID`, `revert.messageID`), `.cleared`/`.committed` (`sessionID`) → изменить отображаемую границу.
- `session.inbox.enqueued` (`sessionID`, `inboxID`, `item`), `.delivery.changed` (`sessionID`), `.delivered` (`sessionID`, `inboxID`), `.cancelled` (`sessionID`, `inboxID`) → очередь steering/queued сообщений.
- `session.text.started` (`sessionID`, `assistantMessageID`, `ordinal`), `.delta` (плюс `delta`), `.ended` (плюс `text`) → текстовые части ответа. В `text.ended` обязательны `sessionID`, `assistantMessageID`, `ordinal`, `text`.
- `session.reasoning.started/delta/ended` — аналогично; текст обрабатывается только при включённой настройке Show Thinking.
- `session.step.started/streamed/ended/failed` (`sessionID`, `assistantMessageID`) → шаги ответа; `failed` семантически закрывает шаг.
- `session.tool.input.started` (`sessionID`, `assistantMessageID`, `id`, `name`), `.input.delta` (плюс `delta`), `.input.ended` (плюс `text`); `session.tool.called` (плюс `input`), `.progress` (плюс `metadata`), `.success` (плюс `content`/`metadata`), `.failed` (плюс `error`, `content`/`metadata`). `id` — идентификатор tool call; `content` — массив `{type:"text", text}` (для файловых блоков см. DTO частей).
- `session.message.content.updated`, `session.synthetic`, `session.instructions.updated`, `session.agent.selected`, `session.model.selected`, `session.permissions`, `session.retry.scheduled`, `session.compaction.started/ended/failed`, `session.shell.started/ended` → `MessageInvalidated(sessionID)`: клиент не патчит детали, а перечитывает сообщение/историю через REST. Для этих типов достаточно `sessionID`.
- `permission.asked`, `form.created` → `AttentionChanged(sessionID)` (или `id` из `form.sessionID`); `permission.replied`, `form.replied`, `form.cancelled` → перечитать attention/запросы. `permission.asked` с `sessionID=="global"` игнорируется.
- `shell.created` (`info: ShellInfo` со статусом `running`), `shell.exited`/`shell.deleted` (`id`) → локальный список running shell; после реконнекта перечитывается `GET /api/shell`.
- `experimental.job.updated`: `{"info": {"id","kind","sessionID","status","childSessionID"?,"time":{"started"?}}}` → job pill.
- `rpc.opencode.goal.changed`: `{"sessionID","goal": {"objective","status","reason"?}|null}` → goal pill.
- `project.updated` (`id`, `canonical`, `name?`, `repository?`, `icon?`) → обновить проект.
- `model.updated`, `provider.updated`, `agent.updated`, `command.updated`, `skill.updated`, `mcp.status.changed`, `integration.updated` → только инвалидация кэшей каталогов; data можно не присылать.

### 6.4. Минимальная последовательность для ответа

`server.connected` отправляется один раз при открытии. На один prompt достаточно такой последовательности (между кадрами — пустая строка; `session.step.*` для простого текста необязательны, но помогают статусу шага):

```text
data: {"type":"server.connected"}

data: {"type":"session.execution.started","data":{"sessionID":"ses_abc"}}

data: {"type":"session.step.started","data":{"sessionID":"ses_abc","assistantMessageID":"msg_a1"}}

data: {"type":"session.text.started","data":{"sessionID":"ses_abc","assistantMessageID":"msg_a1","ordinal":0}}

data: {"type":"session.text.delta","data":{"sessionID":"ses_abc","assistantMessageID":"msg_a1","ordinal":0,"delta":"Hel"}}

data: {"type":"session.text.delta","data":{"sessionID":"ses_abc","assistantMessageID":"msg_a1","ordinal":0,"delta":"lo"}}

data: {"type":"session.text.ended","data":{"sessionID":"ses_abc","assistantMessageID":"msg_a1","ordinal":0,"text":"Hello"}}

data: {"type":"session.step.ended","data":{"sessionID":"ses_abc","assistantMessageID":"msg_a1"}}

data: {"type":"session.execution.succeeded","data":{"sessionID":"ses_abc"}}
```

Поля обязательны именно в таком объёме: `sessionID` для execution-событий; `sessionID`, `assistantMessageID`, `ordinal` для text-событий; `delta` у дельты и `text` у завершения. Нумерация `ordinal` начинается с 0 и уникальна для части в сообщении. `assistantMessageID` должен совпасть с `id` сохранённого `assistant`-сообщения. `text.ended` содержит полный текст части, а не только последний кусок. Поля `accumulatedText` в wire-схеме нет: это внутреннее состояние клиента, которое он вычисляет сам.

По `text.ended` и `step.ended` клиент считает часть устойчивой и запрашивает `GET /api/session/{id}/message/{assistantMessageID}`, поэтому итоговый assistant уже должен быть доступен. `execution.succeeded` завершает ход; при ошибке пришлите `session.execution.failed` с тем же `{"sessionID":...}` и сохраните ошибку в `assistant.error` или `idle.error`. При отмене — `session.execution.interrupted` без `reason:"superseded"`. Пустой поток без `data`-событий допустим и поддерживается одними heartbeat-комментариями:

```text
: heartbeat

```

## 7. Каталоги и дополнительные endpoint'ы

### 7.1. Каталоги для выбора модели, агента, команды

Все три запроса — `GET` с Basic и `location[directory]=<url-encoded absolute path>` в query; при наличии директории она обязательна по смыслу: каталоги зависят от папки. Ответ — объект `{data:[...]}` (в отличие от `/api/project`, здесь обёртка нужна). Клиент кэширует каталоги и перечитывает их после соответствующих SSE-инвалидаций.

**Модели — `GET /api/model`** (таймаут 60 с; `live/LiveCatalog.kt:131-165`). Элемент должен содержать `modelID`, `providerID`, `name`, `enabled` (bool) и `status` (string). Android показывает только элементы с `enabled == true && status == "active"`. Минимальный ответ:

```json
{
  "data": [
    {
      "modelID": "echo-1",
      "providerID": "local",
      "name": "Echo 1",
      "enabled": true,
      "status": "active",
      "capabilities": { "input": ["text"] },
      "limit": { "context": 128000 },
      "variants": [{"id": "high"}]
    }
  ]
}
```

Необязательные поля: `id` (ключ каталога, если отличается от `modelID`), `canonical`, `package`, `capabilities.input`, `limit.context`, `variants[].id`. Для выбора в UI нужна хотя бы одна активная модель. Если `id` указан, именно он уходит обратно в `POST /api/session/{id}/model` как `model.id`; если `id` отсутствует, этим ключом становится `modelID`. `variants` задают варианты reasoning, `capabilities.input` — поддерживаемые типы входа. Неизвестные модели/провайдеры не нужны.

`GET /api/model/default` → `{"data": ModelInfoPayload|null}` и `GET /api/provider` → `{"data":[{"id":"local","name":"Local"}]}` необязательны; ошибки обоих маршрутов проглатываются. `/api/provider` нужен только для человекочитаемого имени провайдера, а не для выбора. Если `/api/model/default` отсутствует, каталог всё равно используется.

**Агенты — `GET /api/agent`** (20 с; `LiveCatalog.kt:49-56`, `model/Composer.kt:368-390`). Минимальный элемент:

```json
{
  "data": [
    {
      "id": "build",
      "name": "Build",
      "description": "Primary build agent",
      "mode": "primary",
      "hidden": false
    }
  ]
}
```

Нужен хотя бы один из `id`/`name`: отсутствующее поле подставляется из другого. `mode` по умолчанию `"subagent"`, `hidden` по умолчанию `false`. В меню основного агента попадают только `hidden=false` и `mode` `"primary"` или `"all"`; для автодополнения субагентов — не-hidden и `mode != "primary"`. Поэтому для минимального чата верните хотя бы одного primary-агента; если выбранный агент уже сохранён в сессии, переключать его необязательно. Поле `model` — необязательный `{id,providerID,variant?}`, предлагаемый агентом по умолчанию.

**Команды — `GET /api/command`** (20 с; `LiveCatalog.kt:68-69`). Обязательное поле элемента — `name`:

```json
{"data":[{"name":"goal","description":"Set or inspect the session goal"}]}
```

`description` необязателен. `/compact` клиент добавляет сам и, как сказано в §5.5, вызывает `/compact`, а не `/command`; перечислять его не нужно. Если `/api/command` вернёт пустой список, слэш-команды будут недоступны, но prompt продолжит работать.

**Навыки — `GET /api/skill`** (20 с). Ответ `{data:[{"id":"review","name":"Review","description":"…"}]}`; `id` и `name` обязательны, `description` необязателен. Используется только для `@skill`-автодополнения и не требуется для минимального чата.

### 7.2. Второстепенные endpoint'ы

Эти маршруты не нужны для подключения, Home, истории и простого текстового prompt. Они перечислены, чтобы сервер можно было расширить без догадок; для большинства достаточно пустого `data`.

| Маршрут | Когда вызывается | Минимальный полезный ответ |
| --- | --- | --- |
| `GET /api/location` | после подключения, чтобы выбрать папку нового черновика; ошибка проглатывается | `{"directory":"C:\\work\\repo"}` без обёртки `data` |
| `GET /api/permission/request?location[directory]=…`, `GET /api/form?location[directory]=…` | только для «горячих» папок: активные сессии, сессии с attention или открытая сессия; Home при пустом списке их не вызывает (`HomeFeatureConnection.kt:470-506`, `LiveRequests.kt:35-57`) | `{"data":[]}` для каждого |
| `GET /api/session/{id}/inbox` | для очереди `delivery:"queue"` и ожидающих steer-сообщений; ошибка не блокирует сессию | `{"data":[]}` |
| `PATCH /api/session/{id}/inbox/{inboxID}` с `{"delivery":"steer"}`; `DELETE /api/session/{id}/inbox/{inboxID}` | сменить способ доставки или отменить ожидающее сообщение | 2xx |
| `GET /api/shell?location[directory]=…` | открытая сессия/фоновая работа; ошибка не блокирует чат | `{"data":[]}` |
| `GET /api/shell/{shellID}`, `GET /api/shell/{shellID}/output?cursor=0&limit=65536`, `DELETE /api/shell/{shellID}` | экран shell | данные оболочки либо 2xx/404 |
| `GET /api/experimental/job?sessionID=…&descendants=true&status=running` | индикатор фоновых задач | `{"data":[]}` |
| `POST /api/experimental/job/{jobID}/cancel` | отмена фоновой задачи | 2xx |
| `POST /api/rpc/opencode.goal/get` с `{"input":{"sessionID":"…"}}` | плагин `/goal`, если включён | `{"output":null}` |
| `GET /api/fs/find?location[directory]=…&query=…&limit=…[&type=file]` | автодополнение `@file` | `{"data":[]}` |
| `GET /api/fs/list`, `GET /api/fs/read/...` | выбор папки/предпросмотр файлов | по DTO из `live/Payloads.kt`/`LiveFiles.kt` |
| `GET /api/integration`, `GET /api/mcp` | экран подключений и статус MCP | пустые списки |
| `POST /api/session/{id}/generate` | одноразовый побочный вопрос/голосовая сводка | `{"data":{"text":"…"}}` |
| `/api/experimental/push…` | push-уведомления; отсутствие маршрута допустимо | 404/пустой результат |

`/api/config` Android-клиент **не вызывает вообще** (в `android/` нет такого маршрута); конфигурация считается полностью серверной. Нет также обращения к `/api/health`: для проверки используется `/api/info`. Это относится к основному потоку; WebSocket-транспорт встречается только в экспериментальных голосовых сценариях, а не в `/api/event`.

## 8. Ограничения, из-за которых сервер может быть отвергнут

- `/api/info`: отсутствие `version`/`pid`, нечисловой `pid`, HTML/редирект/401.
- Home: любой из трёх запросов не 2xx или DTO не той формы; `location` у сессии обязателен; `time.updated` обязателен; `projectID` сессии обязателен.
- SSE: отсутствие `server.connected`/тишина >45 с; не-`data:` формат; `_tag`; кадры >16 MiB; неверная авторизация. `401` прекращает переподключения.
- HTTP: Basic-схема, корректный JSON при ожидаемом DTO, 2xx. Заголовок `Content-Type` клиент отправляет на JSON-запросах, но сам ответ по нему не валидирует; для SSE стандартно отдавать `text/event-stream`, хотя проверка в коде идёт по статусу и телу.
- Pairing: одноразовость GET; 401 для истёкшего; 404 для неподдерживаемого; редиректы не принимаются.
- Каталог моделей нужен для меню моделей, `/api/agent` — для меню агентов, `/api/command` — для слэш-команд; без них Home и простой prompt могут работать, но выбор в UI будет недоступен. Если сервер полагается на модель по умолчанию, он должен сам подставлять её при отсутствии `POST /model`. См. §7.1.
- История: `assistant.content` без нужных типов/полей покажет неполный ответ; `text.ended`/`step.ended` посылают клиента за `GET /message/{id}`, поэтому сообщение должно быть уже сохранено.
- `directory`/`location[directory]`: список сессий Home не location-scoped, но создание сессии и agent/model/command/fs используют директорию. Сессия сама содержит `location.directory`, который клиент передаёт дальше.

## 9. Минимальный маршрут «подключиться → открыть сессию → получить ответ»

1. **Pairing или ручной сервер.** Для pairing сервер отдаёт `GET /auth/connect/{code}` без Authorization → `{"token":"…"}`; это одноразовый вызов. QR/вставка сразу выполнят его, внешняя ссылка — после подтверждения. Альтернатива для локальной отладки — ручной ввод URL/токена; loopback-адрес нельзя передать через pairing, но можно ввести вручную. После получения токена сохраняются только `url`, `username="opencode"`, `password=token` и необязательные alternate-адреса.
2. **Health.** `GET /api/info` с Basic → `{"version":"2.1.0","pid":123,"urls":["http://192.168.1.10:4096"]}`. Ответ без `version`/`pid`, нечисловой `pid`, HTML, редирект или 401 не принимаются. Проверка `identifies` из §3.1 нужна только для сервера без пароля с несколькими адресами; после pairing есть пароль, поэтому достаточно обязательных полей.
3. **Home.** Параллельно: `GET /api/project` (голый массив проектов с `id`,`canonical`), `GET /api/session?parentID=null&archived=false&order=desc&limit=50` (`{data:[SessionPayload]}`), `GET /api/session/active` (`{data:{}}`). Любая из трёх ошибок или неверный обязательный тип ломает Home. `GET /api/location` можно вызвать следом для директории черновика, но это необязательно, если брать `canonical` проекта.
4. **SSE.** `GET /api/event` с `Accept: text/event-stream`, Basic и теми же correlation/capability-заголовками. Немедленно `data: {"type":"server.connected"}`; далее heartbeat `: heartbeat` примерно раз в 15 с. На это соединение сервер шлёт все последующие события. При 401 клиент больше не переподключается.
5. **Каталоги (лениво, при открытии композера/меню).** `GET /api/model?location[directory]=…`, `GET /api/agent?location[directory]=…`, `GET /api/command?location[directory]=…` с `{data:[…]}`. Для минимального работающего меню достаточно одной активной модели, одного primary-агента и пустого списка команд (или одной команды). `/api/model/default`, `/api/provider` и `/api/skill` не обязательны.
6. **Открыть существующую сессию.** `GET /api/session/{id}/message?order=desc&limit=12` → `{"data":[user, assistant, …]}` в порядке от новых к старым; верхний уровень — массив сообщений. Для выбранной сессии клиент может также прочитать `GET /api/session/{id}` (например, для активных родителей/семейства); 404 допустим. Дополнительные `/shell`, `/inbox`, `/job` могут вернуть пустые `{"data":[]}`.
7. **Отправить prompt.** Для черновика сначала `POST /api/session` с `{"id":"ses_…","location":{"directory":"C:\\work\\repo"}}` → `{"data":SessionPayload}`. Затем, если выбраны/изменены, `POST /api/session/{id}/agent` и `POST /api/session/{id}/model`. Основной вызов: `POST /api/session/{id}/prompt` с `{"id":"msg_…","text":"hello","delivery":"steer"}` (и необязательными `files`, `agents`, `skills`, `metadata`). Верните 2xx; сохраните пользовательское сообщение с этим id; запустите ход. Повтор того же id — идемпотентный 2xx без второго хода.
8. **Ответ в реальном времени.** Сервер сохраняет assistant с id `msg_a1` и отправляет в SSE: `session.execution.started` → `session.step.started` → `session.text.started` → `session.text.delta` → `session.text.ended` → `session.step.ended` → `session.execution.succeeded` (данные — в §6.4). После `text.ended`/`step.ended` клиент делает `GET /api/session/{id}/message/msg_a1`; после `execution.succeeded` ход завершён. Текст в `text.ended` должен совпадать с содержимым сохранённого assistant. При ошибке — `execution.failed` и ошибка в истории; при отмене — `execution.interrupted`.
9. **`/wait`.** Сразу после принятия prompt клиент шлёт `POST /api/experimental/session/{id}/wait`. Пока ход идёт, можно отвечать `408`; после завершения — 204/2xx. Это не канал текста; ошибка 404 здесь не ломает SSE-рендеринг, но штатный сервер должен поддерживать вызов.
10. **Остановка.** `POST /api/session/{id}/interrupt?resume=true` → 200 `{"interrupted":true}` и событие `session.execution.interrupted` (`{"sessionID":"…"}` без `reason:"superseded"`). После этого `/api/session/active` должен перестать содержать сессию.

Короткая проверка готовности ядра: pairing/ручной сервер, `/api/info`, три запроса Home, `/api/event`, открытие одного assistant-сообщения, `/api/model`, `/api/agent`, `/api/command`, создание сессии, prompt, SSE-ответ и interrupt. Если это работает, Android показывает Home и обычный чат.

## 10. Независимая проверка и границы исследования

Полной серверной реализации OpenCode V2 в клоне нет: подтверждение контракта — DTO и запросы Android, его тесты, а также две независимые серверные реализации в iOS-фикстурах.

- `ios/scripts/approval-fixture.py:397-445` отдаёт `/api/event` как `text/event-stream` с `Cache-Control: no-cache`, `Connection: close`, кадрами `data: {"type":…,"data":…}` и heartbeat-комментариями; `:235-273` реализует список сессий, active, сообщения; `:560-575` проверяет SSE-контракт. Это согласуется с Android-декодером: одна JSON-строка на `data:` кадр, `type` в конверте, `data` объектом.
- `ios/scripts/session-lab.py:3989-4017` принимает prompt с обязательными строковыми `id`/`text`, повторяет 200 на уже известный id и возвращает `{"data":{"id":…}}`; `6337-6350` показывает серверное преобразование `files[].uri` (data-URL) в `user.files[].data`; `3237-3256` реализует interrupt/wait (`interrupted` top-level, wait 204/408). Это совпадает с Android-моделью, описанной в §5.5–5.7.
- iOS-фикстуры намеренно слушают loopback и работают без pairing; это ограничение тестового стенда, а не серверного контракта. Android pairing отвергает loopback, ручной ввод — нет.

В просмотренном объёме расхождений между Android DTO/вызовами и этими фикстурами нет. Вне отчёта остались: реальное исполнение модели, выдача и проверка pairing-кодов, OAuth-интеграции, push, голосовые WebSocket/WebRTC-сессии, MCP и загрузка файлов в `/api/fs`. Они не требуются для маршрута из §9.
