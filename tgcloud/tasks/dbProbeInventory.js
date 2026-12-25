import { requireTestWrite } from '../lib/test-guard.js';
import { db } from 'sdk';

export default async function (input) {
  await requireTestWrite(input);
  const triggers = await db.all(`SELECT name FROM sqlite_master WHERE type='trigger' ORDER BY name`);
  const tables = await db.all(`SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE 'duoplan_probe_%' ORDER BY name`);
  const counts = {};
  for (const { name } of tables) {
    try {
      const row = await db.get(`SELECT COUNT(*) AS n FROM "${name}"`);
      counts[name] = Number(row?.n ?? -1);
    } catch (e) {
      counts[name] = String(e?.message || e);
    }
  }
  const nonEmpty = Object.fromEntries(Object.entries(counts).filter(([, n]) => n !== 0));
  console.log('TRIGGERS', JSON.stringify(triggers));
  console.log('TABLE_COUNT', tables.length);
  console.log('NON_EMPTY', JSON.stringify(nonEmpty));
  return { triggers, tableCount: tables.length, nonEmpty };
}
