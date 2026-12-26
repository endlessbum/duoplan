// Mini App photo UI: original upload/download controls.
import { test } from "node:test";
import { ok } from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const read = (rel) => readFileSync(join(root, rel), "utf8");

test("photo UI: upload, preview and original download", () => {
  const app = read("public/app.js");
  ok(app.includes("photoBlockInnerHtml") && app.includes("uploadMemoryPhoto"), "нет блока фото");
  ok(app.includes('request("/api/photos"'), "нет загрузки оригинала");
  ok(app.includes("hydrateMemoryPhoto") && app.includes("openPhotoViewer") && app.includes("savePhotoEntryToDevice"), "нет показа/скачивания оригинала");
  ok(app.includes("memory-photo"), "нет контейнера фото в записи");
  ok(app.includes("/api/photos/upload/init") && app.includes("/api/photos/upload/chunk") && app.includes("/api/photos/upload/finish"), "нет чанковой загрузки фото");
  ok(app.includes("Повторить загрузку фото") && app.includes("retry-upload"), "нет кнопки повтора загрузки фото");
  ok(app.includes("createdMemoryId"), "клиент не запоминает memory_id для повтора без дубля");
});

function photoBlockSource(app) {
  const start = app.indexOf("function photoBlockInnerHtml");
  const end = app.indexOf("function renderPhotoBlock", start);
  ok(start > -1 && end > start, "photoBlockInnerHtml не найден");
  return app.slice(start, end);
}

function functionSource(app, name) {
  const start = app.indexOf(`function ${name}(`);
  ok(start > -1, `функция ${name} не найдена`);
  const next = app.indexOf("\n  async function ", start + 10);
  const next2 = app.indexOf("\n  function ", start + 10);
  const ends = [next, next2].filter((value) => value > start);
  return app.slice(start, ends.length ? Math.min(...ends) : start + 4000);
}

test("photo UI: failed upload progress is cleared and error is not repeated in the photo block", () => {
  const app = read("public/app.js");
  const block = photoBlockSource(app);
  ok(block.includes('data-photo-action="retry-upload"'), "кнопка повтора удалена");
  ok(!block.includes("Фото не загрузилось"), "ошибка осталась в верхней строке блока фото");
  ok(!block.includes('photo-status${st.uploadFailed ? " is-error"'), "статус этапа всё ещё красится как ошибка");
  ok(block.includes('<p class="photo-status" data-photo-status aria-live="polite"></p>'), "верхняя строка должна быть пустой после ошибки");
});

test("photo UI: one error state is shown only by the existing dialog error block", () => {
  const app = read("public/app.js");
  const mark = functionSource(app, "markPhotoUploadFailed");
  ok(mark.includes("ctx.photo.uploadStage = \"\""), "после ошибки этап не очищается");
  ok(mark.includes("ctx.photo.uploadError = apiErrorMessage(error)"), "единое состояние ошибки не сохраняется");
  ok(mark.includes("photoStatus(\"\")"), "верхняя строка прогресса не очищается");
  ok(!mark.includes("photoStatus(message") && !mark.includes("showToast"), "markPhotoUploadFailed дублирует ошибку");
  ok(!mark.includes("showDialogError"), "ошибку должен показывать один вызывающий обработчик");
});

test("photo UI: chunk errors use percent progress and the same single error path", () => {
  const app = read("public/app.js");
  const upload = functionSource(app, "uploadPhotoItem");
  ok(upload.includes("Загрузка фотографии… ${value}%"), "прогресс загрузки должен быть в процентах");
  ok(!upload.includes("Передача части") && !upload.includes("Передача частей"), "старый прогресс частями остался");
  ok(upload.includes("const chunkProblem = validPhotoBase64(chunkData, expectedLength)"), "клиент не проверяет длину и алфавит части");
  ok(upload.includes("error.uploadStage = `Загрузка фотографии…"), "ошибка части не сохраняет этап для нижнего поля");
  ok(!upload.includes("showToast") && !upload.includes("showDialogError"), "uploadPhotoItem показывает ошибку самостоятельно");
});

