// Client-side photo lifecycle: Blob URL ownership, LRU cache bounds, format
// validation and privacy-dependent UI copy.
import { test } from "node:test";
import { equal, ok } from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const source = readFileSync(join(root, "public/app.js"), "utf8");

function extractBraced(name) {
  const start = source.indexOf(`function ${name}(`);
  ok(start > -1, `функция ${name} не найдена`);
  let depth = 0;
  for (let i = source.indexOf("{", start); i < source.length; i += 1) {
    if (source[i] === "{") depth += 1;
    else if (source[i] === "}") {
      depth -= 1;
      if (depth === 0) return source.slice(start, i + 1);
    }
  }
  throw new Error(`unclosed ${name}`);
}

function extractLine(prefix) {
  const start = source.indexOf(prefix);
  ok(start > -1, `${prefix} не найдено`);
  return source.slice(start, source.indexOf("\n", start));
}

function buildUrlRegistry() {
  const revoked = [];
  const makeContainer = (name) => ({ name, __photoObjectUrl: "", children: [], contains(node) { return node === this || this.children.includes(node); } });
  const factory = new Function("URL", `
    const activePhotoObjectUrls = new Set();
    const wishPhotoObjectUrls = new Set();
    const photoObjectUrlOwners = new Map();
    ${extractBraced("trackPhotoObjectUrl")}
    ${extractBraced("revokePhotoObjectUrl")}
    ${extractBraced("revokeContainerPhotoUrl")}
    ${extractBraced("revokePhotoUrlsWithin")}
    return { activePhotoObjectUrls, wishPhotoObjectUrls, photoObjectUrlOwners, trackPhotoObjectUrl, revokePhotoObjectUrl, revokeContainerPhotoUrl, revokePhotoUrlsWithin };
  `);
  return { registry: factory({ revokeObjectURL: (url) => revoked.push(url) }), makeContainer, revoked };
}

test("Blob URL lifecycle: closing a dialog keeps background preview URLs alive", () => {
  const { registry, makeContainer, revoked } = buildUrlRegistry();
  const background = makeContainer("background-preview");
  const dialogRoot = makeContainer("dialog");
  const dialogPhoto = makeContainer("dialog-photo");
  dialogRoot.children.push(dialogPhoto);
  registry.trackPhotoObjectUrl(background, "blob:background", registry.activePhotoObjectUrls);
  registry.trackPhotoObjectUrl(dialogPhoto, "blob:dialog", registry.activePhotoObjectUrls);
  registry.revokePhotoUrlsWithin(dialogRoot);
  equal(background.__photoObjectUrl, "blob:background");
  equal(registry.activePhotoObjectUrls.has("blob:background"), true);
  equal(dialogPhoto.__photoObjectUrl, "");
  equal(registry.activePhotoObjectUrls.has("blob:dialog"), false);
  equal(revoked.join(","), "blob:dialog");
});

test("Blob URL lifecycle: replacing an image revokes only the previous URL", () => {
  const { registry, makeContainer, revoked } = buildUrlRegistry();
  const background = makeContainer("background");
  const target = makeContainer("target");
  registry.trackPhotoObjectUrl(background, "blob:keep", registry.activePhotoObjectUrls);
  registry.trackPhotoObjectUrl(target, "blob:first", registry.wishPhotoObjectUrls);
  registry.revokeContainerPhotoUrl(target);
  registry.trackPhotoObjectUrl(target, "blob:second", registry.wishPhotoObjectUrls);
  equal(revoked.join(","), "blob:first");
  equal(target.__photoObjectUrl, "blob:second");
  equal(registry.activePhotoObjectUrls.has("blob:keep"), true);
  equal(registry.wishPhotoObjectUrls.has("blob:second"), true);
  equal(registry.wishPhotoObjectUrls.has("blob:first"), false);
});

test("Blob URL lifecycle: app re-render revokes page URLs but not dialog-owned URLs", () => {
  const { registry, makeContainer, revoked } = buildUrlRegistry();
  const appRoot = makeContainer("app");
  const pagePreview = makeContainer("page");
  appRoot.children.push(pagePreview);
  const dialogPhoto = { __photoObjectUrl: "", contains() { return false; } };
  registry.trackPhotoObjectUrl(pagePreview, "blob:page", registry.activePhotoObjectUrls);
  registry.trackPhotoObjectUrl(dialogPhoto, "blob:dialog", registry.activePhotoObjectUrls);
  registry.revokePhotoUrlsWithin(appRoot);
  equal(revoked.join(","), "blob:page");
  equal(dialogPhoto.__photoObjectUrl, "blob:dialog");
});

function buildCache() {
  const factory = new Function(`
    ${extractLine("const memoryPhotoCache = new Map();")}
    ${extractLine("const MEMORY_PHOTO_CACHE_MAX_ENTRIES = 24;")}
    ${extractLine("const MEMORY_PHOTO_CACHE_MAX_BYTES = 48 * 1024 * 1024;")}
    ${extractBraced("dropCachedPhoto")}
    ${extractBraced("cacheMemoryPhoto")}
    return { memoryPhotoCache, cacheMemoryPhoto, MEMORY_PHOTO_CACHE_MAX_ENTRIES, MEMORY_PHOTO_CACHE_MAX_BYTES };
  `);
  return factory();
}

