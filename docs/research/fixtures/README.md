# Синтетические фикстуры OpenCode Server v2.4.2

Папка относится к отчёту
[`../opencode-server-protocol.md`](../opencode-server-protocol.md). Все
примеры ниже — **синтетические, собранные по схемам OpenAPI и исходникам
v2.4.2**. Они не сняты с живого сервера и не являются дампом пользовательской
сессии.

## Происхождение

| Материал | Происхождение |
| --- | --- |
| `opencode-v2.4.2-openapi.json` | Точная копия `packages/protocol/openapi.json` из тега `v2.4.2` репозитория `anomalyco/opencode`, коммит `fc31a485317970bcf6be7b431a9830aaef875731`. SHA-256 копии: `ad2b140ce534035fb7f36ac516c443b69cc453512d9ab1c4fc388499af5ca376`. |
| Остальные файлы | Синтетические примеры. JSON построены по схемам OpenAPI; порядок событий в `sse-text-stream.txt` и верхнеуровневый `location` в `sse-catalog-events.txt` выведены из исходников v2.4.2. |

`opencode-v2.4.2-openapi.json` распространяется по MIT-лицензии правообладателя opencode; её текст сохранён рядом в [`LICENSE-OPENCODE.txt`](LICENSE-OPENCODE.txt).

Идентификаторы, пути, имена моделей, pairing-код, токен и курсоры
вымышлены. Реальных паролей, pairing-кодов, токенов, пользовательских данных
или содержимого чужих сессий здесь нет.

## Файлы

| Файл | Что демонстрирует |
| --- | --- |
| `opencode-v2.4.2-openapi.json` | Машинный контракт сервера: OpenAPI 3.1.0, 152 пути, 542 схемы. |
| `info.json` | `GET /api/info`: версия, PID, адреса, `paths.tmp`, capabilities. |
| `location.json` | `GET /api/location`: каталог и проект. |
| `project-list.json` | `GET /api/project`: **голый массив** проектов. |
| `session-list.json` | `GET /api/session`: `{data, cursor}`; курсоры — непрозрачные заглушки. |
| `session-create-request.json` | `POST /api/session` с клиентским `id` и `location{ directory }`. |
| `session-create.json` | Ответ создания сессии в конверте `{data}`. |
| `session-active.json` | `GET /api/session/active`: `{data: { <ses_...>: { "type": "running" } }}`. |
| `messages-page.json` | `GET .../message` в порядке `desc`: `idle`, `assistant`, `user` сверху вниз. |
| `prompt-request.json` | `POST .../prompt`: клиентский `id`, текст, `files`, `metadata`, `delivery`. |
| `prompt-response.json` | Ответ prompt — элемент inbox, а не ответ ассистента. |
| `inbox.json` | `GET .../inbox`: очередь с элементом `queue`. |
| `interrupt.json` | `POST .../interrupt`: ответ без обёртки `{data}`. |
| `pair-create.json` | `POST /api/pair`: код и TTL 300 секунд. |
| `pair-session.json` | `GET /auth/connect/{code}`: токен pairing в форме, которую распознаёт мобильный клиент. |
| `pair-error.json` | Ошибка одноразового pairing-кода (`401`). |
| `agent-list.json` | `GET /api/agent`: минимальный агент с корректным `request`. |
| `model-list.json` | `GET /api/model`: минимальная модель; `capabilities.input` и `output` — массивы строк. |
| `skill-list.json` | `GET /api/skill`: каталоговый конверт `{location, data}`. |
| `errors.json` | **Коллекция** примеров тел ошибок по `_tag`, а не один HTTP-ответ. |
| `sse-server-connected.txt` | Отдельный SSE-поток: первый кадр `server.connected` без `created`, затем heartbeat. |
| `sse-text-stream.txt` | SSE-выборка реального порядка v2.4.2: `inbox.enqueued` → `execution.started` → `inbox.delivered` → `step.started` → текст → `step.ended` → `execution.succeeded` → `idle`/`status`. |
| `sse-catalog-events.txt` | Каталоговые события с **верхнеуровневым** `location` для `agent.updated`, `model.updated`, `provider.updated`. |

## Что важно не перепутать

- `pair-session.json` содержит строку вида
  `<10+ цифр>.<base64url>` только ради соответствия регулярному выражению
  мобильного клиента. Это не настоящий подписанный токен сервера. Не
  используйте его для подключения.
- `pair-create.json` содержит фиктивный base64url-код. Реальный
  `POST /api/pair` выдаёт 16 случайных байт в base64url и хранит код только
  5 минут.
- Курсор в JSON-примерах — читаемая заглушка. Настоящий сервер выдаёт
  непрозрачный base64url-токен с фильтрами, и мобильный клиент передаёт его
  обратно без разбора.
- `messages-page.json` запрошен в порядке `desc`, поэтому сообщения идут от
  новых к старым. Мобильный клиент переворачивает страницу для отображения.
- `sse-text-stream.txt` — это выборка событий, а не гарантированный
  минимальный набор от настоящего сервера. Мобильный клиент требует
  немедленный `server.connected`, heartbeat не реже чем раз в 45 секунд и
  отдельно вызывает `POST /api/experimental/session/{sessionID}/wait`.
- В `ios/scripts/test_session_lab.py` самого мобильного репозитория порядок
  событий иной (`inbox.delivered` раньше `execution.started`). Это ожидание
  его синтетического lab, а не поведение сервера v2.4.2; в фикстуре показан
  порядок из исходников сервера.
- `errors.json` — вспомогательная коллекция. Каждое значение в `examples`
  содержит HTTP-статус и отдельное тело ответа.

## Проверка

Все 20 JSON-файлов успешно разбираются парсером JSON. Тела ответов и
отдельные элементы фикстур были проверены по соответствующим схемам
`opencode-v2.4.2-openapi.json` (включая `ServerInfo`, `Project`,
`Session.Info`, `Session.Inbox.User`, `Session.Message.Info`, каталоговые
конверты и все варианты `V2Event`). Все `data:`-строки в трёх SSE-файлах
содержат валидный JSON и события из публичного объединения `V2Event`.

В фикстурах нет живых захватов и секретов: только синтетические данные и
формальный контракт.
