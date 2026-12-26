# DuoPlan — повторный аудит кода и визуала (2026-12-26)

Скоуп: production Telegram Serverless (`tgcloud/`), схема/триггеры, Mini App
(`public/`), HTTP-заголовки, сборка и тесты. Production/staging, реальные
устройства с Telegram WebView и внешние API не затрагивались. Изменения в код
по итогам аудита не вносились.

Предыдущий аудит (`docs/audit-2026-12-26.md`) и его исправления (коммит
`004637a`) учтены: ниже — **новые** находки, включая ранее не рассматривавшиеся
визуальные дефекты.

## Базовая проверка

| Проверка | Результат |
|---|---|
| `npm test` (Node 24, Windows) | 1484 теста: 1483 pass, 1 fail (`test_static_build.test.mjs`, см. B-6) |
| `node --check` / `compileall` | без синтаксических ошибок |
| Схема / триггеры | 43 таблицы (`tgcloud/schema.js` = `schemaHealth.EXPECTED_TABLES`), 19 триггеров |
| Сборка `node scripts/build-static.mjs` | успешна, `dist/assets/*` совпадает с `tests/asset-hashes.json` и `asset-release.json` |
| `pytest` | в этой среде недоступен (`No module named pytest`); на CI Ubuntu установлен из `requirements.txt` |

---

## A. Код и данные

### A-1 (P1). Cron-тик целиком падает при расхождении триггеров

`tgcloud/tasks/notificationTick.js:13` вызывает `await verifyTriggers()` **до**
блоков `try/catch` и вне всякой обработки. `verifyTriggers()`
(`tgcloud/lib/triggers.js:41-50`) бросает исключение, если какого-то из 19
триггеров нет или он устарел.

Последствия одного несовпадения:
- не уходят утренние/вечерние сводки, напоминания о планах, Фло и приёме лекарств;
- не чистится `rate_limits`, `telegram_action_tokens`, `telegram_notification_widgets`;
- при переустановке триггеров `ensureTriggers()` ставит
  `app_meta.maintenance_triggers='1'` (`tgcloud/lib/triggers.js:13-37`), и если
  на этот же 15-минутный тик триггеры ещё не совпадают, все уведомления
  пропускаются; при сбое установки флаг остаётся включённым, и тик молча
  падает каждый раз.

**Что сделать:** обернуть `verifyTriggers()` в отдельный `try/catch` с
логированием (или сделать префлайгом только для диагностики), чтобы сбой
проверки не отключал остальные независимые задачи; отдельно мониторить
`maintenance_triggers=1` дольше ожидаемого окна.

### A-2 (P1). Брошенная чанковая загрузка фото навсегда оставляет BLOB в БД

`photoUploadCleanupExpired()` (`tgcloud/lib/worker.js:1818-1827`) удаляет
просроченные `photo_uploads` и `photo_upload_chunks`, но вызывается **только**
из `photoUploadInit()` (`worker.js:1871`). Если пользователь начал загрузку
(до 16 МБ raw-байтов, ~21 МБ Base64), закрыл Mini App и больше не вызывал
`upload/init`, запись с `expires_at = started_at + 3600` и её чанки
остаются в базе бессрочно: cron (`tgcloud/tasks/notificationTick.js:24-30`)
чистит только `rate_limits`, `telegram_action_tokens` и
`telegram_notification_widgets`.

Дополнительно: триггер `pairs_after_delete_cleanup`
(`tgcloud/lib/triggers-defs.js:153-178`) не удаляет `photo_uploads` и
`photo_upload_chunks` для удаляемой пары — при удалении последней пары
временные BLOB-чанки тоже остаются сиротами (в `schemaHealth` они не
проверяются).

**Что сделать:** добавить очистку просроченных `photo_uploads` в
`notificationTick` (отдельным `try/catch`, не ломая остальные задачи) и
расширить `pairs_after_delete_cleanup` удалением строк по `pair_id = OLD.id`.

### A-3 (P2). `URIError` → 500 вместо валидации при битом URL

`parseUrlString()` (`tgcloud/lib/worker.js:258-290`) вызывает
`decodeURIComponent()` для ключей и значений query без `try/catch`.
`wishUrl()` (`worker.js:292-302`) не перехватывает `URIError`, поэтому строка
вида `https://example.com/?a=%ZZ` в поле ссылки (желания, места, заметки,
импорт — 6 точек вызова) приводит к необработанному исключению и ответу
`500 INTERNAL_ERROR` («Не удалось выполнить запрос. Код запроса: …») вместо
`400 INVALID_URL`. Воспроизведено локально на `parseUrlString`.