test("photo cache: entry cap evicts the oldest item", () => {
  const cache = buildCache();
  for (let i = 1; i <= cache.MEMORY_PHOTO_CACHE_MAX_ENTRIES + 1; i += 1) {
    cache.cacheMemoryPhoto(i, { filename: `${i}.jpg`, mime_type: "image/jpeg", size: 100, sha256: "a" }, { size: 100 });
  }
  equal(cache.memoryPhotoCache.size, cache.MEMORY_PHOTO_CACHE_MAX_ENTRIES);
  equal(cache.memoryPhotoCache.has(1), false);
  equal(cache.memoryPhotoCache.has(cache.MEMORY_PHOTO_CACHE_MAX_ENTRIES + 1), true);
});

test("photo cache: byte cap evicts large originals instead of growing to 640 MB", () => {
  const cache = buildCache();
  const size = 30 * 1024 * 1024;
  cache.cacheMemoryPhoto(1, { filename: "big-1.jpg", mime_type: "image/jpeg", size, sha256: "a" }, { size });
  cache.cacheMemoryPhoto(2, { filename: "big-2.jpg", mime_type: "image/jpeg", size, sha256: "b" }, { size });
  equal(cache.memoryPhotoCache.size, 1);
  equal(cache.memoryPhotoCache.has(1), false);
  equal(cache.memoryPhotoCache.has(2), true);
  ok(cache.MEMORY_PHOTO_CACHE_MAX_BYTES <= 64 * 1024 * 1024);
});

function buildFormatHelpers() {
  const factory = new Function(`
    ${source.slice(source.indexOf("const PHOTO_MIME_BY_EXT = {"), source.indexOf("};", source.indexOf("const PHOTO_MIME_BY_EXT = {")) + 2)}
    ${extractBraced("photoMimeForFile")}
    return { photoMimeForFile };
  `);
  return factory();
}

test("format validation: declared MIME must match the file extension, HEIC/HEIF share a family", () => {
  const { photoMimeForFile } = buildFormatHelpers();
  equal(photoMimeForFile({ name: "a.jpg", type: "image/jpeg" }), "image/jpeg");
  equal(photoMimeForFile({ name: "a.jpeg", type: "" }), "image/jpeg");
  equal(photoMimeForFile({ name: "a.png", type: "image/png" }), "image/png");
  equal(photoMimeForFile({ name: "a.webp", type: "image/webp" }), "image/webp");
  equal(photoMimeForFile({ name: "a.gif", type: "image/gif" }), "image/gif");
  equal(photoMimeForFile({ name: "a.heif", type: "image/heic" }), "image/heic");
  equal(photoMimeForFile({ name: "a.heic", type: "image/heif" }), "image/heif");
  equal(photoMimeForFile({ name: "a.jpg", type: "image/png" }), "", "несовпадение расширения и MIME отклоняется");
  equal(photoMimeForFile({ name: "a.txt", type: "image/jpeg" }), "");
  equal(photoMimeForFile({ name: "noext", type: "image/jpeg" }), "");
});

function buildPhotoNote() {
  const factory = new Function(`
    ${extractBraced("photoNoteText")}
    return { photoNoteText };
  `);
  return factory();
}

test("privacy note depends on real photo visibility", () => {
  const { photoNoteText } = buildPhotoNote();
  ok(photoNoteText({ entityType: "wish", isPrivate: true }).includes("только вы"));
  ok(!photoNoteText({ entityType: "wish", isPrivate: true }).includes("оба участника"));
  ok(photoNoteText({ entityType: "wish", isPrivate: false }).includes("оба участника"));
  ok(photoNoteText({ entityType: "memory" }).includes("оба участника"));
});

test("lazy loading and request deduplication are wired into the photo UI", () => {
  ok(source.includes("IntersectionObserver"), "нет ленивой загрузки превью");
  ok(source.includes("hydratePhotoWhenVisible"), "нет обёртки отложенной гидратации");
  ok(source.includes("photoInflightLoads"), "нет дедупликации параллельных запросов одного фото");
  ok(source.includes("PHOTO_LOAD_CONCURRENCY"), "нет ограничения параллельных загрузок фото");
  ok(source.includes("revokePhotoUrlsWithin(dialogFields)"), "закрытие диалога должно освобождать только свои URL");
  ok(!source.includes("for (const url of activePhotoObjectUrls)"), "глобальный отзыв всех URL при закрытии диалога остался");
});

test("photo edit dialog shows existing thumbnails, filenames and undo removal", () => {
  ok(source.includes("data-photo-existing-preview"), "нет миниатюр существующих фото");
  ok(source.includes("data-photo-existing-name"), "нет имени файла существующего фото");
  ok(source.includes('data-photo-action="restore-existing"'), "нет отмены удаления до сохранения");
  ok(source.includes("hydratePhotoEditThumbs"), "миниатюры существующих фото не загружаются");
});

test("unsupported HEIC display keeps the original downloadable", () => {
  ok(source.includes("showPhotoDisplayFallback"), "нет понятного сообщения при неотображаемом формате");
  ok(source.includes("Формат не отображается в этом приложении"), "нет текста про неподдерживаемый формат");
  ok(source.includes("attachPhotoDisplayError"), "ошибка отображения изображения не перехватывается");
});
