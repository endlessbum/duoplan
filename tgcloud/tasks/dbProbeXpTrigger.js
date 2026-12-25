import { requireTestWrite } from '../lib/test-guard.js';
import { db } from 'sdk';
import { sql } from 'sdk/db';

export default async function (input) {
  await requireTestWrite(input);
  const users = 'duoplan_probe_xp_users_20261222';
  const completions = 'duoplan_probe_xp_completions_20261222';
  const audit = 'duoplan_probe_xp_audit_20261222';
  const trigger = 'duoplan_probe_xp_after_insert_20261222';

  let usersCreated = false;
  let completionsCreated = false;
  let auditCreated = false;
  let triggerCreated = false;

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

  async function readUser(id) {
    return await db.get(sql`
      SELECT tg_id, points, streak, best_streak,
             last_activity, updated_at
      FROM ${sql.raw(users)}
      WHERE tg_id = ${id}
    `);
  }

  try {
    // ========================================
    // 1. TEST TABLES
    // ========================================

    await writeStep('CREATE USERS', `
      CREATE TABLE ${users} (
        tg_id INTEGER PRIMARY KEY,
        points INTEGER NOT NULL DEFAULT 0,
        streak INTEGER NOT NULL DEFAULT 0,
        best_streak INTEGER NOT NULL DEFAULT 0,
        last_activity TEXT,
        updated_at INTEGER NOT NULL
      )
    `);
    usersCreated = true;

    await writeStep('CREATE COMPLETIONS', `
      CREATE TABLE ${completions} (
        pair_id INTEGER NOT NULL,
        tg_id INTEGER NOT NULL,
        day TEXT NOT NULL,
        completed_at INTEGER NOT NULL,
        PRIMARY KEY (pair_id, tg_id, day)
      )
    `);
    completionsCreated = true;

    await writeStep('CREATE AUDIT', `
      CREATE TABLE ${audit} (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        pair_id INTEGER NOT NULL,
        tg_id INTEGER NOT NULL,
        day TEXT NOT NULL
      )
    `);
    auditCreated = true;

    // ========================================
    // 2. XP TRIGGER
    // ========================================

    await writeStep('CREATE XP TRIGGER', `
      CREATE TRIGGER ${trigger}
      AFTER INSERT ON ${completions}
      BEGIN

        UPDATE ${users}
        SET
          points = points + 10,

          streak = CASE
            WHEN last_activity IS NULL THEN 1
            WHEN last_activity = NEW.day THEN MAX(1, streak)
            WHEN julianday(NEW.day) - julianday(last_activity) = 1
              THEN streak + 1
            ELSE 1
          END,

          best_streak = MAX(
            best_streak,
            CASE
              WHEN last_activity IS NULL THEN 1
              WHEN last_activity = NEW.day THEN MAX(1, streak)
              WHEN julianday(NEW.day) - julianday(last_activity) = 1
                THEN streak + 1
              ELSE 1
            END
          ),

          last_activity = NEW.day,
          updated_at = NEW.completed_at

        WHERE tg_id = NEW.tg_id;

        INSERT INTO ${audit} (pair_id, tg_id, day)
        VALUES (NEW.pair_id, NEW.tg_id, NEW.day);

        -- Специально ломаем одну операцию после UPDATE.
        -- SQLite должна отменить и UPDATE, и INSERT.
        SELECT RAISE(ABORT, 'PROBE_XP_FORCE_ABORT')
        WHERE NEW.day = '2026-12-23';

      END
    `);
    triggerCreated = true;

    // ========================================
    // 3. INITIAL USERS
    // ========================================

    await writeStep('INSERT INITIAL USERS', `
      INSERT INTO ${users}
        (tg_id, points, streak, best_streak, last_activity, updated_at)
      VALUES
        (10001, 50, 3, 5, '2026-12-20', 1),
        (10002, 7, 8, 8, '2026-12-17', 1),
        (10003, 0, 0, 0, NULL, 1)
    `);

    // ========================================
    // TEST A: NORMAL COMPLETION
    // ========================================

    const normal = await writeStep('TEST NORMAL XP', `
      INSERT INTO ${completions}
        (pair_id, tg_id, day, completed_at)
      VALUES (10, 10001, '2026-12-21', 100)
    `);

    const afterNormal = await readUser(10001);

    // ========================================
    // TEST B: DUPLICATE COMPLETION
    // ========================================

    const duplicate = await writeStep('TEST DUPLICATE', `
      INSERT OR IGNORE INTO ${completions}
        (pair_id, tg_id, day, completed_at)
      VALUES (10, 10001, '2026-12-21', 101)
    `);

    const afterDuplicate = await readUser(10001);

    // ========================================
    // TEST C: CONSECUTIVE DAY
    // ========================================

    const consecutive = await writeStep('TEST CONSECUTIVE DAY', `
      INSERT INTO ${completions}
        (pair_id, tg_id, day, completed_at)
      VALUES (10, 10001, '2026-12-22', 102)
    `);

    const afterConsecutive = await readUser(10001);

    // ========================================
    // TEST D: BROKEN STREAK
    // ========================================

    const gap = await writeStep('TEST STREAK RESET', `
      INSERT INTO ${completions}
        (pair_id, tg_id, day, completed_at)
      VALUES (10, 10002, '2026-12-21', 103)
    `);

    const afterGap = await readUser(10002);

    // ========================================
    // TEST E: FIRST COMPLETION
    // ========================================

    const first = await writeStep('TEST FIRST ACTIVITY', `
      INSERT INTO ${completions}
        (pair_id, tg_id, day, completed_at)
      VALUES (10, 10003, '2026-12-22', 104)
    `);

    const afterFirst = await readUser(10003);

    // ========================================
    // TEST F: ATOMIC ROLLBACK
    // ========================================

    const forcedAbortRejected = await rejectedBy(
      () => writeStep('TEST FORCED ABORT', `
        INSERT INTO ${completions}
          (pair_id, tg_id, day, completed_at)
        VALUES (10, 10001, '2026-12-23', 105)
      `),
      'PROBE_XP_FORCE_ABORT'
    );

    const afterAbort = await readUser(10001);

    const abortState = await db.get(sql`
      SELECT
        (SELECT COUNT(*) FROM ${sql.raw(completions)}
         WHERE tg_id = 10001 AND day = '2026-12-23')
          AS completion_count,

        (SELECT COUNT(*) FROM ${sql.raw(audit)}
         WHERE tg_id = 10001)
          AS audit_count
    `);

    // ========================================
    // 4. FINAL RESULT
    // ========================================

    const result = {
      normalInsert: Number(normal?.rowsAffected ?? -1),

      normal: {
        points: Number(afterNormal?.points ?? -1),
        streak: Number(afterNormal?.streak ?? -1),
        best: Number(afterNormal?.best_streak ?? -1)
      },

      duplicateIgnored:
        Number(duplicate?.rowsAffected ?? -1) === 0,

      duplicatePoints:
        Number(afterDuplicate?.points ?? -1),

      consecutiveInsert:
        Number(consecutive?.rowsAffected ?? -1),

      consecutive: {
        points: Number(afterConsecutive?.points ?? -1),
        streak: Number(afterConsecutive?.streak ?? -1),
        best: Number(afterConsecutive?.best_streak ?? -1)
      },

      gap: {
        points: Number(afterGap?.points ?? -1),
        streak: Number(afterGap?.streak ?? -1),
        best: Number(afterGap?.best_streak ?? -1)
      },

      firstActivity: {
        points: Number(afterFirst?.points ?? -1),
        streak: Number(afterFirst?.streak ?? -1),
        best: Number(afterFirst?.best_streak ?? -1)
      },

      forcedAbortRejected,

      afterAbort: {
        points: Number(afterAbort?.points ?? -1),
        streak: Number(afterAbort?.streak ?? -1),
        lastActivity: afterAbort?.last_activity ?? null,
        completionCount: Number(abortState?.completion_count ?? -1),
        auditCount: Number(abortState?.audit_count ?? -1)
      }
    };

    console.log('XP TRIGGER RESULT:', result);

    const passed =
      result.normalInsert === 1 &&
      result.normal.points === 60 &&
      result.normal.streak === 4 &&
      result.normal.best === 5 &&

      result.duplicateIgnored &&
      result.duplicatePoints === 60 &&

      result.consecutiveInsert === 1 &&
      result.consecutive.points === 70 &&
      result.consecutive.streak === 5 &&
      result.consecutive.best === 5 &&

      result.gap.points === 17 &&
      result.gap.streak === 1 &&
      result.gap.best === 8 &&

      result.firstActivity.points === 10 &&
      result.firstActivity.streak === 1 &&
      result.firstActivity.best === 1 &&

      result.forcedAbortRejected &&
      result.afterAbort.points === 70 &&
      result.afterAbort.streak === 5 &&
      result.afterAbort.lastActivity === '2026-12-22' &&
      result.afterAbort.completionCount === 0 &&
      result.afterAbort.auditCount === 2;

    if (!passed) {
      throw new Error(
        'XP TRIGGER PROBE FAILED: ' + JSON.stringify(result)
      );
    }

    console.log('XP TRIGGER PROBE SUCCESS');

    return result;

  } finally {
    console.log('STARTING XP TEST CLEANUP');

    if (triggerCreated) {
      await db.run(`DROP TRIGGER ${trigger}`);
    }

    if (completionsCreated) {
      await db.run(`DROP TABLE ${completions}`);
    }

    if (auditCreated) {
      await db.run(`DROP TABLE ${audit}`);
    }

    if (usersCreated) {
      await db.run(`DROP TABLE ${users}`);
    }

    console.log('XP TRIGGER CLEANUP COMPLETE');
  }
}