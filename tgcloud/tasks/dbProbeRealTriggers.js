import { requireTestWrite } from '../lib/test-guard.js';
import { db } from 'sdk';

const TG = 900000001;
const PAIR = 900000010;
const STAMP = 1766500000;

async function rejectedBy(operation, marker) {
  try {
    await operation();
    return false;
  } catch (error) {
    if (String(error?.message || error).includes(marker)) return true;
    throw error;
  }
}

export default async function (input) {
  await requireTestWrite(input);
  const result = {};
  try {
    await db.run(
      `INSERT INTO users (tg_id, created_at, updated_at) VALUES (:p1, :p2, :p3)`,
      { ':p1': TG, ':p2': STAMP, ':p3': STAMP }
    );

    // --- XP trigger ---
    const first = await db.run(
      `INSERT OR IGNORE INTO daily_completions (pair_id, tg_id, day, completed_at) VALUES (:p1, :p2, :p3, :p4)`,
      { ':p1': PAIR, ':p2': TG, ':p3': '2026-12-24', ':p4': STAMP }
    );
    const afterFirst = await db.get(`SELECT points, streak, best_streak, last_activity FROM users WHERE tg_id = :p1`, { ':p1': TG });

    const duplicate = await db.run(
      `INSERT OR IGNORE INTO daily_completions (pair_id, tg_id, day, completed_at) VALUES (:p1, :p2, :p3, :p4)`,
      { ':p1': PAIR, ':p2': TG, ':p3': '2026-12-24', ':p4': STAMP + 1 }
    );
    const afterDuplicate = await db.get(`SELECT points, streak, best_streak FROM users WHERE tg_id = :p1`, { ':p1': TG });

    await db.run(
      `INSERT INTO daily_completions (pair_id, tg_id, day, completed_at) VALUES (:p1, :p2, :p3, :p4)`,
      { ':p1': PAIR, ':p2': TG, ':p3': '2026-12-25', ':p4': STAMP + 2 }
    );
    const afterNext = await db.get(`SELECT points, streak, best_streak, last_activity FROM users WHERE tg_id = :p1`, { ':p1': TG });

    result.xp = {
      firstInsert: Number(first?.rowsAffected ?? -1),
      afterFirst,
      duplicateInsert: Number(duplicate?.rowsAffected ?? -1),
      afterDuplicate,
      afterNext,
    };

    // --- Savings triggers ---
    await db.run(
      `INSERT INTO savings (id, pair_id, created_by, title, target, collected, created_at) VALUES (:p1, :p2, :p3, :p4, :p5, 0, :p6)`,
      { ':p1': 900000020, ':p2': PAIR, ':p3': TG, ':p4': 'probe', ':p5': 100, ':p6': STAMP }
    );
    await db.run(
      `INSERT INTO savings_deposits (saving_id, tg_id, amount, created_at) VALUES (:p1, :p2, :p3, :p4)`,
      { ':p1': 900000020, ':p2': TG, ':p3': 30, ':p4': STAMP }
    );
    const afterDeposit = await db.get(`SELECT collected FROM savings WHERE id = :p1`, { ':p1': 900000020 });

    const fullRejected = await rejectedBy(() => db.run(
      `INSERT INTO savings_deposits (saving_id, tg_id, amount, created_at) VALUES (:p1, :p2, :p3, :p4)`,
      { ':p1': 999999999, ':p2': TG, ':p3': 5, ':p4': STAMP }
    ), 'SAVING_NOT_DEPOSITABLE');

    result.savings = {
      afterDeposit: Number(afterDeposit?.collected ?? -1),
      missingSavingRejected: fullRejected,
      depositsForSaving: Number((await db.get(`SELECT COUNT(*) AS n FROM savings_deposits WHERE saving_id = :p1`, { ':p1': 900000020 }))?.n ?? -1),
    };

    // --- Cycle period overlap triggers ---
    await db.run(
      `INSERT INTO cycle_periods (tg_id, start_date, end_date, end_unknown, created_at, updated_at) VALUES (:p1, :p2, :p3, 0, :p4, :p4)`,
      { ':p1': TG, ':p2': '2026-01-01', ':p3': '2026-01-05', ':p4': STAMP }
    );
    const overlapRejected = await rejectedBy(() => db.run(
      `INSERT INTO cycle_periods (tg_id, start_date, end_date, end_unknown, created_at, updated_at) VALUES (:p1, :p2, :p3, 0, :p4, :p4)`,
      { ':p1': TG, ':p2': '2026-01-04', ':p3': '2026-01-08', ':p4': STAMP }
    ), 'PERIOD_OVERLAP');

    result.cycle = { overlapRejected };
  } finally {
    for (const query of [
      `DELETE FROM savings_deposits WHERE tg_id = ${TG}`,
      `DELETE FROM savings WHERE created_by = ${TG}`,
      `DELETE FROM daily_completions WHERE tg_id = ${TG}`,
      `DELETE FROM cycle_periods WHERE tg_id = ${TG}`,
      `DELETE FROM users WHERE tg_id = ${TG}`,
    ]) {
      try { await db.run(query); } catch (error) { console.error('CLEANUP ERROR', String(error?.message || error)); }
    }
  }

  console.log('REAL TRIGGERS RESULT', JSON.stringify(result));
  const passed =
    result.xp.firstInsert === 1 &&
    result.xp.afterFirst.points === 10 && result.xp.afterFirst.streak === 1 &&
    result.xp.duplicateInsert === 0 && result.xp.afterDuplicate.points === 10 &&
    result.xp.afterNext.points === 20 && result.xp.afterNext.streak === 2 &&
    result.savings.afterDeposit === 30 &&
    result.savings.missingSavingRejected &&
    result.savings.depositsForSaving === 1 &&
    result.cycle.overlapRejected;
  if (!passed) throw new Error('REAL TRIGGERS FAILED: ' + JSON.stringify(result));
  console.log('REAL TRIGGERS SUCCESS');
  return result;
}
