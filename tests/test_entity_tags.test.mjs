import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { deepStrictEqual, equal, throws } from "node:assert/strict";
import { test } from "node:test";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..");
const source = readFileSync(join(root, "tgcloud/lib/worker.js"), "utf8");
const app = readFileSync(join(root, "public/app.js"), "utf8");

function extractBraced(declaration) {
  const start = source.indexOf(declaration);
  if (start === -1) throw new Error(`${declaration} не найдено`);
  let depth = 0;
  for (let j = source.indexOf("{", start); j < source.length; j++) {
    if (source[j] === "{") depth++;
    else if (source[j] === "}") {
      depth--;
      if (depth === 0) return source.slice(start, j + 1);
    }
  }
  throw new Error(`незакрытый блок: ${declaration}`);
}

const normalizeTagList = new Function(
  "TAG_MAX_LENGTH",
  "TAG_MAX_COUNT",
  `${extractBraced("class HttpError")}\n${extractBraced("function normalizeTagList")}\nreturn normalizeTagList;`
)(40, 30);

test("нормализация тегов: регистр, пробелы, дедуп, порядок", () => {
  deepStrictEqual(normalizeTagList(["  Кино  ", "кино", "Поездка\tв\u0000горы"]), [
    { label: "Кино", norm: "кино" },
    { label: "Поездка в горы", norm: "поездка в горы" }
  ]);
  deepStrictEqual(normalizeTagList([]), []);
});

test("нормализация тегов: лимиты и типы", () => {
  throws(() => normalizeTagList("кино"), (e) => e.code === "INVALID_TAGS");
  throws(() => normalizeTagList(["x".repeat(41)]), (e) => e.code === "TAG_TOO_LONG");
  throws(() => normalizeTagList(Array.from({ length: 31 }, (_, i) => `t${i}`)), (e) => e.code === "TOO_MANY_TAGS");
});

test("UI тегов: поле ввода, чипы в карточках и маршрут /api/tags", () => {
  equal((app.match(/tagsFieldHtml\(/g) || []).length >= 9, true);
  equal(app.includes("function tagChipsHtml"), true);
  equal(app.includes("tagChipsHtml(item.tags"), true);
  equal(source.includes('"/api/tags"'), true);
});
