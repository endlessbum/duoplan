# DuoPlan

DuoPlan — приватное пространство для пары: планы, даты, дневник, желания, кино, копилки, места, путешествия, контакты, здоровье и трекер цикла «Фло».

**Production — только Telegram Serverless** (приложение `app9029409841`, Mini App: `https://app9029409841.tgcloud.ai/app`). Cloudflare Worker, Wrangler и D1 в актуальном runtime не используются; исторические SQL-миграции и инструменты переноса сохранены в `migrations/` и `scripts/migrations/`.

Текущая версия — `2026.12.26.20` (`APP_VERSION` и `DB_SCHEMA_VERSION` в `tgcloud/lib/worker.js`).

## Архитектура

| Путь | Назначение |
|---|---|
| `tgcloud/endpoints/api.js` | Единый HTTP-мост Mini App к API (`Telegram.WebApp.Serverless.call`) |
| `tgcloud/handlers/` | Обработчики Telegram-апдейтов (сообщения, кнопки, виджеты) |
| `tgcloud/lib/worker.js` | Актуальное ядро API, бизнес-логика и `ensureSchema` |
| `tgcloud/lib/db.js` | SQLite-совместимый фасад Telegram Serverless (без транзакций) |
| `tgcloud/lib/triggers-defs.js` | 19 SQL-триггеров: XP, копилки, пары, каскадное удаление и фото |
| `tgcloud/lib/env.js` | Конфигурация из `kv` (`config:owner_ids`, ключи OMDb/TMDb) |
| `tgcloud/schema.js` | Единственная актуальная схема SQLite |
| `tgcloud/tasks/` | Задачи платформы: уведомления, установка/проверка триггеров, диагностика |
| `public/` | Исходники Mini App: `app.html`, `app.js`, `app.css`, статические ассеты |
| `dist/` | Собранная статика для деплоя: content-hashed ассеты в `/assets/*` |
| `scripts/migrations/` | Инструменты миграции и резервного копирования D1 → Serverless |
| `duoplan/` | Legacy локальный Python-бот (не production), общие бизнес-правила |
| `migrations/` | История миграций D1 (справочно, не применяется к production) |

Telegram Serverless не поддерживает многооператорные транзакции и enforcement внешних ключей: инварианты обеспечиваются SQL-триггерами и одношаговыми SQL-командами. `batch()` в фасаде не является транзакцией.

## Статические заголовки и Telegram WebView

HTTP-заголовки Mini App задаются в `tgcloud.jsonc` (`static.headers`) и
применяются Telegram Serverless при раздаче `dist/`. Перед деплоем статика
собирается командой `npm run build:static`: JS/CSS-файлы получают
content-hashed имена в `/assets/*`, HTML ссылается только на актуальные хеши.
Отдельного файла `public/_headers` больше нет.

- Глобально задаются CSP (без `frame-ancestors`), `X-Content-Type-Options`,
  `Referrer-Policy`, `Permissions-Policy` и `Cache-Control: no-cache`.
- Content-hashed ассеты в `/assets/*` получают
  `Cache-Control: public, max-age=31536000, immutable`; favicon — 86400.
  Фиксированные имена файлов не получают `immutable`.
- `X-Frame-Options` и ограничивающий `frame-ancestors` не используются:
  Telegram Web открывает Mini App в iframe.
- Применение заголовков проверяется реальным HTTP-запросом после `tgcloud push`;
  локальный тест проверяет только конфигурацию.

## Фотографии дневника

Фото сохраняются на сервере в **исходном бинарном виде** в SQLite BLOB (`photos.data` для небольших файлов, `photo_data_chunks` для больших) без сжатия, перекодирования и изменения разрешения. Mini App получает оригинал частями по 512 КБ (до 8 параллельно) и проверяет SHA-256 перед показом.

