// Read-only database health diagnostics for pre-release checks.
// Run: npx tgcloud run tasks/schemaHealth '{}'
// This task never modifies data, triggers, tables or configuration.
import { db } from 'sdk';
import { TRIGGERS, auditTriggerDefinitions } from '../lib/triggers-defs.js';

export const EXPECTED_TABLES = [
  'app_meta', 'closed_codes', 'rate_limits', 'users', 'pairs', 'pair_members', 'member_stats',
  'tasks', 'dates', 'daily_rolls', 'daily_completions', 'memories', 'photos', 'photo_data_chunks', 'photo_uploads', 'photo_upload_chunks', 'memory_attachments', 'memory_attachment_chunks', 'memory_attachment_uploads', 'memory_attachment_upload_chunks', 'tags', 'task_tags', 'date_tags', 'memory_tags', 'notes', 'quotes', 'password_vaults', 'password_entries', 'document_entries', 'document_attachments',
  'wishes', 'places', 'trips', 'goals', 'goal_items', 'savings', 'savings_deposits', 'movies',
  'movie_groups', 'movie_group_items', 'movie_ratings', 'cycle_profiles', 'cycle_periods',
  'cycle_logs', 'cycle_measurements', 'cycle_meds', 'cycle_med_logs', 'health_meds',
  'health_med_logs', 'contacts', 'contact_phones', 'notification_log', 'telegram_updates',
  'telegram_action_tokens', 'telegram_notification_widgets',
];

const CRITICAL_COLUMNS = {
  memories: ['id', 'pair_id', 'author_id', 'body', 'day', 'created_at', 'title', 'photo_id'],
  wishes: ['id', 'pair_id', 'owner_id', 'body', 'done', 'done_at', 'created_at', 'url', 'comment', 'is_private', 'shared_at', 'photo_id'],
  photos: ['id', 'pair_id', 'owner_id', 'entity_type', 'entity_id', 'filename', 'extension', 'mime_type', 'size', 'sha256', 'data', 'operation_id', 'created_at'],
  photo_data_chunks: ['photo_id', 'chunk_index', 'size', 'data'],
  photo_uploads: ['id', 'owner_id', 'pair_id', 'entity_type', 'entity_id', 'filename', 'extension', 'mime_type', 'size', 'chunk_size', 'total_chunks', 'sha256', 'operation_id', 'status', 'result_photo_id', 'result_json', 'started_at', 'completed_at', 'created_at', 'expires_at'],
  photo_upload_chunks: ['upload_id', 'chunk_index', 'size', 'data'],
  daily_rolls: ['pair_id', 'day', 'daily_value'],
};

async function rows(sql, binds) {
  try {
    return (await db.all(sql, binds)) || [];
  } catch {
    return null;
  }
}

async function one(sql, binds) {
  try {
    return await db.get(sql, binds);
  } catch {
    return null;
  }
}

export default async function () {
  const issues = [];
  const tables = await rows("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name") || [];
  const tableNames = tables.map((row) => row.name);
  for (const name of EXPECTED_TABLES) {
    if (!tableNames.includes(name)) issues.push({ code: 'MISSING_TABLE', table: name });
  }
  for (const name of tableNames) {
    if (!EXPECTED_TABLES.includes(name)) issues.push({ code: 'EXTRA_TABLE', table: name });
  }

  for (const [table, expected] of Object.entries(CRITICAL_COLUMNS)) {
    if (!tableNames.includes(table)) continue;
    const info = await rows(`PRAGMA table_info("${table}")`) || [];
    const actual = info.map((row) => row.name);
    for (const column of expected) {
      if (!actual.includes(column)) issues.push({ code: 'MISSING_COLUMN', table, column });
    }
    for (const column of actual) {
      if (!expected.includes(column)) issues.push({ code: 'EXTRA_COLUMN', table, column });
    }
  }

  const triggers = await rows("SELECT name, sql FROM sqlite_master WHERE type='trigger' ORDER BY name") || [];
  const audit = auditTriggerDefinitions(triggers);
  for (const name of audit.missing) issues.push({ code: 'MISSING_TRIGGER', trigger: name });
  for (const name of audit.outdated) issues.push({ code: 'OUTDATED_TRIGGER', trigger: name });
  const expectedTriggers = new Set(TRIGGERS.map((trigger) => trigger.name));
  for (const row of triggers) {
    if (!expectedTriggers.has(row.name)) issues.push({ code: 'EXTRA_TRIGGER', trigger: row.name });
  }

  const orphanChecks = [
    ['ORPHAN_SAVINGS_DEPOSITS', 'SELECT COUNT(*) AS n FROM savings_deposits d WHERE NOT EXISTS (SELECT 1 FROM savings s WHERE s.id = d.saving_id)'],
    ['ORPHAN_MEMORY_PHOTOS', "SELECT COUNT(*) AS n FROM photos p WHERE p.entity_type='memory' AND NOT EXISTS (SELECT 1 FROM memories m WHERE m.id = p.entity_id)"],
    ['ORPHAN_WISH_PHOTOS', "SELECT COUNT(*) AS n FROM photos p WHERE p.entity_type='wish' AND NOT EXISTS (SELECT 1 FROM wishes w WHERE w.id = p.entity_id)"],
    ['ORPHAN_PHOTO_CHUNKS', "SELECT COUNT(*) AS n FROM photo_data_chunks c WHERE NOT EXISTS (SELECT 1 FROM photos p WHERE p.id = c.photo_id)"],
    ['ORPHAN_PAIR_MEMBERS', 'SELECT COUNT(*) AS n FROM pair_members pm WHERE NOT EXISTS (SELECT 1 FROM pairs p WHERE p.id = pm.pair_id)'],
    ['ORPHAN_USER_PAIR', 'SELECT COUNT(*) AS n FROM users u WHERE u.pair_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM pairs p WHERE p.id = u.pair_id)'],
    ['ORPHAN_PAIR_USERS', 'SELECT COUNT(*) AS n FROM pairs p WHERE p.user_a IS NOT NULL AND NOT EXISTS (SELECT 1 FROM users u WHERE u.tg_id = p.user_a)'],
  ];
  const counts = {};
  for (const [code, sql] of orphanChecks) {
    const row = await one(sql);
    if (!row) {
      issues.push({ code: 'ORPHAN_CHECK_UNAVAILABLE', check: code });
      continue;
    }
    const n = Number(row.n || 0);
    counts[code] = n;
    if (n > 0) issues.push({ code, count: n });
  }

  const result = {
    ok: issues.length === 0,
    expectedTables: EXPECTED_TABLES.length,
    actualTables: tableNames.length,
    expectedTriggers: TRIGGERS.length,
    actualTriggers: triggers.length,
    issues,
    counts,
  };
  console.log('SCHEMA HEALTH', JSON.stringify(result));
  return result;
}
