import { ensureTriggers, listTriggers, TRIGGERS, verifyTriggers } from '../lib/triggers.js';

export default async function () {
  await ensureTriggers();
  await verifyTriggers();
  const installed = (await listTriggers()).map((row) => row.name).filter((name) =>
    TRIGGERS.some((trigger) => trigger.name === name));

  const result = {
    expected: TRIGGERS.map((t) => t.name),
    installed,
  };

  console.log('TRIGGERS INSTALLED', JSON.stringify(result));
  return result;
}
