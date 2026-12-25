import { listTriggers, TRIGGERS, verifyTriggers } from '../lib/triggers.js';

export default async function () {
  const installed = await verifyTriggers();
  const names = (await listTriggers())
    .map((row) => row.name)
    .filter((name) => TRIGGERS.some((trigger) => trigger.name === name));
  const result = { count: names.length, installed: names };
  console.log('TRIGGERS VERIFIED', JSON.stringify(result));
  return result;
}