**Что сделать:** обернуть `decodeURIComponent` в безопасный хелпер (при
`URIError` оставлять сырое значение или возвращать `null`) либо ловить
`URIError` в `wishUrl()` и бросать `HttpError(400, …, "INVALID_URL")`.

### A-4 (P2). Гонка замены фото желания возвращает ID удалённого фото

В `savePhotoForMemory()` (`tgcloud/lib/worker.js:2096-2126`) при проигрыше
CAS-обновления `wishes.photo_id` проигравший удаляет своё фото и подменяет
только `photo` (метаданные победителя), но **возвращает прежний `photoId`**
удалённой записи. `photoUploadFinish()` (`worker.js:2233-2245`) пишет этот
`photoId` в `photo_uploads.result_photo_id`. Повторный вызов `finish` в
течение 24 ч (`photoUploadCompletedResponse`, `worker.js:2142-2155`) не
находит удалённую строку через `photoRecord()` и возвращает state **без поля
`photo`**, хотя загрузка считалась успешной. Если победитель тоже исчез,
клиенту отдаются метаданные уже удалённого фото.

**Что сделать:** при проигрыше CAS возвращать `photoId` фактического
победителя (или `0`), а `photoUploadMarkCompleted` сохранять именно
существующий `photoId`.

### A-5 (P2). Мёртвый legacy-экран активации в production-статике

`public/setup.html`, `public/setup.js`, `public/setup.css` копируются в
`dist/` и доступны по `/setup.html`. Страница просит «Введите BOT_TOKEN из
локального файла `.env`» и отправляет `POST /api/setup`
(`public/setup.js:16`), но этого маршрута в Telegram Serverless нет
(функция `setup()` удалена — `docs/final-audit-report.md:17`). Пользователь
получает вечно висящую форму «Настраиваем…» → ошибку парсинга 404, а сама
страница создаёт ложное впечатление, что в браузер можно ввести секретный
токен бота.

**Что сделать:** удалить `public/setup.*` и убрать упоминания из
`tests/test_headers_cache.test.mjs:73` и `tests/test_toast.test.mjs:130`,
либо явно пометить страницу как недоступную/заглушку.

### A-6 (P2, среда). Падение `test_static_build.test.mjs` на Windows

`npm test` даёт 1483/1484; падает `tests/test_static_build.test.mjs` с
`exitCode: 3221226505` (`0xC0000409`, STATUS_STACK_BUFFER_OVERRUN) при
вложенном `execFileSync("node", [script, source, out])` внутри `node --test`.
При прямом запуске `node scripts/build-static.mjs public <out>` сборка
проходит успешно; минимальный вложенный запуск `node -e` тоже работает —
падение воспроизводится только на сценарии теста с копированием каталога
`public` во временную папку и запуском дочернего процесса. На CI (Ubuntu)
тест может проходить, но Windows-разработчики получают красный `npm test`.

**Что сделать:** проверить на Windows вне песочницы; при подтверждении —
вынести сборку в прямую функцию вместо `execFileSync` (импорт
`build-static.mjs` с параметрами) или временно отметить тест как
platform-specific.

---

## B. Визуал и дизайн

### B-1 (P1). Полноэкранный просмотр фото не учитывает safe-area Telegram

`public/app.js:870` вызывает `tg.requestFullscreen()`, поэтому Telegram
рисует прозрачную шапку/системные элементы поверх контента. Остальные
слои интерфейса учитывают переменные Telegram:
`max(var(--tg-content-safe-area-inset-top, 0px), env(safe-area-inset-top, 0px))`
(`.top-glass-bar`, `app.css:181`; `.tab-header`, `299`;
`--dialog-top-gap`, `1605`).

Но просмотр фото (`public/app.css:3623-3699`) использует **только**
`env(safe-area-inset-*)`:
- `.photo-viewer-top { padding: max(8px, env(safe-area-inset-top)) 54px 8px; }` (3644)
- `.photo-viewer-close { top: max(8px, env(safe-area-inset-top)); }` (3648)
- `.photo-viewer-bottom { padding: 8px 16px calc(12px + env(safe-area-inset-bottom)); }` (3698)

В полноэкранном режиме (iOS/Android, Telegram Desktop с системной панелью)
кнопка «×» и кнопка «Сохранить в галерею» могут оказаться под шапкой
Telegram или индикатором домашнего экрана. Проверить на реальном устройстве
и привести к единой формуле с остальным интерфейсом.

### B-2 (P2). Три разные формулы нижней safe-area в одном стиле

