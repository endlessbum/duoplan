import { requireTestWrite } from '../lib/test-guard.js';

import { db } from 'sdk';
import { sql } from 'sdk/db';

export default async function (input) {
  await requireTestWrite(input);
  const source = 'duoplan_probe_atomic_source_20261222_v2';
  const audit = 'duoplan_probe_atomic_audit_20261222_v2';
  const totals = 'duoplan_probe_atomic_totals_20261222_v2';
  const trigger = 'duoplan_probe_atomic_trigger_20261222_v2';

  let sourceCreated = false;
  let auditCreated = false;
  let totalsCreated = false;
  let triggerCreated = false;

  async function runStep(query) {
    const label = String(query).replace(/\s+/g, ' ').trim();

    console.log('DB START:', label);

    try {
      const result = await db.run(query);
      console.log('DB OK:', label);
      return result;
    } catch (error) {
      console.error('DB FAIL:', label, String(error?.message || error));
      throw error;
    }
  }

  async function readState() {
    return await db.get(sql`
      SELECT
        (SELECT COUNT(*) FROM duoplan_probe_atomic_source_20261222_v2)
          AS source_rows,
        (SELECT COUNT(*) FROM duoplan_probe_atomic_audit_20261222_v2)
          AS audit_rows,
        (SELECT total FROM duoplan_probe_atomic_totals_20261222_v2
          WHERE id = 1)
          AS total_value
    `);
  }

  try {
    // 1. Основная таблица.
    await runStep(`
      CREATE TABLE ${source} (
        id INTEGER PRIMARY KEY,
        delta INTEGER NOT NULL,
        should_abort INTEGER NOT NULL DEFAULT 0
      )
    `);
    sourceCreated = true;

    // 2. Таблица истории.
    await runStep(`
      CREATE TABLE ${audit} (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        source_id INTEGER NOT NULL,
        note TEXT NOT NULL
      )
    `);
    auditCreated = true;

    // 3. Таблица счётчика.
    await runStep(`
      CREATE TABLE ${totals} (
        id INTEGER PRIMARY KEY,
        total INTEGER NOT NULL
      )
    `);
    totalsCreated = true;

    await runStep(`
      INSERT INTO ${totals} (id, total)
      VALUES (1, 0)
    `);

    // 4. Один триггер выполняет две записи
    // в другие таблицы после основного INSERT.
    await runStep(`
      CREATE TRIGGER ${trigger}
      AFTER INSERT ON ${source}
      BEGIN
        INSERT INTO ${audit} (source_id, note)
        VALUES (NEW.id, 'trigger audit');

        UPDATE ${totals}
        SET total = total + NEW.delta
        WHERE id = 1;

        SELECT RAISE(ABORT, 'PROBE_TRIGGER_ABORT')
        WHERE NEW.should_abort = 1;
      END
    `);
    triggerCreated = true;

    // =================================
    // TEST A: обычная успешная запись
    // =================================

    console.log('TEST A: successful multi-write');

    await runStep(`
      INSERT INTO ${source} (id, delta, should_abort)
      VALUES (1, 7, 0)
    `);

    const afterSuccess = await readState();

    console.log('STATE AFTER SUCCESS:', afterSuccess);

    const successfulWrites =
      Number(afterSuccess?.source_rows) === 1 &&
      Number(afterSuccess?.audit_rows) === 1 &&
      Number(afterSuccess?.total_value) === 7;

    // =================================
    // TEST B: принудительная ошибка
    // после INSERT и UPDATE триггера
    // =================================

    console.log('TEST B: forced trigger abort');

    let abortRejected = false;

    try {
      await db.run(`
        INSERT INTO ${source} (id, delta, should_abort)
        VALUES (2, 100, 1)
      `);
    } catch (error) {
      const message = String(error?.message || error);

      console.log('EXPECTED ABORT:', message);

      if (message.includes('PROBE_TRIGGER_ABORT')) {
        abortRejected = true;
      } else {
        throw error;
      }
    }

    const afterAbort = await readState();

    console.log('STATE AFTER ABORT:', afterAbort);

    // Данные после неудачной операции должны
    // точно совпадать с данными до неё.
    const rollbackConfirmed =
      Number(afterAbort?.source_rows) === 1 &&
      Number(afterAbort?.audit_rows) === 1 &&
      Number(afterAbort?.total_value) === 7;

    const result = {
      successfulWrites,
      abortRejected,
      rollbackConfirmed,
      afterSuccess: {
        sourceRows: Number(afterSuccess?.source_rows ?? -1),
        auditRows: Number(afterSuccess?.audit_rows ?? -1),
        total: Number(afterSuccess?.total_value ?? -1),
      },
      afterAbort: {
        sourceRows: Number(afterAbort?.source_rows ?? -1),
        auditRows: Number(afterAbort?.audit_rows ?? -1),
        total: Number(afterAbort?.total_value ?? -1),
      },
    };

    console.log('ATOMIC PROBE RESULT:', result);

    if (
      !successfulWrites ||
      !abortRejected ||
      !rollbackConfirmed
    ) {
      throw new Error(
        'ATOMIC PROBE FAILED: ' + JSON.stringify(result)
      );
    }

    console.log('ATOMIC PROBE SUCCESS', result);

    return result;

  } finally {
    // Удаляем исключительно созданные нами объекты.

    if (triggerCreated) {
      await runStep(`DROP TRIGGER ${trigger}`);
    }

    if (sourceCreated) {
      await runStep(`DROP TABLE ${source}`);
    }

    if (auditCreated) {
      await runStep(`DROP TABLE ${audit}`);
    }

    if (totalsCreated) {
      await runStep(`DROP TABLE ${totals}`);
    }

    console.log('ATOMIC PROBE CLEANUP COMPLETE');
  }
}