test("photo UI: request code is appended once and retry clears the old error", () => {
  const app = read("public/app.js");
  ok(app.includes('if (parameters.requestId && !message.includes("Код запроса:")) message += ` Код запроса: ${parameters.requestId}`;'), "request ID не добавляется к ошибке");
  const retry = functionSource(app, "retryPhotoUpload");
  ok(retry.includes("hideDialogError();"), "повтор не очищает старую ошибку");
  ok(retry.includes("showDialogError(error);"), "ошибка повтора не попадает в нижнее поле");
  ok(retry.includes("hideDialogError();") && retry.indexOf("hideDialogError();") < retry.indexOf("try {"), "старая ошибка не скрывается до старта повтора");
});

test("photo UI: successful upload clears error state and preserves the dialog error design", () => {
  const app = read("public/app.js");
  const retry = functionSource(app, "retryPhotoUpload");
  ok(retry.includes("ctx.photo.uploadError = \"\""), "успешный повтор не очищает ошибку");
  ok(retry.includes("hideDialogError();"), "успешный повтор не скрывает нижний блок");
  const dialog = app.slice(app.indexOf('dialogForm.addEventListener("submit"'), app.indexOf('// Ошибка сабмита гаснет'));
  ok(dialog.includes("hideDialogError();") && dialog.includes("showDialogError(error);"), "сабмит не использует единый нижний блок ошибки");
  ok(!dialog.includes("showToast("), "ошибка формы дублируется тостом");
  ok(app.includes("dialogError.textContent = apiErrorMessage(error);"), "существующее нижнее поле изменено");
});

test("photo UI: BLOB save and memory-link failures flow through the same error handler", () => {
  const app = read("public/app.js");
  const memories = app.slice(app.indexOf('} else if (type === "memories") {'));
  ok(memories.includes("markPhotoUploadFailed(ctx, error);"), "ошибка сохранения/привязки не помечается в блоке фото");
  ok(memories.includes("throw error;"), "ошибка сохранения/привязки теряется");
  ok(memories.indexOf("markPhotoUploadFailed(ctx, error);") < memories.indexOf("throw error;"), "ошибка должна уйти в общий обработчик последней");
});

test("photo UI: base64 validation covers length, alphabet and padding before sending", () => {
  const app = read("public/app.js");
  ok(app.includes("function validPhotoBase64(value, expectedLength)"), "нет клиентской проверки Base64");
  ok(app.includes("data.length % 4 !== 0"), "не проверяется кратность четырём");
  ok(app.includes("/^[A-Za-z0-9+/]*={0,2}$/"), "не проверяется алфавит и padding");
  ok(app.includes("Math.ceil(size / 3) * 4"), "не проверяется ожидаемая длина всего Base64");
  ok(app.includes("item.file.slice(start, end)") && app.includes("validPhotoBase64(chunkData, expectedLength)"), "границы частей не проверяются явно");
});

test("photo UI: request code is appended only when the server message has none", () => {
  const app = read("public/app.js");
  ok(app.includes('if (parameters.requestId && !message.includes("Код запроса:"))'), "Serverless-ошибка может продублировать код запроса");
  ok(app.includes('if (payload.requestId && !message.includes("Код запроса:"))'), "fetch-ошибка может продублировать код запроса");
});

test("photo UI: retry button has its own top spacing", () => {
  const app = read("public/app.js");
  const css = read("public/app.css");
  ok(app.includes('class="secondary full photo-retry"'), "у кнопки повтора нет отдельного класса");
  ok(css.includes(".photo-retry { margin-top: 10px; }"), "у кнопки повтора нет отступа сверху");
});

test("photo view: original is fetched in small chunks, verified and shown via Blob URL", () => {
  const app = read("public/app.js");
  const hydrate = functionSource(app, "hydrateMemoryPhoto");
  ok(hydrate.includes('request(`/api/photos/${photoId}`)'), "нет запроса метаданных");
  ok(hydrate.includes('request(`/api/photos/${photoId}/chunk?offset=${job.offset}&length=${job.expected}`)'), "нет запроса бинарной части");
  ok(hydrate.includes("progress(`${Math.round((batchStart / totalChunks) * 100)}%`);"), "нет прогресса скачивания в процентах");
  ok(hydrate.includes("crypto.subtle.digest(\"SHA-256\", assembled)"), "нет проверки SHA-256");
  ok(app.includes("URL.createObjectURL(entry.blob)"), "оригинал не создаётся как Blob URL");
  ok(app.includes("URL.revokeObjectURL(url)"), "Blob URL не освобождается");
  ok(hydrate.includes("data-photo-download-retry"), "нет повторной попытки получения");
  const render = functionSource(app, "renderMemoryPhoto");
  ok(!render.includes("data-save-photo") && !render.includes("Сохранить в галерею"), "в плитке воспоминания осталась inline-кнопка сохранения");
  ok(app.includes("savePhotoEntryToDevice") && app.includes("navigator.share"), "сохранение в галерею не использует системный лист");
  ok(!render.includes("photoSizeLabel") && !render.includes("Фотография загружена"), "метаданные или статус остались под фото");
  ok(!hydrate.includes("data:${meta.mime_type};base64"), "старый Data URL-путь остался");
});

