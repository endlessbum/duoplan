// P1.2–P1.4: документы и видео как вложения воспоминания, манифест с
// курсорной пагинацией и строгая проверка типа.
import { test } from "node:test";
import { equal, ok } from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { createHash } from "node:crypto";
import { TRIGGERS } from "../tgcloud/lib/triggers-defs.js";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const base64Source = readFileSync(join(root, "tgcloud/lib/base64.js"), "utf8").replace(/^export /gm, "");
const workerSource = readFileSync(join(root, "tgcloud/lib/worker.js"), "utf8")
  .replace(/^import \{ decodeBase64Bytes, encodeBase64Bytes \} from '\.\/base64\.js';?\s*$/m, () => base64Source)
  .replace(/^import .* from 'sdk';?\s*$/m, "");
const { api, HttpError } = await import(`data:text/javascript;base64,${Buffer.from(workerSource).toString("base64")}`);

function createD1() {
  const db = new DatabaseSync(":memory:");
  const wrap = (sql, args = []) => ({
    async first() { const row = db.prepare(sql).get(...args); return row === undefined ? null : row; },
    async all() { return { results: db.prepare(sql).all(...args) }; },
    async run() {
      if (/RETURNING/i.test(sql)) return { results: db.prepare(sql).all(...args) };
      const result = db.prepare(sql).run(...args);
      return { meta: { changes: Number(result.changes), last_row_id: Number(result.lastInsertRowid) } };
    },
  });
  return { _db: db, prepare(sql) { return { bind(...args) { return wrap(sql, args); }, ...wrap(sql) }; } };
}

function makeRequest(method, body, userId = 1) {
  const text = body === undefined ? "" : JSON.stringify(body);
  const headers = { "content-length": String(Buffer.byteLength(text)), "x-timezone": "Europe/Moscow" };
  return {
    method, tgUser: { id: userId, first_name: `User${userId}`, username: `user${userId}` },
    headers: { get: (name) => headers[String(name).toLowerCase()] ?? null },
    async text() { return text; }, async json() { return body ?? {}; },
  };
}

async function call(env, method, path, body, userId = 1) {
  try {
    const response = await api(makeRequest(method, body, userId), env, new URL(`https://test.local${path}`), null);
    return { status: 200, body: JSON.parse(response.body) };
  } catch (error) {
    if (error instanceof HttpError) return { status: error.status, body: { code: error.code, error: error.message } };
    return { status: 500, body: { code: "RAW_ERROR", error: String(error?.message || error) } };
  }
}

async function setup() {
  const db = createD1();
  const env = { DB: db, PRIVATE_BOT: "false", OWNER_IDS: "" };
  await call(env, "GET", "/api/state");
  for (const trigger of TRIGGERS) db._db.exec(trigger.sql);
  await call(env, "POST", "/api/pair/create", {});
  await call(env, "GET", "/api/state", undefined, 2);
  db._db.prepare("UPDATE pairs SET user_b=2 WHERE user_a=1").run();
  const memory = await call(env, "POST", "/api/memories", { title: "Документы", body: "Текст", day: "2026-12-26" });
  equal(memory.status, 200);
  return { db, env, memoryId: memory.body.memory_id };
}

function pdfBytes(extra = 0) {
  const text = `%PDF-1.7\n${"x".repeat(extra)}\n%%EOF`;
  return new Uint8Array(Buffer.from(text, "utf8"));
}

function mp4Bytes(extra = 0) {
  const bytes = new Uint8Array(32 + extra);
  bytes.set([0x00, 0x00, 0x00, 0x18], 0);
  bytes.set(Buffer.from("ftypmp42", "ascii"), 4);
  for (let i = 12; i < bytes.length; i += 1) bytes[i] = i & 255;
  return bytes;
}

