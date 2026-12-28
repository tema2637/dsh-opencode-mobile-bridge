# Официальный OpenCode Mobile против локального mock-сервера: разведка harness

> Дата проверки: 2026-12-29, около 00:30–01:20 MSK.
> Клон: `%TEMP%\opencode-mobile-inspect`, ветка `dev`,
> коммит `62b6841b7fc8c8ef0754608f033b93c845baee7c`.
>
> Это разведка, а не прогон E2E. Я не устанавливал и не запускал APK, не поднимал mock,
> не запускал Gradle, не изменял состояние работающего эмулятора и его приложения. Существующие сервисы
> и профили не изменялись. Все выводы о запуске опираются на чтение исходников, метаданные
> релизов и уже наблюдаемое состояние машины.

## Короткий ответ

- **Android-эмулятор на этой машине уже есть, и он работает.** Android SDK лежит в
  `D:\Android\Sdk`, Android Studio — в `D:\Android\Android Studio`, AVD `oc` — в
  `D:\Android\avd`. Прямо сейчас запущен headless-эмулятор `emulator-5554` (Android 16, API 36,
  x86_64), WHPX доступен и используется. Ставить SDK, system image или эмулятор не нужно.
- **Официальный APK доступен.** Последний стабильный релиз — `android/v0.9.16`, файл
  `opencode-android.apk` размером 73 498 893 байта (70,1 МиБ). Ссылка отвечает HTTP 200.
  Дополнительно есть rolling debug-пререлиз `android/dev-latest`.
- **В эмуляторе уже установлен debug-вариант приложения OpenCode**
  `ai.opencode.mobilecode.debug`, версия `0.1.0-a41d3c4`, и приложение находится на переднем
  плане. Происхождение установленного APK не проверялось. Это более старый коммит, чем
  текущий `dev`; для проверки совместимости протокола он подходит, но выдавать его за
  сборку текущего `dev` нельзя.
- **Самый быстрый реалистичный E2E:** использовать этот Android-эмулятор и официальный APK,
  направив приложение на HTTP mock по адресу `http://10.0.2.2:<порт>`. Устанавливать тяжёлые
  компоненты не требуется. Релизный APK не имеет debug-lab extras, поэтому сервер вводится
  вручную. Debug-сборка умеет получать адрес сервера через intent extras и потому удобнее
  для автоматизации.
- **JVM-тесты — не замена E2E и не работают «без SDK».** Это Android Gradle-модули: даже
  JVM-unit-тестам нужны Android SDK platform 37.1 и build-tools 37.0.0. Локально SDK неполный,
  JDK 17 и Gradle-кеша нет. Первый запуск потребует заметной загрузки и времени. Зато это
  хороший автоматический регресс-тест контракта, когда окружение уже собрано.
- **Готового Android-harness, который поднимает реальный HTTP mock и проходит
  pairing → sessions → chat через UI, в репозитории нет.** Есть JVM-тесты редьюсеров и
  wire-контракта с `WireFixture` (in-process interceptor, не сетевой сервер), а также
  opt-in live-read-тест. Исходный официальный REST/SSE fixture `ios/scripts/session-lab.py`
  документально предназначен и для Android-эмулятора, но мной на Windows не запускался.
- **iOS на Windows практически недоступен:** приложение есть в публичном App Store
  (версия 1.0.3, iOS 26+), но нет симулятора; TestFlight требует приглашения и Apple-устройства.
  Публичной ссылки TestFlight в репозитории и на `opencode.ai/mobile` я не нашёл.

## 1. Что есть на машине

Проверки выполнялись без повышения прав и без установки пакетов.

