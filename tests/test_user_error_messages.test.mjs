import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { ok } from "node:assert/strict";
import { test } from "node:test";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const app = readFileSync(join(root, "public/app.js"), "utf8");

test("понятные сообщения об ошибках и сетевые информеры", () => {
  ok(app.includes("Нет связи с сервером. Проверьте интернет и попробуйте ещё раз."));
  ok(app.includes("Сессия истекла. Закройте Mini App и откройте его заново."));
  ok(app.includes("Сервер временно не смог выполнить действие. Попробуйте ещё раз через минуту."));
  ok(app.includes("Интернет пропал. Действия пока не сохранятся"));
  ok(app.includes("Интернет снова работает. Можно продолжать."));
  ok(!app.includes('showToast(error.message'));
  ok(app.includes("friendlyServerText"));
});