async function uploadAttachment(env, memoryId, kind, filename, mime, bytes, userId = 1) {
  const sha = createHash("sha256").update(bytes).digest("hex");
  const init = await call(env, "POST", "/api/attachments/upload/init", {
    memory_id: memoryId, kind, filename, mime_type: mime, size: bytes.length, sha256: sha, operation_id: `op-${filename}-${Math.random()}`
  }, userId);
  equal(init.status, 200, JSON.stringify(init.body));
  const base64 = Buffer.from(bytes).toString("base64");
  for (let index = 0; index < init.body.total_chunks; index += 1) {
    const part = base64.slice(index * init.body.chunk_size, (index + 1) * init.body.chunk_size);
    equal((await call(env, "POST", "/api/attachments/upload/chunk", { upload_id: init.body.upload_id, index, data_base64: part }, userId)).status, 200);
  }
  const finished = await call(env, "POST", "/api/attachments/upload/finish", { upload_id: init.body.upload_id }, userId);
  equal(finished.status, 200, JSON.stringify(finished.body));
  return finished.body.attachment;
}

test("attachments: document and video round-trip by chunks with original sha256", async () => {
  const { env, memoryId } = await setup();
  const pdf = pdfBytes(1000);
  const doc = await uploadAttachment(env, memoryId, "document", "Договор аренды.pdf", "application/pdf", pdf);
  equal(doc.kind, "document");
  equal(doc.filename, "Договор аренды.pdf");
  equal(doc.sha256, createHash("sha256").update(pdf).digest("hex"));
  const video = await uploadAttachment(env, memoryId, "video", "clip.mp4", "video/mp4", mp4Bytes(1200));
  equal(video.kind, "video");
  const meta = await call(env, "GET", `/api/attachments/${video.id}`);
  equal(meta.status, 200);
  equal(meta.body.size, 1232);
  const first = await call(env, "GET", `/api/attachments/${video.id}/chunk?offset=0&length=128`);
  equal(first.status, 200);
  const assembled = [...Buffer.from(first.body.data_base64, "base64")];
  equal(assembled[4], 0x66);
  const manifest = await call(env, "GET", `/api/memories/${memoryId}/attachments?limit=1`);
  equal(manifest.body.total, 2);
  equal(manifest.body.items[0].kind, "document");
  ok(manifest.body.next_cursor);
  const next = await call(env, "GET", `/api/memories/${memoryId}/attachments?limit=1&cursor=${encodeURIComponent(manifest.body.next_cursor)}`);
  equal(next.body.items[0].kind, "video");
});

test("attachments: wrong type, spoofed extension and foreign access are rejected", async () => {
  const { env, memoryId } = await setup();
  const pdfAsPhoto = await call(env, "POST", "/api/attachments/upload/init", {
    memory_id: memoryId, kind: "document", filename: "virus.exe", mime_type: "application/x-msdownload", size: 10
  });
  equal(pdfAsPhoto.status, 415);
  equal(pdfAsPhoto.body.code, "FILE_TYPE_NOT_ALLOWED");
  const spoofed = await call(env, "POST", "/api/attachments/upload/init", {
    memory_id: memoryId, kind: "document", filename: "fake.pdf", mime_type: "image/jpeg", size: 10
  });
  equal(spoofed.status, 415);
  // Подмена содержимого: инициализируем .pdf, но присылаем PNG-сигнатуру.
  const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
  const init = await call(env, "POST", "/api/attachments/upload/init", {
    memory_id: memoryId, kind: "document", filename: "fake.pdf", mime_type: "application/pdf", size: png.length
  });
  equal(init.status, 200);
  const base64 = Buffer.from(png).toString("base64");
  await call(env, "POST", "/api/attachments/upload/chunk", { upload_id: init.body.upload_id, index: 0, data_base64: base64 });
  const finished = await call(env, "POST", "/api/attachments/upload/finish", { upload_id: init.body.upload_id });
  equal(finished.status, 415);
  equal(finished.body.code, "FILE_CONTENT_MISMATCH");
  const doc = await uploadAttachment(env, memoryId, "document", "note.txt", "text/plain", new Uint8Array(Buffer.from("hello", "utf8")));
  const foreign = await call(env, "GET", `/api/attachments/${doc.id}`, undefined, 3);
  equal(foreign.status, 404);
  const removed = await call(env, "DELETE", `/api/memories/${memoryId}`);
  ok(removed.status === 200 || removed.status === 204);
  const afterDelete = await call(env, "GET", `/api/attachments/${doc.id}`);
  equal(afterDelete.status, 404);
});