| Параметр | Наблюдение |
| --- | --- |
| ОС | Windows 11 Pro, сборка 26300, x64 |
| CPU / RAM | Intel Core i7-12700KF, 12 ядер / 20 потоков; 32 ГБ RAM, свободно около 13 ГБ на момент проверки |
| Права | Обычный пользователь Windows с правами администратора (имя пользователя и машины не публикуются) |
| Диски | C: свободно 75,3 ГБ; D: свободно 319,3 ГБ |
| Виртуализация | `emulator-check.exe accel`: `WHPX(10.0.26300) is installed and usable`; `systeminfo` сообщает, что гипервизор обнаружен, VBS работает |
| Android Studio | Установлена: `D:\Android\Android Studio`, версия `AI-262.10968.63.2623.17261753`; встроенный JBR — OpenJDK `25.0.4.1` |
| Android SDK | `D:\Android\Sdk`; есть `cmdline-tools/latest`, `emulator`, `platform-tools`, system image `android-36/default/x86_64`; общий объём около 3,1 ГБ |
| Чего нет в SDK | Каталогов `platforms`, `build-tools` и `licenses` нет; `aapt` отсутствует |
| Java в PATH | Только `C:\Program Files (x86)\Common Files\Oracle\Java\java8path\java.exe` — JRE `1.8.0_511`; `javac` отсутствует |
| Gradle | В PATH отсутствует; `~/.gradle` отсутствует, wrapper-дистрибутив не скачан |
| adb / emulator | В PATH отсутствуют, но бинарники есть в `D:\Android\Sdk` |
| AVD | `D:\Android\avd\oc.avd` + `oc.ini`; `ANDROID_AVD_HOME` в окружении не задан, без него `emulator -list-avds` пуст; с `ANDROID_AVD_HOME=D:\Android\avd` выводится `oc` |
| Node / git / Python | Node `v26.13.0`, npm `11.20.0`, git `2.55.0.windows.5`, Python `3.14.7` (`C:\Python314\python.exe`) |
| WSA | Пакет `WindowsSubsystemForAndroid` не найден |
| Физические устройства | Не найдены; `adb devices` показывает только эмулятор |

WMI-поля `VirtualizationFirmwareEnabled` и `VMMonitorModeExtensions` при этом показывали
`False`. Это противоречие снято более сильными фактами: VBS запущен, `emulator-check` подтверждает
WHPX, а сам эмулятор уже работает. Опираться на эти WMI-поля как на «виртуализация выключена»
нельзя.

### Конфигурация AVD `oc`

`D:\Android\avd\oc.avd\config.ini`:

- устройство `pixel_6`;
- образ `system-images/android-36/default/x86_64/`, Android 16 / API 36;
- RAM 4096 МБ, data partition 6 ГБ;
- `PlayStore.enabled=false` — это не Play-образ, Google Play на нём отсутствует;
- в конфиге указан `hw.gpu.mode=swiftshader_indirect`, но запущенный процесс использует
  `-gpu host`, что и подтверждает командная строка процесса.

## 2. Уже работающий эмулятор и установленное приложение

На момент проверки:

```text
$ adb devices -l
emulator-5554          device product:sdk_phone64_x86_64 model:Android_SDK_built_for_x86_64 device:emu64x transport_id:25

$ adb emu avd name
oc
OK
```

Командные строки процессов запуска:

```text
"D:\Android\Sdk\emulator\emulator.exe" -avd oc -no-window -no-audio -no-boot-anim -no-snapshot -gpu host -no-metrics
```

QEMU запущен как `qemu-system-x86_64-headless.exe` с теми же аргументами. Эмулятор и
приложение не перезапускались и не затрагивались; выполнялись только команды чтения
`adb devices`, `getprop`, `pm list packages`, `dumpsys`.

Свойства устройства и приложения:

```text
ro.build.version.release = 16
ro.build.version.sdk     = 36
ro.product.cpu.abi       = x86_64
sys.boot_completed       = 1
wm size                  = Physical 1080x2400, Override 1600x2560
wm density               = Physical 420, Override 320

package: ai.opencode.mobilecode.debug
versionName = 0.1.0-a41d3c4
versionCode = 32
minSdk = 33, targetSdk = 37
topResumedActivity = ai.opencode.mobilecode.debug/ai.opencode.app.MainActivity
```

Подтверждение запуска:

- `adb devices -l` возвращает `emulator-5554 device`;
- `emulator-check.exe accel` возвращает код 0 и `WHPX ... installed and usable`;
- `dumpsys activity activities` показывает `MainActivity` приложения на переднем плане;
- в `/data` эмулятора свободно около 5,4 ГБ.

### Важная оговорка про этот экземпляр

Запуск **не содержит флага `-read-only`**. Это изменяемое состояние, а не изолированный
read-only AVD, каким пользуется описанный в `android/AGENTS.md` рабочий процесс. В
`D:\Android\dl` видны ранее скачанные APK (`opencode-visual-*.apk`) и логи, а `lastUpdateTime` пакета —
2026-12-29 00:13. Всё это похоже на эмулятор, которым уже пользуется другой агент или
разработчик. Перед реальным E2E его нужно либо согласовать, либо не трогать и поднять
отдельный AVD на другом порту.

Установленная debug-сборка `0.1.0-a41d3c4` старше текущего клона `dev` (`62b6841`).
Официальный `android/dev-latest` тоже указывает на `3f2a56f`, то есть не на текущий `dev`.
Для смоука совместимости mock это не препятствие, но результат нужно подписывать именно
той версией, которая запускалась.

