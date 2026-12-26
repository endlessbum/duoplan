// SQLite trigger definitions, kept free of the SDK import so Node unit tests
// can apply the exact same SQL to an in-memory database.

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
  // Replaces the atomic batch in completeDaily(): the INSERT OR IGNORE is ignored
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
  // Guard replaces the `WHERE (SELECT changes()) > 0` trick of an atomic batch:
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
  // one atomic batch. Without transactions the pair could gain user_b while the
  // partner has no membership row. The trigger makes the guarded UPDATE pairs
  // the single atomic step; it also restores member_stats for a returning
  // partner (OLD.awaiting_return=1) or resets personal XP for a new pair.

  // --- Pair create: creator membership and clean stats in one INSERT --------
  {
    name: 'pairs_after_insert_sync',
    sql: `CREATE TRIGGER IF NOT EXISTS pairs_after_insert_sync
AFTER INSERT ON pairs
BEGIN
  INSERT OR REPLACE INTO pair_members(tg_id,pair_id,role,joined_at)
  VALUES (NEW.user_a, NEW.id, 'a', NEW.created_at);

  UPDATE users
  SET pair_id=NEW.id, role='a', points=0, streak=0, best_streak=0,
      last_activity=NULL, partner_custom_name=NULL, updated_at=NEW.created_at
  WHERE tg_id = NEW.user_a;
END`,
  },
  // --- Pair leave: leaving partner and stats sync in one UPDATE pairs ------
  // Replaces the batch of leavePair(): a guarded UPDATE pairs sets user_b=0
  // and last_partner, and this trigger records the leaver's stats, detaches
  // their users/membership rows and promotes the remaining partner to role a.
  {
    name: 'pairs_after_leave_sync',
    sql: `CREATE TRIGGER IF NOT EXISTS pairs_after_leave_sync
AFTER UPDATE OF user_b ON pairs
WHEN OLD.user_b > 0 AND NEW.user_b = 0 AND NEW.last_partner > 0
BEGIN
  INSERT OR REPLACE INTO member_stats(pair_id,tg_id,points,streak,best_streak,last_activity,updated_at)
  SELECT NEW.id,u.tg_id,u.points,u.streak,u.best_streak,u.last_activity,NEW.updated_at
  FROM users u WHERE u.tg_id = NEW.last_partner;

  UPDATE users
  SET pair_id=NULL, role='a', partner_custom_name=NULL, updated_at=NEW.updated_at
  WHERE tg_id = NEW.last_partner;

  DELETE FROM pair_members WHERE pair_id = NEW.id AND tg_id = NEW.last_partner;
  UPDATE pair_members SET role='a' WHERE pair_id = NEW.id AND tg_id <> NEW.last_partner;

  UPDATE users
  SET role='a', partner_custom_name=NULL, updated_at=NEW.updated_at
  WHERE tg_id = NEW.user_a;
END`,
  },
  // --- Pair delete: all pair-owned rows disappear in the same SQL command ---
  // Serverless has no enforced foreign keys and no multi-statement
  // transactions. The last participant's leave is one DELETE pairs; this
  // trigger removes every dependent row (and users' pair link) atomically.
  {
    name: 'pairs_after_delete_cleanup',
    sql: `CREATE TRIGGER IF NOT EXISTS pairs_after_delete_cleanup
AFTER DELETE ON pairs
BEGIN
  DELETE FROM tasks WHERE pair_id = OLD.id;
  DELETE FROM dates WHERE pair_id = OLD.id;
  DELETE FROM memories WHERE pair_id = OLD.id;
  DELETE FROM wishes WHERE pair_id = OLD.id;
  DELETE FROM daily_rolls WHERE pair_id = OLD.id;
  DELETE FROM daily_completions WHERE pair_id = OLD.id;
  DELETE FROM member_stats WHERE pair_id = OLD.id;
  DELETE FROM quotes WHERE pair_id = OLD.id;
  DELETE FROM places WHERE pair_id = OLD.id;
  DELETE FROM trips WHERE pair_id = OLD.id;
  DELETE FROM goal_items WHERE pair_id = OLD.id;
  DELETE FROM goals WHERE pair_id = OLD.id;
  DELETE FROM movie_group_items WHERE pair_id = OLD.id;
  DELETE FROM movie_groups WHERE pair_id = OLD.id;
  DELETE FROM movie_ratings WHERE movie_id IN (SELECT id FROM movies WHERE pair_id = OLD.id);
  DELETE FROM movies WHERE pair_id = OLD.id;
  DELETE FROM savings_deposits WHERE saving_id IN (SELECT id FROM savings WHERE pair_id = OLD.id);
  DELETE FROM savings WHERE pair_id = OLD.id;
  DELETE FROM contact_phones WHERE contact_id IN (SELECT id FROM contacts WHERE pair_id = OLD.id);
  DELETE FROM contacts WHERE pair_id = OLD.id;
  DELETE FROM pair_members WHERE pair_id = OLD.id;
  DELETE FROM photo_upload_chunks WHERE upload_id IN (SELECT id FROM photo_uploads WHERE pair_id = OLD.id);
  DELETE FROM photo_uploads WHERE pair_id = OLD.id;
  DELETE FROM memory_attachment_chunks WHERE attachment_id IN (SELECT id FROM memory_attachments WHERE pair_id = OLD.id);
  DELETE FROM memory_attachments WHERE pair_id = OLD.id;
  DELETE FROM memory_attachment_upload_chunks WHERE upload_id IN (SELECT id FROM memory_attachment_uploads WHERE pair_id = OLD.id);
  DELETE FROM memory_attachment_uploads WHERE pair_id = OLD.id;
  UPDATE users SET pair_id=NULL, role='a', partner_custom_name=NULL WHERE pair_id = OLD.id;
END`,
  },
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
  // --- Referential cleanup: no FK enforcement on Telegram Serverless --------
  // PostgreSQL-style cascades do not exist here, so
  // deleting a parent row removes its children atomically in the same SQL
  // command. Explicit deletes in worker code stay as they are.

  {
    name: 'movies_after_delete_cleanup',
    sql: `CREATE TRIGGER IF NOT EXISTS movies_after_delete_cleanup
AFTER DELETE ON movies
BEGIN
  DELETE FROM movie_ratings WHERE movie_id = OLD.id;
  DELETE FROM movie_group_items WHERE movie_id = OLD.id;
END`,
  },
  {
    name: 'movie_groups_after_delete_cleanup',
    sql: `CREATE TRIGGER IF NOT EXISTS movie_groups_after_delete_cleanup
AFTER DELETE ON movie_groups
BEGIN
  DELETE FROM movie_group_items WHERE group_id = OLD.id;
END`,
  },
  {
    name: 'memories_after_delete_cleanup',
    sql: `CREATE TRIGGER IF NOT EXISTS memories_after_delete_cleanup
AFTER DELETE ON memories
BEGIN
  DELETE FROM photo_data_chunks WHERE photo_id IN (SELECT id FROM photos WHERE entity_type='memory' AND entity_id=OLD.id);
  DELETE FROM photos WHERE entity_type='memory' AND entity_id=OLD.id;
  DELETE FROM memory_attachment_chunks WHERE attachment_id IN (SELECT id FROM memory_attachments WHERE memory_id=OLD.id);
  DELETE FROM memory_attachments WHERE memory_id=OLD.id;
  DELETE FROM memory_attachment_upload_chunks WHERE upload_id IN (SELECT id FROM memory_attachment_uploads WHERE memory_id=OLD.id);
  DELETE FROM memory_attachment_uploads WHERE memory_id=OLD.id;
END`,
  },
  {
    name: 'wishes_after_delete_cleanup',
    sql: `CREATE TRIGGER IF NOT EXISTS wishes_after_delete_cleanup
AFTER DELETE ON wishes
BEGIN
  DELETE FROM photo_data_chunks WHERE photo_id IN (SELECT id FROM photos WHERE entity_type='wish' AND entity_id=OLD.id);
  DELETE FROM photos WHERE entity_type='wish' AND entity_id=OLD.id;
END`,
  },
  {
    name: 'goals_after_delete_cleanup',
    sql: `CREATE TRIGGER IF NOT EXISTS goals_after_delete_cleanup
AFTER DELETE ON goals
BEGIN
  DELETE FROM goal_items WHERE goal_id = OLD.id;
END`,
  },
  {
    name: 'savings_after_delete_cleanup',
    sql: `CREATE TRIGGER IF NOT EXISTS savings_after_delete_cleanup
AFTER DELETE ON savings
BEGIN
  DELETE FROM savings_deposits WHERE saving_id = OLD.id;
END`,
  },
  {
    name: 'contacts_after_delete_cleanup',
    sql: `CREATE TRIGGER IF NOT EXISTS contacts_after_delete_cleanup
AFTER DELETE ON contacts
BEGIN
  DELETE FROM contact_phones WHERE contact_id = OLD.id;
END`,
  },
  {
    name: 'cycle_meds_after_delete_cleanup',
    sql: `CREATE TRIGGER IF NOT EXISTS cycle_meds_after_delete_cleanup
AFTER DELETE ON cycle_meds
BEGIN
  DELETE FROM cycle_med_logs WHERE med_id = OLD.id;
END`,
  },
  {
    name: 'health_meds_after_delete_cleanup',
    sql: `CREATE TRIGGER IF NOT EXISTS health_meds_after_delete_cleanup
AFTER DELETE ON health_meds
BEGIN
  DELETE FROM health_med_logs WHERE med_id = OLD.id;
END`,
  },
];

export function normalizeTriggerSql(sql) {
  return String(sql || '')
    .replace(/^\s*CREATE\s+TRIGGER\s+IF\s+NOT\s+EXISTS\s+/i, 'CREATE TRIGGER ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function auditTriggerDefinitions(rows) {
  const installed = new Map((rows || []).map((row) => [row.name, normalizeTriggerSql(row.sql)]));
  const missing = [];
  const outdated = [];
  for (const trigger of TRIGGERS) {
    if (!installed.has(trigger.name)) missing.push(trigger.name);
    else if (installed.get(trigger.name) !== normalizeTriggerSql(trigger.sql)) outdated.push(trigger.name);
  }
  return { missing, outdated, ok: missing.length === 0 && outdated.length === 0 };
}
