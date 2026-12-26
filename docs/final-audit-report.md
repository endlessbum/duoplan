# DuoPlan — финальный аудит Telegram Serverless (2026-12-25)

Production-база и production-деплой в рамках этих работ **не изменялись**.

## A. Архитектура

- Production: только Telegram Serverless (`tgcloud/`), приложение
  `app9029409841`, Mini App `/app`.
- Единственное актуальное ядро API: `tgcloud/lib/worker.js`; единственная
  актуальная схема: `tgcloud/schema.js` + `ensureSchema`.
- **43 пользовательские таблицы** (числа обновлены 2026-12-26 под текущую схему), включая `photos` и `memories.photo_id`.
- **19 SQL-триггеров** в `tgcloud/lib/triggers-defs.js`; установка/проверка —
  `tasks/installTriggers.js`, `tasks/verifyTriggers.js`.
- Удалены Cloudflare-компоненты: корневой `worker.js`, `wrangler.jsonc`,
  `scripts/port_worker_core.py`, `scripts/dev-stand.mjs`, зависимость
  `wrangler`, Cloudflare-only npm-скрипты, старая текстовая конвертация.
- Удалена неиспользуемая функция `setup()` из `tgcloud/lib/worker.js` и её
  старый тест; активные Telegram-обработчики работают через платформенные
  webhook/endpoint-механизмы.
- Активный runtime не содержит Cloudflare-зависимостей; `env.DB` — имя
  SQLite-фасада. Исторические D1-миграции и backup-инструмент сохранены в
  `migrations/` и `scripts/migrations/`.
- Добавлены read-only диагностика `tgcloud/tasks/schemaHealth.js`, сборка
  статики `scripts/build-static.mjs` и staging HTTP smoke `scripts/staging-smoke.mjs`.

## B. Snapshot Import

- `scripts/build_tgcloud_snapshot_import.py` читает полный список таблиц из
  `tgcloud/schema.js`; новые таблицы схемы попадают в проверку автоматически.
- До первой записи проверяются все таблицы схемы: существование, отсутствие
  бизнес-триггеров, `COUNT(*) = 0`; проверка идёт и для пустых/отсутствующих в
  D1 таблиц, включая `photos`.
- `photos.data` передаётся как BLOB без потери байтов.
- Rollback удаляет только строки текущего импорта по ключам из `RETURNING`:
  `rowid` или полный первичный ключ (`WITHOUT ROWID`, включая составной).
- Тесты `tests/test_tgcloud_snapshot_import_runtime.test.mjs` — 7/7; покрывают
  пустые таблицы, отсутствие `photos`, пустой источник, чистую базу,
  конкурентную запись, повторный запуск, BLOB и `WITHOUT ROWID`.

## C. Совместимость `push → migrate`

- `tgcloud push` загружает код, статику и расписания; схема базы меняется
  отдельно через `npx tgcloud migrate`.
- Новый код совместим со старой схемой в окне между `push` и `migrate`: state,
  archive и экспорт при отсутствии `photos`/`memories.photo_id` используют
  безопасный fallback (`photo_id: null`), а фото-эндпоинты отвечают 503
  `PHOTO_SCHEMA_PENDING` вместо падения 500.
- Тест `tests/test_migration_compat.test.mjs` проверяет старую схему до
  миграции и восстановление фото-доступа после добавления таблицы/колонки.
- Рекомендуемый порядок: staging-проверка → `push` → `migrate --dry-run` →
  `migrate` → Snapshot Import только для пустой подготовленной базы →
  `installTriggers` → `verifyTriggers`.

## D. Статика и кэширование

- `scripts/build-static.mjs` собирает `dist/`: `app.js`, `app.css`, `nav.js`,
  `zoom-guard.js` копируются в `/assets/*.<12hex>.*`, HTML ссылается на
  актуальные хеши; старые имена в `dist/` отсутствуют.
- `tgcloud.jsonc` → `static.source = "dist"`; `immutable` применяется только к
  `/assets/*`. HTML, `/app`, `/app/` и фиксированные имена получают
  `Cache-Control: no-cache`.
- `tests/test_static_build.test.mjs` проверяет смену URL при изменении
  содержимого и отсутствие ссылок на старый ассет.
- `tgcloud.jsonc` → `static.headers`: CSP (без `frame-ancestors`),
  `X-Content-Type-Options`, `Referrer-Policy`, `Permissions-Policy`,
  `Cache-Control`; `X-Frame-Options` не задаётся.