## 3. Официальные релизы и каналы загрузки

### 3.1. Android

Официальные каналы: GitHub Releases с APK, Google Play (internal/open testing) и
`opencode.ai/download` (редирект на страницу продукта). В README Android прямо указаны
GitHub-релизы для sideload и внутренний Play-трек для команды.

| Релиз | Тип | Версия/коммит | APK | Размер | Ссылка |
| --- | --- | --- | --- | --- | --- |
| `android/v0.9.16` | стабильный GitHub Release, 2026-12-28 18:14 UTC | `v0.9.16` | `opencode-android.apk` | 73 498 893 Б (70,1 МиБ) | https://github.com/anomalyco/opencode-mobile/releases/download/android/v0.9.16/opencode-android.apk |
| `android/dev-latest` | rolling pre-release, debug | `0.1.0-3f2a56f`, коммит `3f2a56f` | `opencode-android.apk` | 148 218 603 Б (141,4 МиБ) | https://github.com/anomalyco/opencode-mobile/releases/download/android/dev-latest/opencode-android.apk |

Проверка загрузки стабильного APK: `HEAD` на
`https://github.com/anomalyco/opencode-mobile/releases/latest/download/opencode-android.apk`
вернул HTTP 200 и `Content-Length: 73498893`, после редиректа на
`release-assets.githubusercontent.com`. Сам файл я не скачивал.

Что известно из исходников релизного процесса:

- `.github/workflows/android-release.yml` собирает `:app:bundleRelease` и
  `:app:assembleRelease`, подписывает APK отдельным sideload-ключом и прикладывает его к
  GitHub Release. Это релизная сборка, а не debug.
- Application ID релиза — `ai.opencode.mobilecode`; debug-вариант получает суффикс
  `.debug` (`android/app/build.gradle.kts`). Поэтому релизный APK ставится рядом с уже
  установленным debug-приложением и не требует его удаления. Версии с Google Play и с
  GitHub подписаны разными ключами, их взаимное обновление не поддерживается.
- Debug-сборки, наоборот, подписываются новым debug-ключом; README предупреждает, что перед
  установкой новой debug-сборки предыдущую нужно удалить. Это важно при обновлении
  установленного `0.1.0-a41d3c4` до `dev-latest`.
- `minSdk=33` (Android 13+), `compileSdk/targetSdk=37.1/37`.
- `android/dev-latest` обновляется workflow при пуше в `dev`, но метаданные на момент
  проверки всё ещё указывали на `3f2a56f` (и заголовок, и SHA тега). Ассет при этом был
  перезалит позже. Для воспроизводимого результата лучше фиксировать тег/коммит, а не
  надеяться на актуальность rolling-релиза.

Про Google Play:

- публичная страница `https://play.google.com/store/apps/details?id=ai.opencode.mobilecode`
  открывается (HTTP 200, `og:title` = «OpenCode - Apps on Google Play»);
- `android/README.md` ведёт на внутреннее тестирование
  `https://play.google.com/apps/internaltest/4698009188042349382` и требует аккаунт `@anoma.ly`;
- `android/docs/releasing.md` описывает загрузку в internal testing и опционально в open
  testing; production-трек из документации не следует;
- официальный сайт `https://opencode.ai/mobile` ведёт на публичную страницу Google Play;
- текущий AVD использует образ без Play Store, поэтому Play-канал на нём в принципе
  недоступен. Для этого AVD остаётся только sideload APK.

Вывод: Android-релиз официально скачивается как APK без Play и без аккаунта. Это самый
удобный канал для этой машины.

### 3.2. iOS

- Официальная публичная страница: https://apps.apple.com/us/app/opencode/id6788226734
  (она же указана на `https://opencode.ai/mobile`).
- По данным iTunes Search API (`https://itunes.apple.com/search?term=opencode&entity=software&limit=8&country=us`):
  приложение **OpenCode**, разработчик Anomaly Innovations, Inc., bundle ID
  `ai.opencode.mobilecode`, версия **1.0.3** (обновление 2026-12-15), минимальная ОС
  **iOS 26.0**, размер около 62,8 МБ (62 818 304 байта).
- GitHub-релизы `ios/v*` (например, `ios/v0.579.0`) содержат только release notes, без
  бинарного артефакта. Это не публичная сборка для установки.
- `ios/README.md` и `ios/docs/releasing.md` подтверждают, что Xcode Cloud собирает
  TestFlight-сборки и распространяет их на внешнюю группу TestFlight. Публичной invite-ссылки
  `testflight.apple.com/join/...` ни в репозитории (поиск по docs/workflows/scripts), ни на
  `opencode.ai/mobile` я не нашёл. Наличие внешнего TestFlight не означает, что ссылка
  общедоступна.