- Хранятся: байты, исходное имя, расширение, MIME type, размер, SHA-256, автор, связь с записью, дата загрузки.
- Форматы: JPEG, PNG, WebP, GIF, HEIC/HEIF; MIME и расширение проверяются по сигнатуре содержимого.
- Продуктовых квот на количество и размер вложений нет: большие оригиналы передаются чанками (512 КБ base64, до 8 параллельно), лимит тела JSON-запроса до 24 МБ — техническое ограничение транспорта, а не квота пользователя.
- Доступ: только участникам пары; чужой пользователь получает 404. Удаление записи удаляет фото через триггер `memories_after_delete_cleanup`.
- Скачивание в Mini App возвращает исходный файл с исходным именем; SHA-256 до и после совпадает.
- Фото открывается во весь экран по центру; «Назад» и свайп от левого края закрывают просмотр, а свайпы влево/вправо листают все фото воспоминания. Превью в желаниях и воспоминаниях — квадрат 42×42; несколько фото воспоминания показываются стопкой с глухими слоями-заглушками.
- Подробности форматов, тестов и ограничений — `docs/photo-storage.md`.

## Секреты

- `npx tgcloud run tasks/setConfig '{"ownerIds":"..."}'` — только несекретные
  Telegram ID владельцев.
- OMDb/TMDB API-ключи являются секретами и **не передаются аргументами CLI**:
  у Telegram Serverless нет отдельного secret-manager. Ключи опциональны; без
  них приложение работает в fallback-режиме. Ручное заполнение — только через
  официальный интерфейс платформы, если он доступен.
- `.env`, `.dev.vars`, `.tgcloud/credentials` не коммитятся и исключаются
  упаковщиком `scripts/package-safe.mjs`.
- Для гарантированного оригинала используйте Document или прямую загрузку из Mini App: Telegram Photo может быть оптимизировано Telegram до получения сервером.

Историческая граница одноразового backfill категорий шеринга — `SHARE_BACKFILL_INTRODUCED = "2026.11.14.27"`.

## Команды

```bash
npm ci
npm run build:static
npm test
node --test "tests/*.test.mjs"
python -m pytest -q tests
node --check tgcloud/lib/worker.js
python -m compileall -q duoplan scripts
python -m compileall .
```

Проверка HTTP-заголовков на staging:

```bash
STAGING_BASE_URL=https://<staging-host> npm run smoke:staging
```

Деплой и обслуживание — только через Telegram Serverless:

```bash
npx tgcloud status
npm run build:static
npx tgcloud push
npx tgcloud migrate --dry-run
npx tgcloud migrate
npx tgcloud run tasks/installTriggers '{}'
npx tgcloud run tasks/verifyTriggers '{}'
npx tgcloud run tasks/schemaHealth '{}'
```

Загрузка кода (`push`) и миграция схемы (`migrate`) — отдельные операции.
Порядок и проверки на каждом шаге описаны в
`docs/telegram-serverless-release.md`.

Порядок безопасного релиза, резервного копирования, проверки триггеров и отката — `docs/telegram-serverless-release.md`.

## Версия

Текущая версия задаётся в `tgcloud/lib/worker.js` (`APP_VERSION` и `DB_SCHEMA_VERSION`). Версия схемы и версия приложения на релизе совпадают.

текущая JSON-схема конверта — `3`. Экспорт данных поддерживает разделы: планы, кино, даты, дни рождения, места, поездки, дневник, цитаты, желания, копилки, группы кино, контакты, здоровье и Фло. Импорт фиксирует строки безопасными последовательными `run()` с отслеживанием фактически вставленных `rowid`; при ошибке удаляются только строки текущей операции. Заметки в экспорт не входят (личный контур).

### Python-бот

Локальный legacy-бот запускается из `duoplan/`. Схема создаётся через `SCHEMA_VERSION` в `duoplan/db/base.py`; текущее значение хранится в `PRAGMA user_version` и совпадает с `SCHEMA_VERSION` при миграции. В production используется только Telegram Serverless Mini App и обработчики.

## Миграции D1 (исторические)

В каталоге `migrations/` — 65 миграций D1, сохранённых для истории и переноса данных. Актуальная схема production — `tgcloud/schema.js`; на Telegram Serverless миграции D1 не применяются. Актуальный инструмент переноса D1 → Telegram Serverless — `scripts/build_tgcloud_snapshot_import.py`. Устаревший экспорт SQLite обратно в D1 удалён; Cloudflare-only `backup-d1.sh` перенесён в `scripts/migrations/historical/` и не является production-инструментом.