- `scripts/staging-smoke.mjs` проверяет реальный HTTP на `/`, `/app`, `/app/`
  и hashed-ассетах. Локальный тест проверяет конфигурацию и сам smoke-инструмент;
  фактическое применение заголовков требует staging-домена после разрешённого
  `push`.

## E. Секреты и конфигурация

- `tgcloud/tasks/setConfig.js` принимает только несекретный `ownerIds` и
  отклоняет передачу API-ключей/токенов через input.
- OMDb/TMDB API-ключи считаются секретами: в документации удалены примеры их
  передачи через CLI-аргументы; платформа не предоставляет отдельный
  secret-manager. Ключи опциональны, без них приложение работает в fallback.
- `.env`, `.dev.vars`, `.tgcloud/credentials` исключены из `.gitignore` и
  `scripts/package-safe.mjs`; значения секретов не выводятся в логах.
- `tests/test_secrets_policy.test.mjs` — 2/2.

## F. Фотографии

- Хранение: `photos.data BLOB` без сжатия/перекодирования; Base64 только
  транспорт JSON-моста.
- Форматы: JPEG, PNG, WebP, GIF, HEIC/HEIF; проверяются MIME, расширение,
  сигнатура; исходные имя/MIME/байты сохраняются.
- Исторически был лимит 16 МБ; снят PD-PHOTOS-008. Тело `/api/photos` до 24 МБ — технический предел транспорта, не квота хранения.
- Тестовые фикстуры: реальные JPEG/PNG/WebP/GIF и валидные HEIC/HEIF 32×24;
  `tests/test_photos_api.test.mjs` проверяет SHA-256, размеры, MIME, имя,
  байтовую идентичность, права 404 и каскадное удаление.
- Ограничения: реальные лимиты BLOB/HTTP Telegram Serverless, отображение
  HEIC/HEIF в WebView и staging-загрузка больших файлов не проверялись.

## G. Диагностика и staging

- `tgcloud/tasks/schemaHealth.js` — read-only проверка 43 таблиц, ключевых
  колонок, 18 триггеров, лишних таблиц/колонок/триггеров и сирот; не выполняет
  очистку и не меняет данные.
- `tests/test_schema_health.test.mjs` сверяет список таблиц со `schema.js` и
  проверяет отсутствие write-операций.
- `docs/staging-checklist.md` описывает полный E2E-сценарий на отдельном
  Telegram-боте/базе: авторизация, пары, XP, цели, копилки, кино, контакты,
  Фло, приватность удаления, фото/SHA-256, уведомления, cron, headers.
- Staging-прогон на реальном тестовом домене в этой среде не выполнялся:
  production и реальные credentials не использовались.

## H. Тестирование

- `npm ci` — успешно.
- `npm test` — **1475 тестов, 1475 passed, 0 failed, 0 skipped** (на 2026-12-25; на 2026-12-26 — 1481).
- `python -m pytest -q tests` — **252 passed, 0 failed**.
- `python -m compileall -q .` — успешно.
- `node --check` для всех `.js`/`.mjs` в `tgcloud/`, `public/`, `scripts/` —
  успешно.
- `tgcloud.jsonc` разбирается установленным `@tgcloud/cli` — успешно.
- Не выполнялись: production push/migrate, реальный staging E2E, реальные
  лимиты BLOB/HTTP, ручной WebView-предпросмотр HEIC/HEIF.

## I. Остаточные риски

1. **Production-схема и триггеры**: до релиза нужно сверить схему после
   `migrate` (43 таблицы, `photos`, `photo_id`) и установить 18 триггеров.
   Критичность: высокая.
2. **Staging-проверка headers/photos/cron** не выполнена в реальном домене.
   Критичность: средняя; нужна отдельная staging-база и разрешённый push.
3. **Лимиты BLOB/HTTP** платформы не подтверждены измерением; лимит 8 МБ
   оставлен консервативным. Критичность: средняя.
4. **HEIC/HEIF предпросмотр** зависит от Telegram WebView; оригинал скачивается.
   Критичность: низкая.
5. **Секреты OMDb/TMDB**: официального secret-manager нет; ключи остаются
   опциональными и настраиваются только вручную через официальный интерфейс,
   если он доступен. Критичность: средняя.

Полная инструкция релиза и отката — `docs/telegram-serverless-release.md`.
