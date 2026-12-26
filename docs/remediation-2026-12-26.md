# DuoPlan — отчёт об исправлениях (2026-12-26)

Выполнено по плану `duoplan-remediation-plan-2026-12-26.md` на основе
`docs/audit-2026-12-26-code-visual.md`. Production/staging не затрагивались;
миграции и `tgcloud push` не выполнялись.

## Среда проверки

- ОС: Windows (MINGW64_NT-10.0-26100)
- Node: `v24.21.0` (`C:\Program Files\nodejs\node.exe`), npm `10.9.9`
- Python: `3.13` в изолированном `.venv` (зависимости из `requirements.txt`)
- Базовый HEAD: `004637a8d2d6a46d5ed38ba2056b82000e167d5d`

## Исправлено по этапам

| Этап | Находка | Что сделано |
|---|---|---|
| 0 | baseline | Восстановлен очищенный внешним процессом `docs/` из снимка «Анализ»; зафиксированы версии, хеши ассетов, 1483/1484 `npm test` и 252 `pytest` |
| 1 | A-7 | `tgcloud/lib/triggers.js`: maintenance включается при отсутствии **или** устаревании любого триггера (и при уже включённом флаге); снимается только после повторной полной проверки всех определений; при ошибке установки/проверки флаг остаётся включённым, пишется структурированный лог; повторный запуск восстанавливает недостающий триггер |
| 1 | A-1 | `tgcloud/tasks/notificationTick.js`: `verifyTriggers()` в отдельном блоке; при ошибке зависимые от целостности БД уведомления **пропускаются** (fail closed), а независимые очистки выполняются в изолированных `try/catch`; добавлены correlation ID, статус каждой задачи и видимость `maintenance_triggers` |
| 1 | §4 | Три cleanup-операции (`rate_limits`, `telegram_action_tokens`, `telegram_notification_widgets`) разделены на независимые блоки |
| 2 | A-2 | `photoUploadCleanupExpired()` экспортирован из `worker.js`, возвращает счётчики, удаляет просроченные `photo_uploads`+`photo_upload_chunks` и сиротские чанки, вызывается cron (`{ rethrow: true }`), логирует метрику; `pairs_after_delete_cleanup` теперь удаляет временные загрузки удаляемой пары |
| 3 | A-4 | `savePhotoForMemory()` возвращает `photoId` только существующей записи (при проигрыше CAS — победителя, либо 0/null); `photoUploadMarkCompleted()` проверяет существование фото перед записью `result_photo_id`; `photoUploadCompletedResponse()` отдаёт явный `photo: null` если фото исчезло |
| 4 | A-3 | `decodeQueryComponent()` в `parseUrlString()` мягко отклоняет `URIError` → `parseUrlString` возвращает `null` → `wishUrl()` отдаёт `400 INVALID_URL` во всех точках входа; `actionTargetUrl()` не падает при неразборчивом внутреннем адресе |
| 5 | A-5 | Удалены `public/setup.html`, `setup.js`, `setup.css`; `dist/` пересобран без них; тесты проверяют отсутствие setup-ассетов |
| 6 | A-6 | `tests/test_static_build.test.mjs` использует `process.execPath` вместо `"node"`; на системном Windows Node 24 тест проходит (падение воспроизводилось только на встроенном Node 22 в песочнице) |
| 7 | B-1 | `.photo-viewer-top`, `.photo-viewer-close`, `.photo-viewer-bottom` приведены к формулам safe-area, уже используемым в `.top-glass-bar` / `.bottom-nav` / `.toast`; добавлен CSS-тест |
| 8 | B-3 | Введена `--danger: var(--cherry)` в обеих темах; убраны хардкод-fallback `#e05b5b`, `#d33`, `#4a7dff`; фокусные рамки Flo используют динамический `--berry`; добавлен CSS-тест |
| 8 | B-4 | В PD-PHOTOS-002 (`AGENTS.md`) добавлено уточнение, что 170×170 переопределено PD-PHOTOS-004 (42×42) |
| — | релиз | `APP_VERSION` и `DB_SCHEMA_VERSION` подняты до `2026.12.26.2`, обновлены `README.md`, `?v=` в HTML, `tests/asset-hashes.json`, `tests/asset-release.json`, `dist/` |

