import { requireTestWrite } from '../lib/test-guard.js';
import { db } from 'sdk';
import { sql } from 'sdk/db';

export default async function (input) {
  await requireTestWrite(input);
  const table = 'duoplan_probe_overlap_20261222';
  const trigger = 'duoplan_probe_overlap_guard_20261222';

  let result = {};

  try {
    await db.run(`
      CREATE TABLE IF NOT EXISTS ${table} (
        id INTEGER PRIMARY KEY,
        owner_id INTEGER NOT NULL,
        start_day TEXT NOT NULL,
        end_day TEXT NOT NULL
      )
    `);

    await db.run(`
      DELETE FROM ${table}
    `);

    await db.run(`
      CREATE TRIGGER IF NOT EXISTS ${trigger}
      BEFORE INSERT ON ${table}
      WHEN EXISTS (
        SELECT 1 FROM ${table} old
        WHERE old.owner_id = NEW.owner_id
          AND old.start_day <= NEW.end_day
          AND old.end_day >= NEW.start_day
      )
      BEGIN
        SELECT RAISE(ABORT, 'PROBE_OVERLAP');
      END
    `);

    await db.run(`
      INSERT INTO ${table}
        (id, owner_id, start_day, end_day)
      VALUES (1, 100, '2026-01-01', '2026-01-10')
    `);

    let overlapRejected = false;

    try {
      await db.run(`
        INSERT INTO ${table}
          (id, owner_id, start_day, end_day)
        VALUES (2, 100, '2026-01-05', '2026-01-12')
      `);
    } catch (error) {
      if (String(error?.message || error).includes('PROBE_OVERLAP')) {
        overlapRejected = true;
      } else {
        throw error;
      }
    }

    const count = await db.get(
      sql`SELECT COUNT(*) AS n FROM duoplan_probe_overlap_20261222`
    );

    result = {
      triggerCreated: true,
      overlapRejected,
      remainingRows: Number(count?.n ?? -1),
    };

    if (!overlapRejected || result.remainingRows !== 1) {
      throw new Error('Trigger probe failed: ' + JSON.stringify(result));
    }

    console.log('DB PROBE SUCCESS', result);
    return result;

  } finally {
    await db.run(`DROP TRIGGER IF EXISTS ${trigger}`);
    await db.run(`DROP TABLE IF EXISTS ${table}`);
  }
}