- На Windows нет iOS Simulator; для установки нужен iPhone/iPad с iOS 26+, а для TestFlight —
  приглашение/доступ. Это тупик для быстрого E2E на данной машине.

## 4. Могут ли JVM-тесты официального Android-репозитория заменить E2E

### 4.1. Что реально есть в тестах

Подсчёт по `android/**/src/test/**/*.kt` (регулярным выражением, поэтому число приблизительное,
но порядок верный):

| Модуль | Файлов тестов |
| --- | --- |
| `app` | 28 |
| `core` | 20 |
| `devtools` | 4 |
| `feature/*` | 344 |
| `server` | 48 |
| **Итого** | **444 файла, около 3 967 `@Test`** |

Все они лежат в `src/test` и предназначены для JVM. Каталогов `src/androidTest` нет.
`testInstrumentationRunner` в `app/build.gradle.kts` объявлен, но instrumentation-тестов нет.
Зависимости Compose UI Test и `androidx.test` присутствуют в каталоге версий, однако в
build-файлах модулей не подключены (кроме строки runner). Espresso, Paparazzi, Roborazzi и
golden-снимков Android-UI не найдено.

Часть JVM-тестов использует Robolectric 4.18.1 (экраны, ресурсы, строки, drawables). Для
офлайн-режима Robolectric заранее скачиваются `android-all-instrumented` для API 34 и 35
задачей `prepareRobolectricSdks` в корневом `android/build.gradle.kts`. Это ещё две крупные
зависимости к обычному Gradle-кешу.

### 4.2. Сетевой harness: что он проверяет и чего не проверяет

- `WireFixture` в `android/server/src/testFixtures/.../WireFixture.kt` — это **in-process
  OkHttp Interceptor**, а не HTTP-сервер. Он регистрирует хост `wire-<uuid>.invalid` в
  `TestNetworkBlock`, возвращает заранее заданные ответы (JSON, обрыв, «молчание», SSE-поток)
  и записывает запросы. Реальный сетевой сокет не создаётся; запросы к другим хостам
  блокируются, кроме зарегистрированных фикстур и loopback.
- `MockWebServer` объявлен в `android/server/build.gradle.kts` как `testImplementation`, но
  ни одного его инстанцирования в тестах я не нашёл. То есть готового локального HTTP-сервера
  в тестах нет.
- Полные сценарии вида pairing → открытие drawer → список сессий → открытие сессии
  проверяются на уровне TCA-редьюсеров и `TestStore`: например,
  `app/src/test/.../PairingOpensDrawerAppTests.kt`,
  `app/src/test/.../FirstComputerPairingTests.kt`,
  `app/src/test/.../ServerFlowTests.kt`, а также аналогичные тесты в feature-модулях.
  В них `OpenCodeClient` подменяется замыканиями, которые возвращают готовые модели и
  управляют очерёдностью ответов. Это проверяет состояние и эффекты приложения, но не
  HTTP-совместимость с внешним сервером.
- `WireRequestTests`, `OpenCodeClientDecodingTests` и подобные проверяют методы, пути,
  заголовки, тела и декодирование JSON на уровне клиента. Это ценно для контракта, но
  ответы задаёт сам тест.
- Есть opt-in тест `liveServerReadContract` (`OpenCodeClientDecodingTests.kt`), который
  включается только при `OPENCODE_LIVE_SERVER`, `OPENCODE_LIVE_PASSWORD`,
  `OPENCODE_LIVE_SESSION_ID`, `OPENCODE_LIVE_DIRECTORY`. Он читает реальный сервер, но это
  read-contract, а не полный сценарий отправки сообщения и UI.

Итог: **готового теста «поднять заданный HTTP mock и пройти pairing→sessions→chat реальным
клиентом» нет.** `session-lab.py` — ближайшее, что есть, но он используется как ручной/UI
fixture, а не как JUnit harness.

### 4.3. Можно ли запустить это на JVM без Android SDK

Коротко: **нет**. Это не pure-JVM проект, а Android Gradle-проект с AGP 9.4.1. Даже
`:server:testDebugUnitTest` собирает Android-модуль и нуждается в `android.jar` из compileSdk.
Подтверждения:

- `android/gradle/wrapper/gradle-wrapper.properties`: Gradle **9.8.2**;
- `android/gradle/libs.versions.toml`: AGP **9.4.1**, Kotlin **2.4.21**, Compose BOM
  **2026.11.01**, OkHttp **5.5.1**, Robolectric **4.18.1**;