## Новые регрессионные тесты

- `tests/test_trigger_maintenance.test.mjs` (8): отсутствующий/устаревший триггер, сбой после DROP, сбой финальной проверки, восстановление флага, fail-closed API, пропуск уведомлений при сбое `verifyTriggers`, изоляция cleanup.
- `tests/test_photo_upload_cleanup.test.mjs` (3): очистка просроченных/сиротских чанков, `PHOTO_SCHEMA_PENDING`, каскад при удалении пары.
- `tests/test_photo_audit_fixes.test.mjs` (+3): `result_photo_id` при гонке замены фото желания, удаление победителя перед mark-completed, `400 INVALID_URL` на битом URL.
- `tests/test_wish_url.test.mjs` (+2): `%ZZ` / `%E0%A4%A` / одиночный `%`, корректный percent-encoding, unicode и `+`.
- `tests/test_headers_cache.test.mjs`, `tests/test_photo_ui.test.mjs`, `tests/test_tgcloud_triggers.test.mjs`: отсутствие setup-ассетов, safe-area фото-viewer, тематические токены, каскад загрузок пары.

## Результаты проверок

- `npm test` (Windows Node 24.21.0): **1503/1503 passed, 0 failed**
- `node --check` для всех изменённых JS: OK
- `node scripts/build-static.mjs`: OK, `dist/assets/app.911f3867f1f1.css`
- `.venv/Scripts/python.exe -m pytest -q tests`: **252 passed**
- `git status`: без секретов, `.env`, дампов и случайных generated-файлов

## Дополнительно проверено

- **Индексы A-2:** `photo_uploads.expires_at` покрыт `idx_photo_uploads_expires`;
  `photo_upload_chunks.upload_id` покрыт составным PK `(upload_id, chunk_index)`;
  отдельный индекс по `photo_uploads.pair_id` не добавлялся — таблица мала,
  изменение схемы ради него не требуется.
- **Контраст B-3:** `--danger` (`--cherry`) на `--surface`/`--bg`: светлая тема
  7.13 / 6.55, тёмная 5.46 / 6.07 (было `#d33` на тёмной поверхности 1.16).
  Фокус `--berry` по всем пяти палитрам и обеим темам — минимум 4.60:1.

## Осталось / требует отдельных действий

1. **B-2 (намеренно не изменялось):** общая модель нижних отступов в `app.css` требует измерения фактических `--tg-safe-area-inset-bottom` / `--tg-content-safe-area-inset-bottom` / `env(safe-area-inset-bottom)` в реальных Telegram iOS/Android/Desktop; заменять сумму на `max()` без измерений запрещает план.
2. **B-1 (визуальная верификация):** CSS согласован с остальным интерфейсом, но ручной прогон в реальном Telegram WebView (iOS/Android/Desktop, fullscreen/выход из fullscreen, поворот экрана, отклонённый `requestFullscreen()`) не выполнялся.
3. **A-6 (Ubuntu CI):** тест проверен на Windows Node 24.21.0 и Node 22.23.4; прогон на Ubuntu CI не выполнялся (нужен push/PR).
4. **Production:** требуются отдельное разрешение, резервная копия и процедура `docs/telegram-serverless-release.md` — `push` → `migrate --dry-run` → `migrate` → `installTriggers` (переустановка изменённого `pairs_after_delete_cleanup`) → `verifyTriggers` → `schemaHealth`, а также мониторинг `maintenance_triggers` и метрики `photo_upload_cleanup`.

---

## Мега-аудит 2026-12-26 (второй проход)

