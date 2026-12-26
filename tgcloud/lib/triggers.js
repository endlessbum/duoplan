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
    // Время включения нужно для алерта «флаг висит слишком долго» в cron.
    await db.run("INSERT INTO app_meta(key,value) VALUES('maintenance_triggers_since',CAST(strftime('%s','now') AS TEXT)) ON CONFLICT(key) DO NOTHING")
      .catch((error) => console.error('TRIGGER_MAINTENANCE_SINCE_FAILED', String(error?.message || error)));
  } else {
    await db.run("DELETE FROM app_meta WHERE key IN ('maintenance_triggers','maintenance_triggers_since')");
  }
}

async function isMaintenanceOn() {
  const row = await db.get("SELECT value FROM app_meta WHERE key='maintenance_triggers'");
  return String(row?.value || '') === '1';
}

function describeAudit(audit) {
  const parts = [];
  if (audit.missing.length) parts.push(`missing: ${audit.missing.join(', ')}`);
  if (audit.outdated.length) parts.push(`outdated: ${audit.outdated.join(', ')}`);
  return parts.join('; ') || 'ok';
}

export async function ensureTriggers() {
  const rows = await listTriggers();
  const existing = new Map(rows.map((row) => [row.name, normalizeTriggerSql(row.sql)]));
  const audit = auditTriggerDefinitions(rows);
  const expectedNames = new Set(TRIGGERS.map((trigger) => trigger.name));
  const obsolete = rows.map((row) => row.name).filter((name) => !expectedNames.has(name));
  const needsInstall = !audit.ok || obsolete.length > 0;
  // Блокировка записи включается при ЛЮБОМ расхождении (отсутствует,
  // отличается или устарел), а также если флаг остался включённым после
  // прежнего прерванного запуска: снять его можно только после полной проверки.
  const maintenanceAlreadyOn = await isMaintenanceOn();
  if (needsInstall || maintenanceAlreadyOn) await setMaintenance(true);
  try {
    if (needsInstall) {
      for (const trigger of TRIGGERS) {
        const expected = normalizeTriggerSql(trigger.sql);
        const current = existing.get(trigger.name);
        if (current === expected) continue;
        if (current !== undefined) await db.run(`DROP TRIGGER "${trigger.name}"`);
        await db.run(trigger.sql);
      }
      for (const name of obsolete) {
        await db.run(`DROP TRIGGER IF EXISTS "${name}"`);
      }
    }
    // Единственное основание снять maintenance — повторная полная проверка
    // всех ожидаемых определений, а не факт завершения цикла установки.
    const finalAudit = auditTriggerDefinitions(await listTriggers());
    if (!finalAudit.ok) {
      const error = new Error(`Trigger verification failed after install (${describeAudit(finalAudit)}). Maintenance lock kept.`);
      error.code = 'TRIGGER_VERIFICATION_FAILED';
      throw error;
    }
    await setMaintenance(false);
    return await listTriggers();
  } catch (error) {
    // Fail closed: при любой ошибке установки или проверки флаг остаётся
    // включённым до успешного повторного запуска tasks/installTriggers.
    await setMaintenance(true).catch((lockError) => {
      console.error('TRIGGER_MAINTENANCE_LOCK_FAILED', JSON.stringify({
        error: String(lockError?.message || lockError),
      }));
    });
    console.error('TRIGGER_INSTALL_FAILED', JSON.stringify({
      code: error?.code || 'TRIGGER_INSTALL_ERROR',
      error: String(error?.message || error),
      maintenance: '1',
    }));
    throw error;
  }
}

export async function verifyTriggers() {
  const audit = auditTriggerDefinitions(await listTriggers());
  if (!audit.ok) {
    throw new Error(`Database triggers are not up to date (${describeAudit(audit)}). Run tasks/installTriggers.`);
  }
  return audit;
}

export async function listTriggers() {
  return await db.all(
    `SELECT name, sql FROM sqlite_master WHERE type = 'trigger' ORDER BY name`
  );
}