- `android/build-logic/.../OpenCodePlugins.kt`: `COMPILE_SDK = 37`,
  `COMPILE_SDK_MINOR = 1`, `MIN_SDK = 33`, `TARGET_SDK = 37`, `jvmToolchain(17)`;
- `.github/workflows/ci.yml`: JDK **17**, затем
  `yes | sdkmanager "platforms;android-37.1" "build-tools;37.0.0"`, затем `scripts/check.sh`;
- локально нет `platforms/`, `build-tools/`, `licenses/`, JDK 17 и `~/.gradle`.

Что нужно было бы установить для запуска тестов:

1. JDK 17 (в CI — Temurin 17). JBR 25 из Android Studio теоретически может запустить Gradle,
   но проект собирается toolchain 17, а CI проверяет именно 17; гарантии для JDK 25 нет.
2. SDK platform `platforms;android-37.1` и `build-tools;37.0.0`, с принятием лицензий.
3. Gradle 9.8.2 и весь граф зависимостей + Robolectric SDK 34/35 при первом запуске.

Оценка первого запуска: **порядка 15–45+ минут и нескольких гигабайт загрузки** (Gradle,
AGP/Kotlin/Compose, Robolectric SDK, platform/build-tools). Это оценка по составу зависимостей,
а не замер: сборку я не запускал. После прогрева кеша один тестовый класс может идти
минуты, но полный `scripts/check.sh` включает `assembleDebug`, lint, переводы и все модули,
то есть заведомо тяжелее.

Отдельное наблюдение: `D:\Android\Sdk\cmdline-tools\latest\bin\sdkmanager.bat --list_installed`
в этом shell не завершился за 120 секунд и был переведён в фон; устанавливать через него
ничего не пробовал. Перед реальной установкой пакетов может понадобиться разобраться с
JAVA_HOME/сетевым доступом для sdkmanager.

Если окружение всё же довести, целевые команды выглядят так (не выполнялись):

```powershell
cd "%TEMP%\opencode-mobile-inspect\android"
$env:JAVA_HOME = "<путь к JDK 17>"
.\gradlew.bat :app:testDebugUnitTest --tests "ai.opencode.app.PairingOpensDrawerAppTests"
.\gradlew.bat :server:testDebugUnitTest --tests "ai.opencode.server.WireRequestTests"
```

## 5. Документация, подменные серверы, devtools и golden-тесты

### 5.1. Что прямо описано в репозитории

`android/AGENTS.md`, раздел «Check and run»:

- штатный emulator-workflow рассчитан на AVD `OpenCode_API_36` и скрипт `scripts/emu.sh`
  (`boot`, `install`, `shot`, `kill`);
- fixture server: `python3 ../ios/scripts/session-lab.py serve` (REST/SSE на
  `127.0.0.1:4110`, control-страница на `http://127.0.0.1:4110`);
- из Android-эмулятора к нему подключаются через «Enter a Server Manually» по адресу
  `http://10.0.2.2:4110`; cleartext в приложении разрешён;
- тесты по умолчанию офлайн; live-проверки включаются только переменными окружения.

Важно для этой машины: локальный AVD называется `oc`, а не `OpenCode_API_36`. Скрипт
`scripts/emu.sh` жёстко задаёт `OpenCode_API_36` и стандартный `ANDROID_AVD_HOME`
(`$HOME/.android/avd`), поэтому «как есть» он здесь не подойдёт. Его нужно адаптировать
либо запускать команды вручную с `ANDROID_AVD_HOME=D:\Android\avd`.

### 5.2. `session-lab.py` как готовый fixture

`ios/scripts/session-lab.py` — стандартная библиотека Python, loopback-only HTTP-сервер.
По `ios/scripts/SESSION_LAB.md` это **fixture для рендеринга реального iOS-приложения**, а
не эмулятор всего OpenCode-сервера:

- синтетические проекты, сессии, стенограммы, инструменты, изображения, approval-запросы;
- REST/SSE-контракт, отправка prompt с имитацией потокового ответа, управляющие
  `/lab/...` эндпоинты и браузерная control-страница;
- pairing-ссылки намеренно не принимают loopback; используется ручной ввод сервера.

Это хороший «known-good» fixture, чтобы убедиться, что реальный APK вообще доходит до
экрана сессий и отправляет prompt. Но он не доказывает совместимость с конкретным
OpenCode v2.4.2 и не заменяет проверку вашего mock-сервера. На Windows я его не запускал,
хотя зависимостей у него, по заголовку файла, только стандартная библиотека.