| Миграция | Что добавляет |
|---|---|
| `0001_initial` | историческая миграция D1 |
| `0002_pair_members_and_safety` | историческая миграция D1 |
| `0003_task_schedule` | историческая миграция D1 |
| `0004_dates_time` | историческая миграция D1 |
| `0005_user_gender` | историческая миграция D1 |
| `0006_daily_completions` | историческая миграция D1 |
| `0007_dates_private` | историческая миграция D1 |
| `0008_user_settings` | историческая миграция D1 |
| `0009_tasks_private` | историческая миграция D1 |
| `0010_wishes_done_at` | историческая миграция D1 |
| `0011_wishes_url` | историческая миграция D1 |
| `0012_memory_title` | историческая миграция D1 |
| `0013_monthly` | историческая миграция D1 |
| `0014_notification_log` | историческая миграция D1 |
| `0015_avatar_settings` | историческая миграция D1 |
| `0016_quotes_places_birthdays` | историческая миграция D1 |
| `0017_movies` | историческая миграция D1 |
| `0018_savings` | историческая миграция D1 |
| `0019_movies_unique` | историческая миграция D1 |
| `0020_movie_rating_source` | историческая миграция D1 |
| `0021_movie_rating_checked_at` | историческая миграция D1 |
| `0022_movie_ratings` | историческая миграция D1 |
| `0023_movie_details` | историческая миграция D1 |
| `0024_user_custom_name` | историческая миграция D1 |
| `0025_trips` | историческая миграция D1 |
| `0026_goals` | историческая миграция D1 |
| `0027_awaiting_return_and_closed_codes` | историческая миграция D1 |
| `0028_last_partner` | историческая миграция D1 |
| `0029_weekly_digest` | историческая миграция D1 |
| `0030_member_stats` | историческая миграция D1 |
| `0031_wishes_comment` | историческая миграция D1 |
| `0032_cycle_tracker` | историческая миграция D1 |
| `0033_cycle_logs` | историческая миграция D1 |
| `0034_cycle_mood` | историческая миграция D1 |
| `0035_cycle_known` | историческая миграция D1 |
| `0036_diary_split` | историческая миграция D1 |
| `0037_diary_details` | историческая миграция D1 |
| `0038_p2_measurements` | историческая миграция D1 |
| `0039_notify_diary` | историческая миграция D1 |
| `0040_cycle_period_end_unknown` | историческая миграция D1 |
| `0041_cycle_sex_count` | историческая миграция D1 |
| `0042_cycle_share_categories` | историческая миграция D1 |
| `0043_health_meds` | историческая миграция D1 |
| `0044_contacts` | историческая миграция D1 |
| `0045_show_cycle_calendar` | историческая миграция D1 |
| `0046_notification_actions` | историческая миграция D1 |
| `0047_movie_groups` | историческая миграция D1 |
| `0048_movie_resume` | историческая миграция D1 |
| `0049_random_picks` | историческая миграция D1 |
| `0051_private_wishes` | историческая миграция D1 |
| `0052_trip_savings` | историческая миграция D1 |
| `0053_dates_show_years` | историческая миграция D1 |
| `0054_notes` | личные заметки |
| `0055_notes_url` | ссылка личной заметки |
| `0056_cycle_period_overlap` | защита пересечений периодов Фло |
| `0057_photo_uploads` | временные части чанковой загрузки фото |
| `0058_photo_data_chunks` | бинарные части больших оригиналов фото |
| `0059_wishes_photo` | фотография желания и очистка её при удалении |
| `0060_photo_idempotency_limit` | идемпотентное завершение загрузки и лимит 5 фото (лимит снят миграцией 0061) |
| `0061_unlimited_photo_storage` | снятие продуктового лимита фото; удаление старого триггера |
| `0062_memory_attachments` | вложения воспоминаний: документы и видео |
| `0063_entity_tags` | теги планов, дат и воспоминаний |
| `0064_password_vault` | персональное E2E-хранилище паролей |
| `0065_tag_indexes` | индексы тегов и поиска по дневнику |
| `0066_documents` | персональные документы и вложения |