test("photo view: incomplete or corrupted download never renders an image", () => {
  const app = read("public/app.js");
  const hydrate = functionSource(app, "hydrateMemoryPhoto");
  ok(hydrate.includes("Получена часть фотографии с неверным смещением"), "не проверяется offset части");
  ok(hydrate.includes("Получена часть фотографии неверного размера"), "не проверяется длина части");
  ok(hydrate.includes("Фотография загружена не полностью"), "не проверяется полнота файла");
  ok(hydrate.includes("Контрольная сумма фотографии не совпала"), "не проверяется SHA-256");
  const verifyAt = hydrate.indexOf("Контрольная сумма фотографии не совпала");
  const renderAt = hydrate.indexOf("renderMemoryPhoto(container, photoId, entry)");
  ok(verifyAt > -1 && renderAt > verifyAt, "изображение может появиться до проверки SHA-256");
  const render = functionSource(app, "renderMemoryPhoto");
  ok(render.includes("memory-photo-img"), "изображение должно строиться только в renderMemoryPhoto");
});

test("photo view: loaded original is cached for the app session and cache is bounded", () => {
  const app = read("public/app.js");
  ok(app.includes("const memoryPhotoCache = new Map()"), "нет кэша фотографий на сессию");
  ok(app.includes("MEMORY_PHOTO_CACHE_MAX_ENTRIES = 24") && app.includes("MEMORY_PHOTO_CACHE_MAX_BYTES = 48 * 1024 * 1024"), "кэш не ограничен для мобильного WebView");
  const hydrate = functionSource(app, "hydrateMemoryPhoto");
  ok(hydrate.includes("memoryPhotoCache.get(Number(photoId))"), "повторное открытие не проверяет кэш");
  ok(hydrate.includes("cacheMemoryPhoto(photoId, meta, blob)"), "загруженный оригинал не кладётся в кэш");
  ok(app.includes("dropCachedPhoto(Number(p.photoId))"), "замена фото не очищает старый кэш");
});

test("photo view: memory gallery renders after title/body in one container with compact tiles", () => {
  const app = read("public/app.js");
  const start = app.indexOf('action === "open-memory"');
  const block = app.slice(start, app.indexOf('} else if (action === "open-note")', start));
  const titleAt = block.indexOf("memory-view-title");
  const bodyAt = block.indexOf("memory-view-body");
  const galleryAt = block.indexOf("data-memory-gallery");
  ok(titleAt > -1 && bodyAt > -1 && galleryAt > -1, "структура просмотра записи не найдена");
  ok(titleAt < bodyAt && bodyAt < galleryAt, "галерея должна идти после названия и описания");
  ok(block.includes("/attachments?limit=24"), "галерея должна брать cursor-манифест вложений");
  const gallery = functionSource(app, "memoryGalleryHtml");
  ok(gallery.includes("memory-photo-gallery") && gallery.includes("memory-photo-grid"), "нет общего контейнера галереи");
  ok(gallery.includes('data-memory-photo="${Number(entry.id)}"'), "плитки не получают ID фотографии");
  ok(block.includes("hydrateMemoryPhoto(container, photoId, {") && block.includes("gallery: true"), "галерея не передаёт режим плитки при гидратации");
  ok(gallery.includes("attachmentFileRowHtml") && app.includes("data-attachment-download"), "вложения-файлы не выводятся");
  ok(!block.includes("data-save-photo") && !block.includes("data-save-fallback") && !block.includes("photo-download"), "в галерее осталось inline-сохранение");
  const render = functionSource(app, "renderMemoryPhoto");
  ok(render.includes("memory-photo-open") && render.includes("memory-photo-img"), "плитка не строится в renderMemoryPhoto");
  ok(render.includes("openPhotoViewer(ids, index, entry)"), "плитка не открывает выбранное фото с полным списком");
  ok(!render.includes("Сохранить в галерею") && !render.includes("data-save-photo") && !render.includes("memory-photo-meta"), "в плитке осталась кнопка или метаданные сохранения");
});