Есть и другие iOS-фикстуры: `ios/scripts/approval-fixture.py`, `gauntlet-fixture.py`
(нагрузочный/латентностный), но они относятся к iOS-тестовому хозяйству, а не к Android
JVM-тестам.

### 5.3. Debug-lab hooks в Android-приложении

В `android/app/src/main/.../LabLaunch.kt` есть debug-only extras, считываемые из launch
intent до чтения стора:

- `lab-server-url`, `lab-server-password` — сразу сохранить сервер;
- `lab-fresh-install` — забыть сохранённые серверы;
- `lab-pasteboard-text`, `lab-experiments-on|off`, `lab-openai-key`, `lab-xai-key` — прочие
  лабораторные ключи.

Всё это работает только при `BuildConfig.DEBUG`. Пример:

```powershell
adb shell am start -n ai.opencode.mobilecode.debug/ai.opencode.app.MainActivity `
  --es lab-server-url http://10.0.2.2:4110 --es lab-server-password ""
```

Это удобный и документированный тестами путь (`LabVoiceKeysTests.kt` и др.), но он
**обходит pairing UI** и меняет сохранённое состояние debug-приложения. Использовать
только на выделенном/подконтрольном эмуляторе. У официальной релизной сборки таких extras
нет.

Дополнительно в debug-сборке есть отдельные лабораторные активности
`MediaLabActivity` и `HomeWidgetLabActivity`, а в devtools-экране адрес fixture по умолчанию
— `10.0.2.2:4110`. Это инструменты для медиа/виджетов, а не полноценный UI-драйвер.

### 5.4. Golden-тесты и UI-тесты

- В Android-части golden/snapshot-тестов и instrumentation-тестов нет.
- В iOS-части есть нативный тестовый слой с `OpenCodeApprovals`, UI-тестами, TestPlans и
  фикстурами `session-lab`/gauntlet. Он требует macOS/Xcode и iOS Simulator; на Windows
  не применим.
- Следовательно, «золотого» протокольного теста, который можно было бы просто запустить
  здесь против подменного сервера, нет.

## 6. Рекомендация: минимальный путь E2E на Windows

### 6.1. Сравнение вариантов

| Вариант | Что проверяет | Стоимость здесь | Риск | Вердикт |
| --- | --- | --- | --- | --- |
| **(a) Android-эмулятор + официальный APK** | Реальный бинарник, реальный UI, реальные HTTP/SSE-запросы к mock | 0 установок SDK; 0–70 МБ APK; 5–20 минут при готовом mock, +1–3 минуты на отдельный AVD (оценка) | Средний: нельзя ломать чужой `emulator-5554`; состояние эмулятора меняется | **Рекомендую** |
| **(b) JVM-тесты Gradle** | Контракт и логику клиента на фикстурах, не внешний mock и не UI | 15–45+ минут и несколько ГБ на первый запуск (оценка); нужен JDK 17 и SDK 37.1 | Средний: настройка toolchain/SDK, отсутствие кеша | Только как регресс контракта после настройки |
| **(c) Симуляция запросов/UI по исходникам** | Ничего нового о реальном клиенте; только валидацию ваших представлений о контракте | Минуты | Низкий, но доказательной силы почти нет | Не как доказательство E2E |
| **(d) iOS/TestFlight** | Реальный iOS-клиент | Нужны Mac + iPhone/iPad с iOS 26 и доступ к TestFlight | Высокий/недоступно | Здесь не использовать |

### 6.2. Конкретный минимальный план (не выполнялся)

**Шаг 0. Подготовить mock на хосте.** Он должен слушать loopback (например,
`127.0.0.1:4196`). Эмулятор обращается к хосту через `10.0.2.2`, поэтому адрес для
приложения — `http://10.0.2.2:4196` (или другой выбранный порт). Plain HTTP к `10.0.2.2`
разрешён исходниками:

- `android/app/src/main/res/xml/network_security_config.xml` разрешает cleartext в
  `<base-config>` и доверяет системным и пользовательским CA;
- `android/server/src/main/.../TransportSecurity.kt` пропускает HTTP для `10.0.0.0/8`,
  `172.16.0.0/12`, `192.168.0.0/16`, loopback, link-local и CGNAT. `10.0.2.2` попадает
  в разрешённые.

Для быстрой проверки «а клиент вообще живой» можно временно поднять официальный
`session-lab.py` (порт 4110):

```powershell
python "%TEMP%\opencode-mobile-inspect\ios\scripts\session-lab.py" serve
```

