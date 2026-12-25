// Database-level guards and atomic side effects for DuoPlan on Telegram
// Serverless. Serverless SQLite has no multi-statement transactions, so the
// invariants that would otherwise rely on an atomic batch live here.
//
// Install once after `npx tgcloud migrate`: `npx tgcloud run tasks/installTriggers '{}'`.
// Every statement is `IF NOT EXISTS`, so the installer is idempotent.

import { db } from 'sdk';
import { TRIGGERS, auditTriggerDefinitions, normalizeTriggerSql } from './triggers-defs.js';

export { TRIGGERS } from './triggers-defs.js';

async function setMaintenance(active) {
  if (active) {
    await db.run("INSERT INTO app_meta(key,value) VALUES('maintenance_triggers','1') ON CONFLICT(key) DO UPDATE SET value='1'");
  } else {
    await db.run("DELETE FROM app_meta WHERE key='maintenance_triggers'");
  }
}

export async function ensureTriggers() {
  const existing = new Map((await listTriggers()).map((row) => [row.name, normalizeTriggerSql(row.sql)]));
  const outdated = TRIGGERS.filter((trigger) =>
    existing.has(trigger.name) && existing.get(trigger.name) !== normalizeTriggerSql(trigger.sql));
  // SQLite has no CREATE OR REPLACE TRIGGER. Before dropping an outdated
  // trigger we raise a maintenance lock so API writes pause during the
  // DROP/CREATE window; the lock clears only after every trigger was created.
  // A failed install leaves the lock on (fail closed) until tasks/installTriggers is rerun.
  if (outdated.length) await setMaintenance(true);
  for (const trigger of TRIGGERS) {
    if (existing.has(trigger.name)) {
      if (existing.get(trigger.name) === normalizeTriggerSql(trigger.sql)) continue;
      await db.run(`DROP TRIGGER "${trigger.name}"`);
    }
    await db.run(trigger.sql);
  }
  if (outdated.length) await setMaintenance(false);
  return listTriggers();
}

export async function verifyTriggers() {
  const audit = auditTriggerDefinitions(await listTriggers());
  if (!audit.ok) {
    const parts = [];
    if (audit.missing.length) parts.push(`missing: ${audit.missing.join(', ')}`);
    if (audit.outdated.length) parts.push(`outdated: ${audit.outdated.join(', ')}`);
    throw new Error(`Database triggers are not up to date (${parts.join('; ')}). Run tasks/installTriggers.`);
  }
  return audit;
}

export async function listTriggers() {
  return await db.all(
    `SELECT name, sql FROM sqlite_master WHERE type = 'trigger' ORDER BY name`
  );
}