Версия: `APP_VERSION` = `DB_SCHEMA_VERSION` = `2026.12.26.20`. Production/staging
не затрагивались; `tgcloud push`/`migrate`/`installTriggers` не выполнялись.

| Пункт | Статус | Что сделано |
|---|---|---|
| P0-1 | deferred | Рабочая копия/прод-лаг проверяется только владельцем по `docs/telegram-serverless-release.md`; локально — зелёные тесты и пересобранный `dist/`. |
| P0-2 | fixed | Аудит `ctx.waitUntil`: осталось 2 fallback-ветки, обе после `sdkTasks.enqueue`. Правило добавлено в `AGENTS.md` (PD-TGCLOUD-001). Регрессия: `tests/test_mega_audit_2026_12_26.test.mjs` (state без `ctx` ставит `refreshMovieRatings` в очередь). |
| P1-1 | частично | `render()` сохраняет/восстанавливает прокрутку; debug-метрика `[metric] render_ms` (`?debug` или `localStorage.duoplan_debug=1`). Точечные partial-обновления и VDOM — deferred. |
| P1-2 | fixed | `deepEqual` больше не сортирует ключи (`Object.keys().sort()` убран), проверка `hasOwnProperty`. |
| P1-3 | частично | Убран дублирующий `/api/state` в `initApp` (1 state на старте). Lazy-загрузка Flo/Health/Contacts/кино-групп — deferred: существующие тесты прямо требуют предзагрузку до первого `render()`. |
| P1-4 | fixed | Прогресс загрузки фото в % и МБ; кнопка «Отменить загрузку» (`POST /api/photos/upload/cancel`, остановка цикла чанков, сброс `upload_id`); понятные тексты для `PHOTO_SCHEMA_PENDING`/429 уже в `API_ERROR_HINTS`. |
| P1-5 | fixed | Чанки загрузок идут в bucket `photo:<tg_id>` (1200/мин), общий `u:` не расходуют. Клиент: 429 → sticky-тост с backoff 45с, без спама повторов. |
| P1-6 | fixed | В «Контактах» кнопка «Добавить контакт» получает `is-disabled` и пояснение при отсутствии партнёра. |
| P1-7 | частично | Flo/Health/Contacts/Vault уже имели failed+retry; добавлен retry-баннер загрузки архива календаря. Единый helper пустых карточек — deferred. |
| P1-8 | deferred | Разбиение `worker.js`/`app.js` на модули — отдельный эпик. |
| P2-1 | fixed | 7 пустых rollback-catch в `worker.js` логируют `[metric] rollback_failed` с операцией и id. |
| P2-3 | verified | Экспорт не включает байты фото (только `photo_id`); политика размера не требуется. |
| P2-4 | fixed | При включении maintenance пишется `maintenance_triggers_since`; cron логирует `[metric] maintenance_flag_age` и `stale` >30 мин. |
| P2-5 | verified | Схема не менялась (43 таблицы); `schemaHealth`/snapshot import без расхождений. |
| Этап 6 UI polish | частично | Календарь: баннер «Не все события загружены · Повторить». Home-скелетон, Flo-черновик, скрытие save-кнопки по capability — deferred (кнопка имеет download-fallback, скрывать нечего). |
| Тесты | fixed | +7 регрессий в `tests/test_mega_audit_2026_12_26.test.mjs`; обновлены ожидания `initApp` (1 state), фикстура контактов (`user_b`), regex тоста. |
| Релиз | fixed | `?v=` в HTML, `dist/`, `tests/asset-hashes.json`, `tests/asset-release.json`, `README.md`. |

### Результаты проверок

- `npm test`: **1529/1529 passed**
- `.venv/Scripts/python.exe -m pytest -q tests`: **252 passed**
- `npm run build:static`: OK
- Прод не трогали; перед релизом — `push` → `migrate --dry-run` → `migrate` → `installTriggers` → `verifyTriggers` → `schemaHealth` (см. `docs/telegram-serverless-release.md`).
