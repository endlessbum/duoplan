// Pre-release read-only diagnostics must cover the live 40-table schema.
import { test } from "node:test";
import { deepStrictEqual, ok } from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const schema = readFileSync(join(root, "tgcloud/schema.js"), "utf8");
const task = readFileSync(join(root, "tgcloud/tasks/schemaHealth.js"), "utf8");

const schemaTables = [...schema.matchAll(/\btable\(\s*['"]([a-z0-9_]+)['"]/g)].map((m) => m[1]);
const listBlock = task.slice(task.indexOf("export const EXPECTED_TABLES"), task.indexOf("];", task.indexOf("export const EXPECTED_TABLES")));
const expectedTables = [...listBlock.matchAll(/'([a-z0-9_]+)'/g)].map((m) => m[1]);

test("schemaHealth covers all 40 schema tables, including photos and memories.photo_id", () => {
  deepStrictEqual(expectedTables.slice().sort(), schemaTables.slice().sort());
  ok(expectedTables.length === 40, `ожидалось 40 таблиц, получено ${expectedTables.length}`);
  ok(expectedTables.includes("photos"));
  ok(task.includes("photo_id"));
  ok(task.includes("EXPECTED_TRIGGERS") === false && task.includes("TRIGGERS.length"));
});

test("schemaHealth is strictly read-only", () => {
  const code = task.replace(/\/\/.*$/gm, "");
  ok(!/\b(INSERT\s+INTO|UPDATE\s+\w+\s+SET|DELETE\s+FROM|CREATE\s+TABLE|CREATE\s+TRIGGER|DROP\s+|ALTER\s+TABLE)\b/i.test(code));
});