test("photo view: saving exists only in fullscreen viewer and targets the current photo", () => {
  const app = read("public/app.js");
  const viewer = functionSource(app, "ensurePhotoViewerEl");
  ok(viewer.includes("data-viewer-save"), "в просмотрщике нет кнопки сохранения");
  ok(viewer.includes("photoViewerState?.entry") && viewer.includes("savePhotoEntryToDevice"), "кнопка просмотрщика сохраняет не текущее фото");
  ok(viewer.includes("disabled"), "кнопка сохранения должна быть неактивна до загрузки фото");
  const saveLabels = [...app.matchAll(/Сохранить в галерею/g)].length;
  ok(saveLabels === 1, `кнопка сохранения должна быть ровно одна, найдено ${saveLabels}`);
  ok(!app.includes("data-save-photo") && !app.includes("data-save-fallback"), "остались inline-кнопки сохранения");
});

test("photo view: gallery fallback and download errors keep retry but never inline save", () => {
  const app = read("public/app.js");
  const fallback = functionSource(app, "showPhotoDisplayFallback");
  const openStart = fallback.indexOf("options.onOpen");
  ok(openStart > -1, "fallback плитки не открывает просмотрщик");
  const openBranch = fallback.slice(openStart, fallback.indexOf("if (compact)", openStart));
  ok(openBranch.includes("memory-photo-open") && !openBranch.includes("savePhotoEntryToDevice"), "fallback плитки не должен сохранять файл");
  ok(fallback.includes("compact") && fallback.includes("savePhotoEntryToDevice(entry)"), "compact-fallback для фото желаний сломан");
  ok(!fallback.includes("data-save-fallback"), "устаревшая кнопка fallback-сохранения осталась");
  const render = functionSource(app, "renderMemoryPhoto");
  ok(render.includes("onOpen: open"), "плитка не передаёт действие открытия в fallback");
  const hydrate = functionSource(app, "hydrateMemoryPhoto");
  ok(hydrate.includes("options.gallery") && hydrate.includes('class="secondary photo-retry"') && hydrate.includes("data-photo-download-retry"), "в плитке нет действия повторной загрузки");
  ok(hydrate.includes('data-photo-download-retry="${Number(photoId)}"') && hydrate.includes("hydrateMemoryPhoto(container, photoId, options)"), "повтор загрузки в плитке не работает");
});

test("photo view: gallery grid CSS is compact, themed and crops previews only", () => {
  const css = read("public/app.css");
  const grid = css.match(/\.memory-photo-grid\s*\{[^}]*\}/)?.[0] || "";
  const open = css.match(/\.memory-photo-open\s*\{[^}]*\}/)?.[0] || "";
  const img = css.match(/\.memory-photo-img\s*\{[^}]*\}/)?.[0] || "";
  ok(grid.includes("display: grid") && grid.includes("repeat(2, minmax(0, 1fr))"), "сетка галереи не двухколоночная");
  ok(open.includes("aspect-ratio: 4 / 3"), "плитки не единой геометрии");
  ok(open.includes("var(--surface-2)") && open.includes("var(--line)"), "плитки не используют токены темы");
  ok(img.includes("object-fit: cover") && img.includes("object-position: center"), "превью плитки не кадрируется");
  ok(!css.includes(".memory-photo-meta"), "устаревшие стили подписи сохранения остались");
  ok(!css.includes("max-width: 100%; height: auto; border-radius: 14px"), "старый полноширинный список фото остался");
  const viewerImg = css.match(/\.photo-viewer-img\s*\{[^}]*\}/)?.[0] || "";
  ok(viewerImg.includes("object-fit: contain"), "полноэкранное фото должно оставаться целым");
});

