// Database-level guards and atomic side effects for DuoPlan on Telegram
// Serverless. Serverless SQLite has no multi-statement transactions, so the
// invariants that Cloudflare D1 `batch()` used to guarantee live here.
//
// Install once after `npx tgcloud migrate`: `npx tgcloud run tasks/installTriggers '{}'`.
// Every statement is `IF NOT EXISTS`, so the installer is idempotent.

import { db } from 'sdk';

export const TRIGGERS = [
  // --- Flo periods: no overlapping periods per user (migration 0056) ---------

  {
    name: 'cycle_periods_no_overlap_insert',
    sql: `CREATE TRIGGER IF NOT EXISTS cycle_periods_no_overlap_insert
BEFORE INSERT ON cycle_periods
WHEN EXISTS (
  SELECT 1 FROM cycle_periods old
  WHERE old.tg_id = NEW.tg_id
    AND old.start_date <> NEW.start_date
    AND old.start_date <= COALESCE(NEW.end_date, CASE WHEN NEW.end_unknown=1 THEN (SELECT date(MIN(p.start_date),'-1 day') FROM cycle_periods p WHERE p.tg_id=NEW.tg_id AND p.start_date>NEW.start_date) ELSE '9999-12-31' END)
    AND COALESCE(old.end_date, CASE WHEN old.end_unknown = 1 THEN date(NEW.start_date, '-1 day') ELSE '9999-12-31' END) >= NEW.start_date
)
BEGIN
  SELECT RAISE(ABORT, 'PERIOD_OVERLAP');
END`,
  },
  {
    name: 'cycle_periods_no_overlap_update',
    sql: `CREATE TRIGGER IF NOT EXISTS cycle_periods_no_overlap_update
BEFORE UPDATE OF tg_id, start_date, end_date, end_unknown ON cycle_periods
WHEN EXISTS (
  SELECT 1 FROM cycle_periods old
  WHERE old.id <> NEW.id
    AND old.tg_id = NEW.tg_id
    AND old.start_date <= COALESCE(NEW.end_date, CASE WHEN NEW.end_unknown=1 THEN (SELECT date(MIN(p.start_date),'-1 day') FROM cycle_periods p WHERE p.tg_id=NEW.tg_id AND p.start_date>NEW.start_date) ELSE '9999-12-31' END)
    AND COALESCE(old.end_date, CASE WHEN old.end_unknown = 1 THEN date(NEW.start_date, '-1 day') ELSE '9999-12-31' END) >= NEW.start_date
)
BEGIN
  SELECT RAISE(ABORT, 'PERIOD_OVERLAP');
END`,
  },

  // --- Daily ritual: insert of a completion atomically awards 10 XP ----------
  // Replaces the D1 batch in completeDaily(): the INSERT OR IGNORE is ignored
  // on a duplicate day, so the trigger fires exactly once and the caller reads
  // `rowsAffected > 0` as "awarded".

  {
    name: 'daily_completions_xp_after_insert',
    sql: `CREATE TRIGGER IF NOT EXISTS daily_completions_xp_after_insert
AFTER INSERT ON daily_completions
BEGIN
  UPDATE users SET
    points = points + 10,
    streak = CASE
      WHEN last_activity IS NULL THEN 1
      WHEN last_activity = NEW.day THEN MAX(1, streak)
      WHEN julianday(NEW.day) - julianday(last_activity) = 1 THEN streak + 1
      ELSE 1
    END,
    best_streak = MAX(best_streak, CASE
      WHEN last_activity IS NULL THEN 1
      WHEN last_activity = NEW.day THEN MAX(1, streak)
      WHEN julianday(NEW.day) - julianday(last_activity) = 1 THEN streak + 1
      ELSE 1
    END),
    last_activity = NEW.day,
    updated_at = NEW.completed_at
  WHERE tg_id = NEW.tg_id;
END`,
  },

  // --- Savings: a deposit row and the collected sum stay consistent ----------
  // Guard replaces the `WHERE (SELECT changes()) > 0` trick of the D1 batch:
  // a deposit into a missing or already filled saving aborts the INSERT, so
  // the history never gets a row the balance did not accept. The AFTER trigger
  // then adds the amount in the same SQL command.

  {
    name: 'savings_deposits_guard_insert',
    sql: `CREATE TRIGGER IF NOT EXISTS savings_deposits_guard_insert
BEFORE INSERT ON savings_deposits
WHEN NOT EXISTS (
  SELECT 1 FROM savings
  WHERE id = NEW.saving_id
    AND collected < target
)
BEGIN
  SELECT RAISE(ABORT, 'SAVING_NOT_DEPOSITABLE');
END`,
  },
  {
    name: 'savings_deposits_after_insert',
    sql: `CREATE TRIGGER IF NOT EXISTS savings_deposits_after_insert
AFTER INSERT ON savings_deposits
BEGIN
  UPDATE savings
  SET collected = collected + NEW.amount
  WHERE id = NEW.saving_id
    AND collected < target;
END`,
  },

  // --- Pair join: membership, role and stats follow the pair atomically ------
  // joinPair used to run UPDATE pairs, INSERT pair_members and UPDATE users in
  // one D1 batch. Without transactions the pair could gain user_b while the
  // partner has no membership row. The trigger makes the guarded UPDATE pairs
  // the single atomic step; it also restores member_stats for a returning
  // partner (OLD.awaiting_return=1) or resets personal XP for a new pair.

  {
    name: 'pairs_after_join_sync',
    sql: `CREATE TRIGGER IF NOT EXISTS pairs_after_join_sync
AFTER UPDATE OF user_b ON pairs
WHEN NEW.user_b > 0 AND COALESCE(OLD.user_b, 0) = 0
BEGIN
  INSERT INTO pair_members(tg_id, pair_id, role, joined_at)
  VALUES (NEW.user_b, NEW.id, 'b', NEW.updated_at);

  UPDATE users SET
    pair_id = NEW.id,
    role = 'b',
    points = CASE
      WHEN OLD.awaiting_return = 1 AND EXISTS (SELECT 1 FROM member_stats WHERE pair_id = NEW.id AND tg_id = NEW.user_b)
        THEN (SELECT points FROM member_stats WHERE pair_id = NEW.id AND tg_id = NEW.user_b)
      WHEN OLD.awaiting_return = 1 THEN points
      ELSE 0
    END,
    streak = CASE
      WHEN OLD.awaiting_return = 1 AND EXISTS (SELECT 1 FROM member_stats WHERE pair_id = NEW.id AND tg_id = NEW.user_b)
        THEN (SELECT streak FROM member_stats WHERE pair_id = NEW.id AND tg_id = NEW.user_b)
      WHEN OLD.awaiting_return = 1 THEN streak
      ELSE 0
    END,
    best_streak = CASE
      WHEN OLD.awaiting_return = 1 AND EXISTS (SELECT 1 FROM member_stats WHERE pair_id = NEW.id AND tg_id = NEW.user_b)
        THEN (SELECT best_streak FROM member_stats WHERE pair_id = NEW.id AND tg_id = NEW.user_b)
      WHEN OLD.awaiting_return = 1 THEN best_streak
      ELSE 0
    END,
    last_activity = CASE
      WHEN OLD.awaiting_return = 1 AND EXISTS (SELECT 1 FROM member_stats WHERE pair_id = NEW.id AND tg_id = NEW.user_b)
        THEN (SELECT last_activity FROM member_stats WHERE pair_id = NEW.id AND tg_id = NEW.user_b)
      WHEN OLD.awaiting_return = 1 THEN last_activity
      ELSE NULL
    END,
    updated_at = NEW.updated_at
  WHERE tg_id = NEW.user_b;
END`,
  },
];

export async function ensureTriggers() {
  // Existing triggers are skipped: re-running CREATE TRIGGER IF NOT EXISTS
  // when the trigger already exists makes the SDK reject the statement as a
  // "read query" (no rows changed).
  const existing = new Set((await listTriggers()).map((row) => row.name));
  for (const trigger of TRIGGERS) {
    if (existing.has(trigger.name)) continue;
    await db.run(trigger.sql);
  }
  return listTriggers();
}

export async function listTriggers() {
  return await db.all(
    `SELECT name, sql FROM sqlite_master WHERE type = 'trigger' ORDER BY name`
  );
}
