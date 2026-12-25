// 15-minute cron tick: morning digests, Flo and health reminders, cleanup of
// expired rate-limit and action-token rows — the Serverless replacement for
// the Worker `scheduled()` handler. Each job is isolated so one failure never
// skips the rest.

import { sendDigests, sendCycleReminders, sendHealthReminders } from '../lib/worker.js';
import { makeEnvAsync } from '../lib/env.js';
import { verifyTriggers } from '../lib/triggers.js';

export default async function () {
  // Cron is the production preflight: invariants that used to rely on an atomic batch
  // transactions cannot work without the database triggers.
  await verifyTriggers();
  const env = await makeEnvAsync();

  try {
    await sendDigests(env);
  } catch (error) {
    console.error('digests failed', error);
  }

  try {
    const stamp = Math.floor(Date.now() / 1000);
    for (const [query, binds] of [
      ['DELETE FROM rate_limits WHERE expires_at <= ?', stamp],
      ['DELETE FROM telegram_action_tokens WHERE expires_at <= ?', stamp],
      ['DELETE FROM telegram_notification_widgets WHERE expires_at <= ?', stamp],
    ]) {
      await env.DB.prepare(query).bind(binds).run();
    }
  } catch (error) {
    console.error('rate_limits cleanup failed', error);
  }

  try {
    await sendCycleReminders(env);
  } catch (error) {
    console.error('cycle reminders failed', error);
  }

  try {
    await sendHealthReminders(env);
  } catch (error) {
    console.error('health reminders failed', error);
  }
}
