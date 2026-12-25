import { requireTestWrite } from '../lib/test-guard.js';
import { db } from 'sdk';
import apiEndpoint from '../endpoints/api.js';

const USER_ID = 1218491598;

async function call(row, path, query = {}) {
  const tgUser = { id: row.tg_id, first_name: row.display_name, username: row.username || undefined, photo_url: row.photo_url || undefined };
  try {
    const res = await apiEndpoint(
      { path, method: 'GET', query, timezone: row.timezone },
      { initData: { user: tgUser } }
    );
    const kind = Array.isArray(res) ? `array(${res.length})` : `object(${Object.keys(res || {}).slice(0, 12).join(',')})`;
    return { ok: true, kind };
  } catch (error) {
    const p = error?.parameters || {};
    return { ok: false, code: p.code || error?.name, status: p.status || error?.code, message: error?.message };
  }
}

export default async function (input) {
  await requireTestWrite(input);
  const row = await db.get('SELECT * FROM users WHERE tg_id = :p1', { ':p1': USER_ID });
  const checks = [
    ['/api/contacts', {}],
    ['/api/notes', {}],
    ['/api/health/meds', {}],
    ['/api/cycle/partner', {}],
    ['/api/cycle/state', {}],
    ['/api/cycle/history', {}],
    ['/api/cycle/stats', {}],
    ['/api/archive', { type: 'done_tasks', page: '1' }],
    ['/api/archive', { type: 'memories', page: '1' }],
    ['/api/archive', { type: 'dates', page: '1' }],
    ['/api/archive', { type: 'birthdays', page: '1' }],
    ['/api/archive', { type: 'wishes', page: '1' }],
    ['/api/archive', { type: 'private_wishes', page: '1' }],
    ['/api/archive', { type: 'quotes', page: '1' }],
    ['/api/archive', { type: 'places', page: '1' }],
    ['/api/archive', { type: 'trips', page: '1' }],
    ['/api/archive', { type: 'goals', page: '1' }],
    ['/api/archive', { type: 'done_goals', page: '1' }],
    ['/api/archive', { type: 'movies', page: '1' }],
    ['/api/archive', { type: 'watched_movies', page: '1' }],
    ['/api/archive', { type: 'savings', page: '1' }],
    ['/api/archive', { type: 'bogus', page: '1' }],
    ['/api/unknown', {}],
  ];
  const out = {};
  for (const [path, query] of checks) {
    out[`${path}?${query.type || ''}`] = await call(row, path, query);
  }
  for (const [k, v] of Object.entries(out)) console.log(k, JSON.stringify(v));
  return out;
}
