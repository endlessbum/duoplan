// Environment object for the ported worker core (`lib/worker.js`).
//
// On Telegram Serverless the database comes from the SQLite-compatible facade
// and the bot API is reached through the SDK. Non-secret constants live here; runtime
// configuration that differs per deployment (owner ids, third-party API keys)
// is stored in the platform `kv` store and loaded asynchronously, so no
// personal ids or secrets are committed to the repository. API keys are
// optional secrets; the platform has no dedicated secret manager, so they are
// never passed through CLI arguments and are loaded only if manually stored.

import { kv } from 'sdk';
import { D1 } from './db.js';

const CONFIG_KEYS = {
  OWNER_IDS: 'config:owner_ids',
  OMDB_API_KEY: 'config:omdb_api_key',
  TMDB_API_KEY: 'config:tmdb_api_key',
};

export function makeEnv(overrides = {}) {
  return {
    DB: D1,
    BOT_USERNAME: 'duoplanbot',
    BOT_NAME: 'DuoPlan',
    APP_ORIGIN: 'https://app9029409841.tgcloud.ai',
    // Приватный режим: доступ только владельцам и
    // приглашённым участникам пары. Пустой OWNER_IDS = 503 (fail closed).
    PRIVATE_BOT: 'true',
    // Schema is managed by tgcloud (`npx tgcloud migrate`), not by runtime DDL.
    __skipSchema: true,
    ...overrides,
  };
}

export async function loadRuntimeConfig() {
  const values = {};
  try {
    const [ownerIds, omdb, tmdb] = await Promise.all([
      kv.get(CONFIG_KEYS.OWNER_IDS),
      kv.get(CONFIG_KEYS.OMDB_API_KEY),
      kv.get(CONFIG_KEYS.TMDB_API_KEY),
    ]);
    if (typeof ownerIds === 'string' && ownerIds.trim()) values.OWNER_IDS = ownerIds.trim();
    if (typeof omdb === 'string' && omdb.trim()) values.OMDB_API_KEY = omdb.trim();
    if (typeof tmdb === 'string' && tmdb.trim()) values.TMDB_API_KEY = tmdb.trim();
  } catch (error) {
    // A missing or unavailable KV must not crash read-only paths: the private
    // gate stays closed until OWNER_IDS is configured, API keys fall back to
    // the existing no-key behaviour.
    console.error('runtime config load failed', String(error?.message || error));
  }
  return values;
}

export async function makeEnvAsync(overrides = {}) {
  const config = await loadRuntimeConfig();
  return makeEnv({ ...config, ...overrides });
}
