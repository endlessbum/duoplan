// Content-hashed static build: fresh hashes per content and no stale asset URLs.
import { test } from "node:test";
import { equal, ok } from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync, existsSync, cpSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const script = join(root, "scripts", "build-static.mjs");

function build(source, out) {
  // process.execPath, а не "node" из PATH: вложенный процесс обязан использовать
  // ту же версию Node, на которой запущен тест (Windows CI / локальные сборки).
  execFileSync(process.execPath, [script, source, out], { cwd: root, stdio: "pipe" });
}

test("static build: hashed asset URLs are content-addressed and old URLs disappear", () => {
  const tmp = mkdtempSync(join(tmpdir(), "duoplan-static-"));
  try {
    const source = join(tmp, "source");
    mkdirSync(source);
    cpSync(join(root, "public"), source, { recursive: true });
    writeFileSync(join(source, "app.js"), "console.log('test asset');\n");
    const out1 = join(tmp, "dist1");
    build(source, out1);
    const assetDir = join(out1, "assets");
    const assets1 = readdirSync(assetDir);
    const app1 = assets1.find((name) => /^app\.[0-9a-f]{12}\.js$/.test(name));
    ok(app1, "app.js должен получить content-hash имя");
    ok(!existsSync(join(out1, "app.js")), "фиксированный app.js не должен попадать в dist");
    const html1 = readFileSync(join(out1, "app.html"), "utf8");
    ok(html1.includes(`/assets/${app1}`), "HTML должен ссылаться на hashed app.js");
    ok(!html1.includes("app.js?v="), "старая версия URL не должна оставаться");

    writeFileSync(join(source, "app.js"), "console.log('changed asset');\n");
    const out2 = join(tmp, "dist2");
    build(source, out2);
    const app2 = readdirSync(join(out2, "assets")).find((name) => /^app\.[0-9a-f]{12}\.js$/.test(name));
    ok(app2 && app2 !== app1, "изменение содержимого должно давать новый URL");
    const html2 = readFileSync(join(out2, "app.html"), "utf8");
    ok(html2.includes(`/assets/${app2}`));
    ok(!html2.includes(`/assets/${app1}`), "новая сборка не должна ссылаться на старый ассет");
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});
