// Уведомление партнёра о входе в пространство или выходе из него.
// enqueue — из joinPair/leavePair: ответ Mini App не ждёт Telegram Bot API.
import { makeEnvAsync } from '../lib/env.js';
import { deliverPresenceNotice } from '../lib/worker.js';

export default async function (input) {
  const tgId = Number(input?.tgId);
  if (!Number.isSafeInteger(tgId) || tgId <= 0) return;
  const mode = input?.mode === "joined" ? "joined" : "left";
  const env = await makeEnvAsync();
  await deliverPresenceNotice(env, tgId, mode, String(input?.name || ""));
}
