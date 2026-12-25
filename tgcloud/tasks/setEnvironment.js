// Marks the current database environment in app_meta (`test` or `production`).
// Diagnostic write tasks refuse to run unless this marker is `test`.
import { D1 } from '../lib/db.js';

export default async function (input = {}) {
  const environment = typeof input.environment === 'string' ? input.environment.trim() : '';
  if (!['test', 'production'].includes(environment)) {
    throw new Error('Pass {"environment":"test"} or {"environment":"production"}');
  }
  await D1.prepare("INSERT INTO app_meta(key,value) VALUES('environment',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value")
    .bind(environment).run();
  console.log('ENVIRONMENT SET', environment);
  return { environment };
}