Но затем всё равно нужно переключить приложение на ваш mock. Запуск session-lab на
Windows не проверялся.

**Шаг 1. Прописать инструменты в текущий shell, ничего не устанавливая.**

```powershell
$adb = 'D:\Android\Sdk\platform-tools\adb.exe'
$emu = 'D:\Android\Sdk\emulator\emulator.exe'
$env:ANDROID_HOME = 'D:\Android\Sdk'
$env:ANDROID_AVD_HOME = 'D:\Android\avd'
& $adb devices -l
```

**Шаг 2. Выбрать эмулятор.** Либо согласовать использование уже работающего
`emulator-5554`, либо поднять отдельный AVD во временном `ANDROID_AVD_HOME`. Новый system
image скачивать не нужно: используется уже установленный образ API 36. Пример создания
отдельного AVD (команды не выполнялись; путь временный, пользовательские AVD не меняются):

```powershell
$env:ANDROID_AVD_HOME = Join-Path $env:TEMP 'oc-mock-avd'
New-Item -ItemType Directory -Force $env:ANDROID_AVD_HOME | Out-Null
& 'D:\Android\Sdk\cmdline-tools\latest\bin\avdmanager.bat' create avd `
  -n oc-mock -k 'system-images;android-36;default;x86_64' -d pixel_6 --force
Start-Process -FilePath $emu -ArgumentList @(
  '-avd', 'oc-mock', '-port', '5556', '-no-window', '-no-audio',
  '-no-boot-anim', '-no-snapshot', '-gpu', 'host', '-no-metrics'
)
```

Дождаться `sys.boot_completed=1` на `emulator-5556`. Ориентир по времени: 1–3 минуты
(оценка; существующий AVD уже работает, значит WHPX и запуск headless исправны).

**Шаг 3. Скачать и поставить официальный релиз v0.9.16.** Релиз ставится рядом с уже
установленным debug-приложением, поскольку у него другой applicationId.

```powershell
$apk = Join-Path $env:TEMP 'opencode-android-0.9.16.apk'
Invoke-WebRequest -Uri 'https://github.com/anomalyco/opencode-mobile/releases/download/android/v0.9.16/opencode-android.apk' -OutFile $apk
& $adb -s emulator-5556 install -r $apk
& $adb -s emulator-5556 shell am start -n ai.opencode.mobilecode/ai.opencode.app.MainActivity
```

Релиз не содержит lab extras, поэтому подключение — через UI: «Enter a Server Manually»,
URL `http://10.0.2.2:4196`, пароль из вашего mock. QR-сканирование в headless-эмуляторе
без камеры неудобно и для первого шага не нужно.

**Шаг 4. Если нужен именно pairing, а не ручной ввод.** Дайте mock реализовать
`GET /auth/connect/<code>` по контракту из `android-protocol.md` (ответ с токеном) и
откройте pairing-ссылку в приложении. Приложение принимает, среди прочего, deep link
`opencode://pair?url=...&code=...` и HTTP-ссылку `/auth/connect/<code>`. Loopback-ссылки
клиент отвергает, поэтому в ссылке должен быть адрес `10.0.2.2` или LAN-адрес, а не
`127.0.0.1`. Пример формы из тестов:

```powershell
& $adb -s emulator-5556 shell am start -a android.intent.action.VIEW `
  -d "opencode://pair?url=http%3A%2F%2F10.0.2.2%3A4196&code=ocp_test"
