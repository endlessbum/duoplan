// Stores non-secret deployment configuration in the platform kv store.
// OWNER_IDS is configuration, not a secret; API keys and bot tokens are
// secrets and must never be passed through CLI arguments or task input.
//
//   npx tgcloud run tasks/setConfig '{"ownerIds":"<id1,id2>"}'
//
// Secret values are not handled by this task and are never echoed.
import { kv } from 'sdk';

const SECRET_FIELDS = ['omdbApiKey', 'tmdbApiKey', 'botToken', 'telegramToken', 'webhookSecret'];

export default async function (input = {}) {
  for (const field of SECRET_FIELDS) {
    if (input[field] !== undefined) {
      throw new Error('Secrets must not be passed to setConfig; use the platform-supported manual secret configuration');
    }
  }
  const ownerIds = typeof input.ownerIds === 'string' ? input.ownerIds.trim() : '';
  if (!ownerIds) throw new Error('Nothing to save: pass ownerIds');
  await kv.set('config:owner_ids', ownerIds);
  const updated = ['ownerIds'];
  console.log('CONFIG UPDATED', JSON.stringify(updated));
  return { updated };
}