| Место | Формула |
|---|---|
| `app.css:176-181` (комментарий и `.top-glass-bar`) | `max(--tg-content-safe-area-inset-top, env(safe-area-inset-top))` — content-inset **уже включает** системный статус-бар, суммировать нельзя |
| `app.css:1606` (`--dialog-bottom-gap`) | `max(--tg-content-safe-area-inset-bottom, --tg-safe-area-inset-bottom, env(safe-area-inset-bottom))` |
| `app.css:288, 495, 528, 1811, 1879, 1971, 2001` | `env(safe-area-inset-bottom) + --tg-safe-area-inset-bottom + --tg-content-safe-area-inset-bottom` |

Если Telegram задаёт `--tg-content-safe-area-inset-bottom` как отступ от
края экрана с учётом системного индикатора (как указано в комментарии для
верхней стороны), то в `.bottom-nav`, `.main-view`, `.toast` и
`.dialog-confirm` отступ считается **дважды/трижды**: нижняя панель
поднимается слишком высоко над контентом, тост отрывается от панели, у
коротких экранов вырастает пустая полоса снизу. Нужна единая формула
`max(...)` (или явная сумма только непересекающихся отступов) для всех
закреплённых элементов; зафиксировать тестом геометрии.

### B-3 (P3). Неопределённая `--danger` и нетематические цвета ошибок/фокуса

В `:root` и `:root[data-theme="dark"]` переменная `--danger` **не объявлена**
(есть только `--danger-fg`, `--cherry`, `--cherry-soft`). При этом:
- `public/app.css:3044`: `.contact-phone-row input[data-invalid="1"] { border-color: var(--danger, #e05b5b); }`
- `public/app.css:3722`: `.photo-status.is-error { color: var(--danger, #d33); opacity: 1; }`

Ошибки всегда рисуются одним и тем же красным в обеих темах, не совпадают с
`--cherry` (`#a81f2e` / `#ef6b6b`), а `#d33` на тёмной поверхности
`#211f1e` даёт контраст ~3.3:1 (ниже 4.5:1 для текста). Аналогично фокусные
рамки в блоках Фло (`app.css:3226, 3235, 3265`) привязаны к
`var(--accent, #4a7dff)` — синий цвет игнорирует и выбранную палитру
акцента, и тёмную тему.

**Что сделать:** завести `--danger: var(--cherry)` в обеих темах (или
заменить обращения на `var(--cherry)`), а фокусные рамки Flo перевести на
`var(--berry)` / акцентную переменную приложения.

### B-4 (P3). Противоречие в AGENTS.md по размеру фото желания

- `AGENTS.md:101-107` (PD-PHOTOS-002, «действует»): «показывается квадратом
  ~170px слева от названия».
- `AGENTS.md:153-165` (PD-PHOTOS-004, «действует»): «превью фото желания —
  квадрат 42×42 (в 4 раза меньше прежних 170×170)».
- Код: `public/app.css:3569` `.wish-photo { width: 42px; height: 42px; … }`.

Код соответствует более позднему PD-PHOTOS-004; в PD-PHOTOS-002 нужно
поместить пометку о переопределении размера, чтобы аудиторы не принимали
170px за регрессию.

---

## Что проверено и признано корректным

- **Безопасность вывода:** экранирование `esc()` / `renderRichText()` в
  шаблонах `app.js`, проверка прав `photoCanRead`, `ensureWishOwner`,
  `ensureDateVisible`, `ensureTaskVisible`, `ensureGoalVisible`,
  `membership` + `pair_id` в DELETE-запросах, строгий CSP без
  `frame-ancestors`/`X-Frame-Options`, секреты не коммитятся.
- **Масштабирование отключено намеренно** (PD-UX-001) — не является дефектом
  и в список не включается.
- **Целостность схемы:** 43 таблицы, 19 триггеров, синхронизация
  `schema.js` / `schemaHealth.js` / `migrations/`, `APP_VERSION` =
  `DB_SCHEMA_VERSION` = `2026.12.26.1`, хеши `dist/assets` совпадают с
  реестром релиза.
- **Архивный кэш и догрузка** (`preloadAllArchives`,
  `revalidateArchiveCache`, `archiveMoreHtml`) после правок `004637a` не
  дают ложных кнопок «Показать ещё» и точечно ревалидируют изменившиеся
  типы.
- **Очередь уведомлений** (`sendDigests`) двигает курсор только за
  фактически обработанной парой.

## Что не проверялось

- Живой production/staging, реальные лимиты BLOB/HTTP Telegram Serverless,
  доставка уведомлений и работа триггеров в облаке.
- Рендер Mini App в реальном Telegram WebView (iOS/Android/Desktop),
  включая переключение темы, полноэкранный режим, HEIC/HEIF и сохранение
  в галерею. Поэтому B-1/B-2 требуют подтверждения на устройстве перед
  правкой формул safe-area.
- Python `pytest` в этой среде (пакет не установлен).
