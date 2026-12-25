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
  ok(app.includes("hydrateMemoryPhoto") && app.includes("download="), "нет показа/скачивания оригинала");
  ok(app.includes("memory-photo"), "нет контейнера фото в записи");
});
