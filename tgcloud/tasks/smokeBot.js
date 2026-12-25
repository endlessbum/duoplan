import { requireTestWrite } from '../lib/test-guard.js';
import { db } from 'sdk';
import { processUpdate } from '../lib/bot.js';

export default async function (input) {
  await requireTestWrite(input);
  const updateId = 990000000001;
  const result = await processUpdate({
    update: {
      update_id: updateId,
      message: { chat: { id: 1, type: 'group' }, from: { id: 1 }, text: 'probe' },
    },
  });
  const row = await db.get('SELECT update_id FROM telegram_updates WHERE update_id = :p1', { ':p1': updateId });
  await db.run('DELETE FROM telegram_updates WHERE update_id = :p1', { ':p1': updateId });
  console.log('BOT_PROBE', JSON.stringify({ result, dedupRecorded: !!row }));
  return { dedupRecorded: !!row };
}
