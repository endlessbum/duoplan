import { ensureTriggers, listTriggers, TRIGGERS } from '../lib/triggers.js';

export default async function () {
  await ensureTriggers();
  const installed = await listTriggers();
  const names = installed.map((row) => row.name);
  const missing = TRIGGERS.map((t) => t.name).filter((name) => !names.includes(name));

  const result = {
    expected: TRIGGERS.map((t) => t.name),
    installed: names,
    missing,
  };

  console.log('TRIGGERS INSTALLED', JSON.stringify(result));

  if (missing.length) {
    throw new Error('TRIGGERS MISSING: ' + JSON.stringify(missing));
  }

  return result;
}