```

Этот конкретный запуск не проверялся; форма URI взята из `LaunchBloomTests.kt`. Для
быстрой автоматизации на debug-сборке проще использовать lab extras (шаг 5.3), но они
не проверяют pairing-обмен.

**Шаг 5. Собрать доказательства.** Нужны не только скриншоты, но и серверный лог:

- mock должен зафиксировать реальные запросы приложения (`GET /api/info`, снапшот сессий,
  открытие сессии, отправку prompt, SSE-подписку) — точный минимальный набор описан в
  соседнем `android-protocol.md`;
- на экране должна появиться сессия из mock, а после отправки текста — потоковый ответ;
- для артефактов:

```powershell
& $adb -s emulator-5556 exec-out screencap -p > .\opencode-mock-e2e.png
& $adb -s emulator-5556 shell uiautomator dump /sdcard/window.xml
& $adb -s emulator-5556 pull /sdcard/window.xml .\window.xml
```

Не публикуйте и не коммитьте скриншоты, логи или дампы UI, если на них могли попасть
токены, пароли или тексты сессий.

**Критерий успеха E2E:** запросы в логе mock соответствуют реальному APK, UI показывает
сессии и отправленный prompt, SSE-ответ отображается в стенограмме. Отсутствие ответа
`/api/info`, декодирования или SSE означает несовместимость mock с клиентом, и это уже
полезный результат.

### 6.3. Если всё же идти через JVM-тесты

Для регрессии контракта:

1. Установить Temurin JDK 17.
2. Принять лицензии и доустановить `platforms;android-37.1`, `build-tools;37.0.0`
   через sdkmanager.
3. В `android/` запустить один тест-класс, а не весь `scripts/check.sh`.
4. Использовать как быструю проверку «клиентский слой всё ещё проходит контракт», но не
   считать это реальным E2E с вашим mock-сервером.

## 7. Границы проверки и что осталось неподтверждённым

- Я **не запускал** E2E, не устанавливал APK и не проверял, принимает ли ваш конкретный
  mock запросы официального клиента. Утверждение о работоспособности эмулятора основано на
  уже запущенном процессе и его состоянии, а не на моём прогоне.
- Совместимость релизного APK с HTTP к `10.0.2.2` следует из исходников и конфигурации,
  но не проверена запуском именно релизного APK.
- Google Play: публичная страница доступна, но фактический трек (internal/open/production)
  я не устанавливал; из документации следует internal и опционально open testing.
- Публичной ссылки TestFlight не найдено; возможно, она выдаётся только приглашённым.
  Отсутствие ссылки в репозитории/на сайте не доказывает, что она не существует.
- `session-lab.py` на Windows не запускался.
- `sdkmanager --list_installed` не дал результата за 120 с; возможные проблемы сети/JDK
  для sdkmanager не исследованы до конца.
- И `android/dev-latest`, и установленная debug-сборка старше текущего `dev`; совпадение
  версии с текущим `dev` не проверялось.
- Сборка Gradle не запускалась; оценки времени и объёма являются оценками.
- Клон репозитория после проверки не изменён (`git status --porcelain` пуст). Никакие
  сервисы не перезапускались, никакие пакеты не устанавливались.

## 8. Опорные ссылки и пути

- Репозиторий: https://github.com/anomalyco/opencode-mobile
- Последний GitHub Release: https://github.com/anomalyco/opencode-mobile/releases/latest
- v0.9.16: https://github.com/anomalyco/opencode-mobile/releases/tag/android/v0.9.16
- APK v0.9.16: https://github.com/anomalyco/opencode-mobile/releases/download/android/v0.9.16/opencode-android.apk
- dev-latest: https://github.com/anomalyco/opencode-mobile/releases/tag/android/dev-latest
- APK dev-latest: https://github.com/anomalyco/opencode-mobile/releases/download/android/dev-latest/opencode-android.apk
- Google Play: https://play.google.com/store/apps/details?id=ai.opencode.mobilecode
- Внутреннее тестирование Play: https://play.google.com/apps/internaltest/4698009188042349382
- Open testing: https://play.google.com/apps/testing/ai.opencode.mobilecode
- App Store: https://apps.apple.com/us/app/opencode/id6788226734
- Официальная страница Mobile: https://opencode.ai/mobile
- iTunes Search API для проверки iOS-листинга: https://itunes.apple.com/search?term=opencode&entity=software&limit=8&country=us

Локальные материалы:

- `android/README.md` — каналы загрузки, отличия debug/release, требование JDK 17 и SDK 37.
- `android/AGENTS.md` — emulator-workflow, fixture server, тестовая изоляция, live-тест.
- `android/scripts/emu.sh` — пример headless-запуска и установки debug-сборки.
- `android/scripts/check.sh` — полный CI-check.
- `ios/scripts/SESSION_LAB.md`, `ios/scripts/session-lab.py` — описание и код fixture.
- `android/app/src/main/kotlin/ai/opencode/app/LabLaunch.kt` — debug-lab extras.
- `android/server/src/main/kotlin/ai/opencode/server/TransportSecurity.kt` — политика HTTP.
- `android/app/src/main/res/xml/network_security_config.xml` — cleartext и доверие CA.
- `android/server/src/testFixtures/kotlin/ai/opencode/server/testing/WireFixture.kt` — harness.
- `.github/workflows/ci.yml`, `.github/workflows/android-release.yml`, `.github/workflows/ios-release.yml` — сборка и релиз.
- `android/gradle/libs.versions.toml`, `android/gradle/wrapper/gradle-wrapper.properties`, `android/build-logic/src/main/kotlin/OpenCodePlugins.kt` — версии и SDK-требования.
- Соседние research-документы: `android-protocol.md`, `ios-protocol.md`, `opencode-server-protocol.md`.