test("photo transfer: upload and download use limited parallelism", () => {
  const app = read("public/app.js");
  const upload = functionSource(app, "uploadPhotoItem");
  const hydrate = functionSource(app, "hydrateMemoryPhoto");
  ok(upload.includes("const uploadParallel = 8") && upload.includes("Promise.all(jobs.map"), "загрузка частей не распараллелена");
  ok(hydrate.includes("const downloadParallel = 8") && hydrate.includes("Promise.all(jobs.map"), "получение частей не распараллелено");
});

test("photo UI: memory has no product quota on count or size, percent progress and gallery save", () => {
  const app = read("public/app.js");
  const css = read("public/app.css");
  ok(app.includes('createPhotoContext({ entityType: "memory" })'), "контекст памяти должен создаваться без лимита фото");
  ok(!app.includes("maxPhotos") && !app.includes("PHOTO_MAX_BYTES"), "в клиенте не должно оставаться продуктовых квот");
  ok(app.includes('multiple ? " multiple" : ""'), "выбор нескольких файлов не включён");
  ok(app.includes('data-photo-action="remove-existing"'), "нельзя удалить существующее фото");
  ok(app.includes("Загрузка фотографии… ${value}%"), "загрузка не показывает проценты");
  ok(app.includes("progress(`${Math.round((batchStart / totalChunks) * 100)}%`);"), "скачивание не показывает проценты");
  ok(app.includes("MEMORY_PHOTO_CACHE_MAX_ENTRIES = 24") && app.includes("MEMORY_PHOTO_CACHE_MAX_BYTES = 48 * 1024 * 1024"), "временный кэш должен быть ограничен разумным объёмом");
  ok(app.includes("savePhotoEntryToDevice") && app.includes("navigator.canShare?.({ files: [file] })"), "сохранение в галерею не использует файловый share");
  ok(app.includes('multiple'), "нет множественного выбора");
  ok(css.includes(".photo-preview-item"), "нет стилей списка выбранных фото");
});

test("G-1: memory cache owns no object URL, so eviction cannot revoke visible photos", () => {
  const app = read("public/app.js");
  const drop = functionSource(app, "dropCachedPhoto");
  const cache = functionSource(app, "cacheMemoryPhoto");
  ok(!drop.includes("revokeObjectURL") && !drop.includes("entry.url"), "вытеснение кэша не должно отзывать URL видимых элементов");
  ok(!cache.includes("createObjectURL") && !cache.includes("url:"), "кэш не должен хранить общий object URL");
  ok(app.includes("const src = entry.url || trackPhotoObjectUrl(container, URL.createObjectURL(entry.blob)"), "каждый потребитель создаёт собственный URL");
  ok(app.includes("revokeContainerPhotoUrl(container)") && app.includes("revokePhotoUrlsWithin(dialogFields)"), "URL освобождаются вместе с DOM-владельцем");
});

test("photo UI: gallery hydrates tiles lazily and uploads chunks from file slices", () => {
  const app = read("public/app.js");
  const start = app.indexOf('action === "open-memory"');
  const block = app.slice(start, app.indexOf('} else if (action === "open-note")', start));
  ok(block.includes("hydratePhotoWhenVisible(container, () => hydrateMemoryPhoto(container, photoId, {"), "плитки галереи должны грузиться лениво");
  const upload = functionSource(app, "uploadPhotoItem");
  ok(upload.includes("await readFileAsBase64(item.file.slice(start, end))"), "чанки должны читаться из среза файла, а не из общей base64-строки");
  ok(upload.includes("PHOTO_DIRECT_BASE64_LIMIT") && upload.includes("PHOTO_DIRECT_BASE64_SAFE_LIMIT"), "прямой путь остаётся только для малого payload");
});

