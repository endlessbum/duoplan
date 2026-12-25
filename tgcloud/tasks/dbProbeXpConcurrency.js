import { requireTestWrite } from '../lib/test-guard.js';
import { db } from 'sdk';
import { sql } from 'sdk/db';

export default async function (input) {
  await requireTestWrite(input);
  const users = 'duoplan_probe_xp_conc_users_20261224';
  const completions = 'duoplan_probe_xp_conc_completions_20261224';
  const audit = 'duoplan_probe_xp_conc_audit_20261224';
  const trigger = 'duoplan_probe_xp_conc_after_insert_20261224';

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

  try {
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
      END
    `);
    triggerCreated = true;

    await writeStep('INSERT INITIAL USERS', `
      INSERT INTO ${users}
        (tg_id, points, streak, best_streak, last_activity, updated_at)
      VALUES
        (20001, 0, 0, 0, NULL, 1),
        (20002, 0, 0, 0, NULL, 1)
    `);

    // ========================================
    // TEST A: 5 параллельных вставок одного
    // и того же выполнения (INSERT OR IGNORE).
    // ========================================

    console.log('TEST A: concurrent same-day inserts');

    const attempts = await Promise.all(
      [1, 2, 3, 4, 5].map(async (attempt) => {
        try {
          const result = await db.run(`
            INSERT OR IGNORE INTO ${completions}
              (pair_id, tg_id, day, completed_at)
            VALUES (10, 20001, '2026-12-24', ${100 + attempt})
          `);
          return {
            attempt,
            ok: true,
            rowsAffected: Number(result?.rowsAffected ?? -1),
          };
        } catch (error) {
          return {
            attempt,
            ok: false,
            error: String(error?.message || error),
          };
        }
      })
    );

    const afterConcurrent = await db.get(sql`
      SELECT
        (SELECT points FROM ${sql.raw(users)}
         WHERE tg_id = 20001) AS points,
        (SELECT streak FROM ${sql.raw(users)}
         WHERE tg_id = 20001) AS streak,
        (SELECT COUNT(*) FROM ${sql.raw(completions)}
         WHERE tg_id = 20001 AND day = '2026-12-24') AS completion_count,
        (SELECT COUNT(*) FROM ${sql.raw(audit)}
         WHERE tg_id = 20001 AND day = '2026-12-24') AS audit_count
    `);

    // ========================================
    // TEST B: параллельные вставки разных дней
    // одного пользователя не должны теряться.
    // ========================================

    console.log('TEST B: concurrent different-day inserts');

    const differentDays = await Promise.all(
      ['2026-12-25', '2026-12-26', '2026-12-27'].map(async (day) => {
        try {
          const result = await db.run(`
            INSERT OR IGNORE INTO ${completions}
              (pair_id, tg_id, day, completed_at)
            VALUES (10, 20002, '${day}', 200)
          `);
          return { day, ok: true, rowsAffected: Number(result?.rowsAffected ?? -1) };
        } catch (error) {
          return { day, ok: false, error: String(error?.message || error) };
        }
      })
    );

    const afterDifferentDays = await db.get(sql`
      SELECT
        (SELECT points FROM ${sql.raw(users)}
         WHERE tg_id = 20002) AS points,
        (SELECT COUNT(*) FROM ${sql.raw(completions)}
         WHERE tg_id = 20002) AS completion_count,
        (SELECT COUNT(*) FROM ${sql.raw(audit)}
         WHERE tg_id = 20002) AS audit_count
    `);

    const result = {
      attempts,
      successfulInserts: attempts.filter((a) => a.ok && a.rowsAffected === 1).length,
      failedAttempts: attempts.filter((a) => !a.ok).length,
      concurrent: {
        points: Number(afterConcurrent?.points ?? -1),
        streak: Number(afterConcurrent?.streak ?? -1),
        completionCount: Number(afterConcurrent?.completion_count ?? -1),
        auditCount: Number(afterConcurrent?.audit_count ?? -1),
      },
      differentDays,
      differentDaysState: {
        points: Number(afterDifferentDays?.points ?? -1),
        completionCount: Number(afterDifferentDays?.completion_count ?? -1),
        auditCount: Number(afterDifferentDays?.audit_count ?? -1),
      },
    };

    console.log('XP CONCURRENCY RESULT:', result);

    const passed =
      result.successfulInserts === 1 &&
      result.concurrent.points === 10 &&
      result.concurrent.streak === 1 &&
      result.concurrent.completionCount === 1 &&
      result.concurrent.auditCount === 1 &&
      result.differentDaysState.points === 30 &&
      result.differentDaysState.completionCount === 3 &&
      result.differentDaysState.auditCount === 3;

    if (!passed) {
      throw new Error(
        'XP CONCURRENCY PROBE FAILED: ' + JSON.stringify(result)
      );
    }

    console.log('XP CONCURRENCY PROBE SUCCESS');

    return result;
  } finally {
    console.log('STARTING XP CONCURRENCY CLEANUP');

    if (triggerCreated) {
      try {
        await db.run(`DROP TRIGGER ${trigger}`);
      } catch (error) {
        console.error('CLEANUP TRIGGER ERROR:', error?.message || error);
      }
    }

    if (completionsCreated) {
      try {
        await db.run(`DROP TABLE ${completions}`);
      } catch (error) {
        console.error('CLEANUP COMPLETIONS ERROR:', error?.message || error);
      }
    }

    if (auditCreated) {
      try {
        await db.run(`DROP TABLE ${audit}`);
      } catch (error) {
        console.error('CLEANUP AUDIT ERROR:', error?.message || error);
      }
    }

    if (usersCreated) {
      try {
        await db.run(`DROP TABLE ${users}`);
      } catch (error) {
        console.error('CLEANUP USERS ERROR:', error?.message || error);
      }
    }

    console.log('XP CONCURRENCY CLEANUP COMPLETE');
  }
}
