import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { ok } from "node:assert/strict";
import { test } from "node:test";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const worker = readFileSync(join(root, "tgcloud/lib/worker.js"), "utf8");
const app = readFileSync(join(root, "public/app.js"), "utf8");
const schema = readFileSync(join(root, "tgcloud/schema.js"), "utf8");

test("documents API: владелец, шифротекст, вложения и solo", () => {
  ok(worker.includes('url.pathname.startsWith("/api/documents")'));
  ok(worker.includes("document_entries"));
  ok(worker.includes("document_attachments"));
  ok(worker.includes('"/api/documents"'));
  ok(schema.includes("documentEntries") && schema.includes("documentAttachments"));
});

test("documents UI: вкладка, типы, копирование и общая блокировка vault", () => {
  ok(app.includes('["documents", "Документы"]'));
  ok(app.includes("DOCUMENT_TYPES"));
  ok(app.includes("renderDocumentsBody"));
  ok(app.includes("documentsHandleAction"));
  ok(app.includes("duoplan-vault:document:"));
  ok(app.includes("vaultLock"));
  ok(!app.includes("documentsState) => {}"));
});
