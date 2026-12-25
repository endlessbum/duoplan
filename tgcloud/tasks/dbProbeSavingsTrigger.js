import { requireTestWrite } from '../lib/test-guard.js';
import { db } from 'sdk';
import { sql } from 'sdk/db';

export default async function (input) {
  await requireTestWrite(input);
  const savings = 'duoplan_probe_savings_20261222_v2';
  const deposits = 'duoplan_probe_savings_deposits_20261222_v2';
  const audit = 'duoplan_probe_savings_audit_20261222_v2';
  const trigger = 'duoplan_probe_savings_after_insert_20261222_v2';
  const guard = 'duoplan_probe_savings_before_insert_20261222_v2';

  let savingsCreated = false;
  let depositsCreated = false;
  let auditCreated = false;
  let triggerCreated = false;
  let guardCreated = false;

  async function writeStep(label, query) {
    console.log('DB START:', label);
    const result = await db.run(query);
    console.log('DB OK:', label, result);
    return result;
  }

  async function rejectedBy(operation, marker) {
    try {
      await operation();
      return false;
    } catch (error) {
      if (String(error?.message || error).includes(marker)) {
        console.log('EXPECTED REJECTION:', marker);
        return true;
      }
      throw error;
    }
  }

  try {
    await writeStep('CREATE SAVINGS', `
      CREATE TABLE ${savings} (
        id INTEGER PRIMARY KEY,
        pair_id INTEGER NOT NULL,
        target INTEGER NOT NULL,
        collected INTEGER NOT NULL DEFAULT 0
      )
    `);
    savingsCreated = true;

    await writeStep('CREATE DEPOSITS', `
      CREATE TABLE ${deposits} (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        saving_id INTEGER NOT NULL,
        pair_id INTEGER NOT NULL,
        tg_id INTEGER NOT NULL,
        amount INTEGER NOT NULL,
        created_at INTEGER NOT NULL,
        force_abort INTEGER NOT NULL DEFAULT 0
      )
    `);
    depositsCreated = true;

    await writeStep('CREATE AUDIT', `
      CREATE TABLE ${audit} (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        saving_id INTEGER NOT NULL,
        amount INTEGER NOT NULL
      )
    `);
    auditCreated = true;

    await writeStep('CREATE GUARD TRIGGER', `
      CREATE TRIGGER ${guard}
      BEFORE INSERT ON ${deposits}
      BEGIN
        SELECT RAISE(ABORT, 'PROBE_WRONG_PAIR')
        WHERE NOT EXISTS (
          SELECT 1 FROM ${savings}
          WHERE id = NEW.saving_id
            AND pair_id = NEW.pair_id
        );

        SELECT RAISE(ABORT, 'PROBE_SAVING_FULL')
        WHERE EXISTS (
          SELECT 1 FROM ${savings}
          WHERE id = NEW.saving_id
            AND pair_id = NEW.pair_id
            AND collected >= target
        );
      END
    `);
    guardCreated = true;

    await writeStep('CREATE AFTER INSERT TRIGGER', `
      CREATE TRIGGER ${trigger}
      AFTER INSERT ON ${deposits}
      BEGIN
        UPDATE ${savings}
        SET collected = collected + NEW.amount
        WHERE id = NEW.saving_id
          AND pair_id = NEW.pair_id
          AND collected < target;

        INSERT INTO ${audit} (saving_id, amount)
        VALUES (NEW.saving_id, NEW.amount);

        SELECT RAISE(ABORT, 'PROBE_FORCE_ABORT')
        WHERE NEW.force_abort = 1;
      END
    `);
    triggerCreated = true;

    await writeStep('INSERT INITIAL DATA', `
      INSERT INTO ${savings}
        (id, pair_id, target, collected)
      VALUES
        (1, 10, 100, 0),
        (2, 10, 50, 50),
        (3, 10, 100, 90)
    `);

    const normal = await writeStep('TEST NORMAL DEPOSIT', `
      INSERT INTO ${deposits}
        (saving_id, pair_id, tg_id, amount, created_at)
      VALUES (1, 10, 10001, 30, 1)
    `);

    const forcedAbortRejected = await rejectedBy(
      () => writeStep('TEST FORCED ABORT', `
        INSERT INTO ${deposits}
          (saving_id, pair_id, tg_id, amount, created_at, force_abort)
        VALUES (1, 10, 10001, 10, 2, 1)
      `),
      'PROBE_FORCE_ABORT'
    );

    const afterAbort = await db.get(sql`
      SELECT
        s.collected,
        (SELECT COUNT(*) FROM ${sql.raw(deposits)}
          WHERE saving_id = 1) AS deposit_count,
        (SELECT COUNT(*) FROM ${sql.raw(audit)}
          WHERE saving_id = 1) AS audit_count
      FROM ${sql.raw(savings)} s
      WHERE s.id = 1
    `);

    const wrongPairRejected = await rejectedBy(
      () => writeStep('TEST WRONG PAIR', `
        INSERT INTO ${deposits}
          (saving_id, pair_id, tg_id, amount, created_at)
        VALUES (1, 999, 10002, 5, 3)
      `),
      'PROBE_WRONG_PAIR'
    );

    const fullSavingRejected = await rejectedBy(
      () => writeStep('TEST FULL SAVING', `
        INSERT INTO ${deposits}
          (saving_id, pair_id, tg_id, amount, created_at)
        VALUES (2, 10, 10001, 5, 4)
      `),
      'PROBE_SAVING_FULL'
    );

    const overshoot = await writeStep('TEST LEGACY OVERSHOOT', `
      INSERT INTO ${deposits}
        (saving_id, pair_id, tg_id, amount, created_at)
      VALUES (3, 10, 10001, 20, 5)
    `);

    const afterOvershoot = await db.get(sql`
      SELECT collected FROM ${sql.raw(savings)}
      WHERE id = 3
    `);

    const result = {
      normalInsert: Number(normal?.rowsAffected ?? -1),
      forcedAbortRejected,
      afterAbort: {
        collected: Number(afterAbort?.collected ?? -1),
        deposits: Number(afterAbort?.deposit_count ?? -1),
        audit: Number(afterAbort?.audit_count ?? -1)
      },
      wrongPairRejected,
      fullSavingRejected,
      legacyOvershootAllowed: Number(overshoot?.rowsAffected ?? -1) === 1,
      legacyOvershootCollected: Number(afterOvershoot?.collected ?? -1)
    };

    console.log('SAVINGS TRIGGER RESULT:', result);

    const passed =
      result.normalInsert === 1 &&
      result.forcedAbortRejected &&
      result.afterAbort.collected === 30 &&
      result.afterAbort.deposits === 1 &&
      result.afterAbort.audit === 1 &&
      result.wrongPairRejected &&
      result.fullSavingRejected &&
      result.legacyOvershootAllowed &&
      result.legacyOvershootCollected === 110;

    if (!passed) {
      throw new Error('SAVINGS TRIGGER PROBE FAILED: ' + JSON.stringify(result));
    }

    console.log('SAVINGS TRIGGER PROBE SUCCESS');
    return result;

  } finally {
    console.log('STARTING TEST CLEANUP');

    if (triggerCreated) {
      await db.run(`DROP TRIGGER ${trigger}`);
    }
    if (guardCreated) {
      await db.run(`DROP TRIGGER ${guard}`);
    }
    if (depositsCreated) {
      await db.run(`DROP TABLE ${deposits}`);
    }
    if (auditCreated) {
      await db.run(`DROP TABLE ${audit}`);
    }
    if (savingsCreated) {
      await db.run(`DROP TABLE ${savings}`);
    }

    console.log('SAVINGS TRIGGER CLEANUP COMPLETE');
  }
}