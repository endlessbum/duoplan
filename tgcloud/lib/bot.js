// Bot updates on Telegram Serverless.
//
// The ported Worker `webhook()` already owns deduplication, the private-bot
// gate, joins and the notification callbacks. Serverless sends Telegram
// updates straight to `handlers/<type>.js`, so each handler rebuilds the tiny
// request shape `webhook()` expects (secret header + JSON body) and hands the
// full update over.

import { webhook } from './worker.js';
import { makeEnvAsync } from './env.js';

const SERVERLESS_SECRET = 'serverless-handler';

export async function processUpdate(ctx) {
  const update = ctx?.update;
  if (!update || typeof update !== 'object') return { ok: true };
  const env = await makeEnvAsync({ WEBHOOK_SECRET: SERVERLESS_SECRET });
  const request = {
    headers: {
      get: (name) => (String(name).toLowerCase() === 'x-telegram-bot-api-secret-token'
        ? SERVERLESS_SECRET
        : null),
    },
    async json() {
      return update;
    },
  };
  const url = {
    origin: env.APP_ORIGIN,
    pathname: '/telegram/webhook',
    searchParams: { get: () => null },
  };
  return await webhook(request, env, url);
}