test("photo view: full-screen viewer centers the photo, swipes both ways and closes on Back/left edge", () => {
  const app = read("public/app.js");
  const css = read("public/app.css");
  ok(app.includes("function openPhotoViewer") && app.includes("function closePhotoViewer"), "нет полноэкранного просмотра фото");
  ok(app.includes("photoViewerState.index - 1") && app.includes("photoViewerState.index + 1"), "свайпы не листают фото в обе стороны");
  ok(app.includes("touchstart") && app.includes("touchend") && app.includes("Math.abs(dx) < 50"), "нет обработки свайпа");
  ok(app.includes("fromEdge") && app.includes("closePhotoViewer();"), "свайп от левого края не закрывает просмотр");
  const back = app.slice(app.indexOf("function goBack()"), app.indexOf("// ------------------------------------------------------------------", app.indexOf("function goBack()")));
  ok(back.indexOf("if (photoViewerState)") > -1 && back.indexOf("closePhotoViewer();") > -1, "кнопка «Назад» не закрывает просмотр фото");
  ok(back.indexOf("if (photoViewerState)") < back.indexOf("if (dialog?.open)"), "«Назад» должен сначала закрывать просмотр, а не окно");
  const sync = app.slice(app.indexOf("function syncTopControls()"), app.indexOf("function goBack()"));
  ok(sync.includes("viewerOpen") && sync.includes("tg.BackButton.show()"), "системная кнопка «Назад» не показана в просмотре");
  ok(css.includes(".photo-viewer {") && css.includes("position: fixed") && css.includes("inset: 0"), "просмотр не перекрывает экран");
  ok(css.includes(".photo-viewer-stage") && css.includes("align-items: center") && css.includes("justify-content: center"), "фото не центрируется");
  ok(css.includes(".photo-viewer-img") && css.includes("object-fit: contain"), "фото должно вписываться целиком без обрезки");
});

test("photo previews: wish square is 4x smaller and memory stack hints at extra photos", () => {
  const app = read("public/app.js");
  const css = read("public/app.css");
  ok(css.includes(".wish-photo { width: 42px; height: 42px; flex: 0 0 42px;"), "квадрат желания не уменьшен в 4 раза");
  ok(css.includes("--photo-stack-size: 42px") && css.includes(".memory-photo-stack__layer"), "нет стопки-заглушки у превью воспоминания");
  const memory = app.slice(app.indexOf("function memoryItem("), app.indexOf("function wishItem("));
  ok(memory.includes("memory-photo-stack") && memory.includes("memory-photo-stack__layer"), "превью воспоминания не рисует заглушки");
  ok(memory.includes("data-memory-preview-photo") && app.includes("hydrateMemoryPreviews"), "первое фото воспоминания не гидратируется");
  ok(app.includes('data-action="open-photo-viewer"') && app.includes("data-photo-ids"), "превью не открывает полноэкранный просмотр");
});

test("B-1: fullscreen photo viewer uses Telegram safe-area insets consistently with the app shell", () => {
  const css = read("public/app.css");
  const top = css.match(/\.photo-viewer-top\s*\{[^}]*\}/)?.[0] || "";
  const close = css.match(/\.photo-viewer-close\s*\{[^}]*\}/)?.[0] || "";
  const bottom = css.match(/\.photo-viewer-bottom\s*\{[^}]*\}/)?.[0] || "";
  ok(top.includes("--tg-content-safe-area-inset-top") && top.includes("env(safe-area-inset-top"),
    "верхняя зона просмотра не учитывает content safe area Telegram");
  ok(close.includes("--tg-content-safe-area-inset-top") && close.includes("env(safe-area-inset-top"),
    "кнопка закрытия не учитывает content safe area Telegram");
  ok(bottom.includes("--tg-safe-area-inset-bottom") && bottom.includes("--tg-content-safe-area-inset-bottom") && bottom.includes("env(safe-area-inset-bottom, 0px)"),
    "нижняя панель просмотра не совпадает с формулой нижней навигации");
});

test("B-3: error and focus states use theme-aware CSS tokens", () => {
  const css = read("public/app.css");
  const light = css.match(/:root \{([\s\S]*?)\n\}/)?.[1] || "";
  const dark = css.match(/:root\[data-theme="dark"\] \{([\s\S]*?)\n\}/)?.[1] || "";
  ok(light.includes("--danger: var(--cherry)") && dark.includes("--danger: var(--cherry)"),
    "--danger должен быть определён в обеих темах через --cherry");
  ok(!css.includes("var(--danger,"), "остался хардкод-fallback для --danger");
  ok(!css.includes("var(--accent, #4a7dff)"), "фокусные рамки не привязаны к акценту приложения");
  ok(css.includes(".photo-status.is-error { color: var(--danger);"));
  ok(css.includes('.contact-phone-row input[data-invalid="1"] { border-color: var(--danger);'));
  ok(css.includes("outline: 2px solid var(--berry);"));
});
