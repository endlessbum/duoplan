// Environment object for the ported worker core (`lib/worker.js`).
//
// In Cloudflare the Worker got `env` from wrangler bindings. On Telegram
// Serverless the database comes from the D1-compatible facade and the bot API
// is reached through the SDK, so only non-secret configuration lives here.

import { D1 } from './db.js';

export function makeEnv(overrides = {}) {
  return {
    DB: D1,
    BOT_USERNAME: 'duoplanbot',
    BOT_NAME: 'DuoPlan',
    APP_ORIGIN: 'https://app9029409841.tgcloud.ai',
    // Приватный режим как в wrangler.jsonc: доступ только владельцам и
    // приглашённым участникам пары. Пустой OWNER_IDS = 503 (fail closed).
    PRIVATE_BOT: 'true',
    OWNER_IDS: '1218491598',
    // Schema is managed by tgcloud (`npx tgcloud migrate`), not by Worker DDL.
    __skipSchema: true,
    ...overrides,
  };
}
