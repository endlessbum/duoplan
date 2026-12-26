// 15-minute cron tick: morning digests, Flo and health reminders, plus cleanup of
// expired rate-limit, action-token, widget and photo-upload rows. Each job is
// isolated so one failure never skips the rest.
//
// Fail-closed: tasks that rely on DB invariants (triggers) are skipped when
// verifyTriggers() fails; independent maintenance cleanups still run.

import { sendDigests, sendCycleReminders, sendHealthReminders, photoUploadCleanupExpired } from '../lib/worker.js';
import { makeEnvAsync } from '../lib/env.js';
import { verifyTriggers } from '../lib/triggers.js';

function tickId() {
  try { return globalThis.crypto?.randomUUID?.() || `tick-${Date.now()}`; }
  catch { return `tick-${Date.now()}`; }
}

const MAINTENANCE_STALE_SECONDS = 30 * 60;

async function readMaintenanceFlag(env) {
  try {
    const row = await env.DB.prepare("SELECT value FROM app_meta WHERE key='maintenance_triggers'").first();
    if (row?.value !== '1') return '0';
    // Пока флаг включён, любые записи отклоняются fail-closed — зависший
    // флаг нельзя оставлять без алерта в логах cron.
    const sinceRow = await env.DB.prepare("SELECT value FROM app_meta WHERE key='maintenance_triggers_since'").first();
    const since = Number(sinceRow?.value || 0);
    if (since > 0) {
      const age = Math.max(0, Math.floor(Date.now() / 1000) - since);
      console.log('[metric] maintenance_flag_age', JSON.stringify({ since, ageSeconds: age, stale: age >= MAINTENANCE_STALE_SECONDS }));
    }
    return '1';
  } catch {
    return 'unknown';
  }
}

export default async function () {
  const id = tickId();
  const results = {};
  const report = (task, status, detail = null) => {
    results[task] = status;
    console.log('[metric] cron_tick_task', JSON.stringify({
      tickId: id,
      task,
      status,
      ...(detail ? { error: String(detail?.message || detail).slice(0, 300) } : {}),
    }));
  };

  const env = await makeEnvAsync();
  const maintenance = await readMaintenanceFlag(env);
  console.log('[metric] cron_tick_start', JSON.stringify({ tickId: id, maintenance }));

  // Диагностика целостности триггеров: при ошибке зависимые задачи не запускаем.
  let triggersOk = false;
  try {
    await verifyTriggers();
    triggersOk = true;
    report('verifyTriggers', 'success');
  } catch (error) {
    report('verifyTriggers', 'failed', error);
  }

  // Независимые очистки: каждая в своём try/catch и не требует целостности триггеров.
  for (const [task, query] of [
    ['cleanup_rate_limits', 'DELETE FROM rate_limits WHERE expires_at <= ?'],
    ['cleanup_action_tokens', 'DELETE FROM telegram_action_tokens WHERE expires_at <= ?'],
    ['cleanup_notification_widgets', 'DELETE FROM telegram_notification_widgets WHERE expires_at <= ?'],
  ]) {
    try {
      await env.DB.prepare(query).bind(Math.floor(Date.now() / 1000)).run();
      report(task, 'success');
    } catch (error) {
      report(task, 'failed', error);
    }
  }

  // Просроченные чанковые загрузки фото (A-2): BLOB должны иметь конечный срок
  // жизни даже если пользователь больше не открывал Mini App.
  try {
    const removed = await photoUploadCleanupExpired(env, { rethrow: true });
    report('cleanup_photo_uploads', 'success', removed?.error || null);
    if (removed && (Number(removed.uploads) > 0 || Number(removed.chunks) > 0)) {
      console.log('[metric] photo_upload_cleanup', JSON.stringify({
        tickId: id,
        uploads: Number(removed.uploads) || 0,
        chunks: Number(removed.chunks) || 0,
      }));
    }
  } catch (error) {
    report('cleanup_photo_uploads', 'failed', error);
  }

  // Задачи уведомлений полагаются на инварианты БД: при сбое проверки пропускаем.
  for (const [task, run] of [
    ['sendDigests', sendDigests],
    ['sendCycleReminders', sendCycleReminders],
    ['sendHealthReminders', sendHealthReminders],
  ]) {
    if (!triggersOk) {
      report(task, 'skipped');
      continue;
    }
    try {
      await run(env);
      report(task, 'success');
    } catch (error) {
      report(task, 'failed', error);
    }
  }

  console.log('[metric] cron_tick_done', JSON.stringify({
    tickId: id,
    maintenance,
    triggersOk,
    results,
  }));
}
