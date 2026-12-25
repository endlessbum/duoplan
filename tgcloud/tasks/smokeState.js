import { requireTestWrite } from '../lib/test-guard.js';
import { db } from 'sdk';
import apiEndpoint from '../endpoints/api.js';

export default async function (input) {
  await requireTestWrite(input);
  const row = await db.get('SELECT * FROM users WHERE tg_id = :p1', { ':p1': 1218491598 });
  const tgUser = { id: row.tg_id, first_name: row.display_name, username: row.username || undefined, photo_url: row.photo_url || undefined };
  const res = await apiEndpoint(
    { path: '/api/state', method: 'GET', query: {}, timezone: row.timezone },
    { initData: { user: tgUser } }
  );
  const arrays = {};
  for (const [k, v] of Object.entries(res)) if (Array.isArray(v)) arrays[k] = v.length;
  console.log('TOP_KEYS', Object.keys(res).join(','));
  console.log('ARRAYS', JSON.stringify(arrays));
  console.log('PAIR', JSON.stringify({ id: res.pair?.id, role: res.pair?.role, tz: res.pair?.timezone, together_pts: res.pair?.together_pts, awaiting_return: res.pair?.awaiting_return, bot_username: res.pair?.bot_username }));
  console.log('USER', JSON.stringify({ points: res.user?.points, streak: res.user?.streak, timezone: res.user?.timezone }));
  console.log('STATS', JSON.stringify(res.stats));
  console.log('DAILY', JSON.stringify({ day: res.daily?.day, done: res.daily?.done, partnerDone: res.daily?.partnerDone, completedCount: res.daily?.completedCount, hasAction: !!res.daily?.action }));
  console.log('GROUPS', JSON.stringify(res.movieGroups?.map(g => ({ id: g.id, total: g.total_count, watched: g.watched_count }))));
  console.log('CYCLE_FLAG', JSON.stringify(res.cycle));
  return arrays;
}
