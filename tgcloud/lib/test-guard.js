// Write diagnostics are opt-in AND only run on a database explicitly marked as
// a test environment: `app_meta.environment = 'test'` (see tasks/setEnvironment).
// Passing {"allowTestWrite": true} alone is not enough.
import { D1 } from './db.js';

export const TEST_ENVIRONMENT_MARKER = 'environment';

export async function readEnvironmentMarker() {
  try {
    const row = await D1.prepare("SELECT value FROM app_meta WHERE key='environment'").first();
    return row?.value ? String(row.value) : null;
  } catch {
    return null;
  }
}

export async function requireTestWrite(input) {
  if (!input || input.allowTestWrite !== true) {
    throw new Error('Refused: diagnostic task requires {"allowTestWrite": true} and a test environment');
  }
  const environment = await readEnvironmentMarker();
  if (environment !== 'test') {
    throw new Error(`Refused: database environment is "${environment || 'unset'}", not "test"`);
  }
}
