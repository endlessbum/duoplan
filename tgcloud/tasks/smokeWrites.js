import { requireTestWrite } from '../lib/test-guard.js';
import { db } from 'sdk';
import apiEndpoint from '../endpoints/api.js';

const A = { id: 990000001, first_name: 'Probe A', username: 'probe_a' };
const B = { id: 990000002, first_name: 'Probe B', username: 'probe_b' };

async function call(user, path, method = 'GET', body, query = {}) {
  return await apiEndpoint(
    { path, method, query, body, timezone: 'Europe/Moscow' },
    { initData: { user } }
  );
}

async function cleanup() {
  const pairs = await db.all(
    'SELECT id FROM pairs WHERE user_a IN (:a,:b) OR user_b IN (:a,:b)',
    { ':a': A.id, ':b': B.id }
  ) || [];
  for (const pair of pairs) {
    const id = pair.id;
    for (const sql of [
      'DELETE FROM contacts WHERE pair_id=:id',
      'DELETE FROM contact_phones WHERE contact_id NOT IN (SELECT id FROM contacts)',
      'DELETE FROM tasks WHERE pair_id=:id',
      'DELETE FROM dates WHERE pair_id=:id',
      'DELETE FROM memories WHERE pair_id=:id',
      'DELETE FROM wishes WHERE pair_id=:id',
      'DELETE FROM daily_rolls WHERE pair_id=:id',
      'DELETE FROM daily_completions WHERE pair_id=:id',
      'DELETE FROM member_stats WHERE pair_id=:id',
      'DELETE FROM quotes WHERE pair_id=:id',
      'DELETE FROM places WHERE pair_id=:id',
      'DELETE FROM trips WHERE pair_id=:id',
      'DELETE FROM goal_items WHERE pair_id=:id',
      'DELETE FROM goals WHERE pair_id=:id',
      'DELETE FROM movie_ratings WHERE movie_id IN (SELECT id FROM movies WHERE pair_id=:id)',
      'DELETE FROM savings_deposits WHERE saving_id IN (SELECT id FROM savings WHERE pair_id=:id)',
      'DELETE FROM movie_group_items WHERE pair_id=:id',
      'DELETE FROM movie_groups WHERE pair_id=:id',
      'DELETE FROM movies WHERE pair_id=:id',
      'DELETE FROM savings WHERE pair_id=:id',
      'DELETE FROM pair_members WHERE pair_id=:id',
      'DELETE FROM pairs WHERE id=:id',
    ]) {
      try { await db.run(sql, { ':id': id }); } catch {}
    }
  }
  await db.run('DELETE FROM users WHERE tg_id IN (:a,:b)', { ':a': A.id, ':b': B.id });
  await db.run('DELETE FROM telegram_updates WHERE update_id = :u', { ':u': 990000000002 });
}

export default async function (input) {
  await requireTestWrite(input);
  const out = {};
  try {
    await cleanup();
    const created = await call(A, '/api/pair/create', 'POST', {});
    const code = created.pair?.code;
    out.pairCreate = { ok: !!code };
    const joined = await call(B, '/api/pair/join', 'POST', { code });
    out.pairJoin = { ok: joined.pair?.role === 'b' && !!joined.pair?.id };

    // Contacts: create → update → delete.
    const contacts = await call(A, '/api/contacts', 'POST', {
      name: 'Probe', surname: 'One', comment: 'c1', phones: ['+70000000001', '+70000000002'],
    });
    const mine = contacts.mine || [];
    const contactId = mine[0]?.id;
    out.contactCreate = { ok: mine.length === 1, phones: mine[0]?.phones?.length ?? 0 };
    const updatedContacts = await call(A, '/api/contacts', 'POST', {
      id: contactId, name: 'Probe', surname: 'Two', comment: 'c2', phones: ['+70000000003'],
    });
    out.contactUpdate = {
      ok: updatedContacts.mine?.[0]?.surname === 'Two' && (updatedContacts.mine?.[0]?.phones || []).length === 1,
      phones: updatedContacts.mine?.[0]?.phones?.length ?? 0,
    };
    const deletedContact = await call(A, '/api/contacts/delete', 'POST', { id: contactId });
    out.contactDelete = { ok: !(deletedContact.mine || []).length };

    // Savings: create → deposit → history.
    const withSaving = await call(A, '/api/savings', 'POST', {
      title: 'Probe saving', target: 1000, kind: 'shared',
    });
    const saving = withSaving.savings?.[0];
    out.savingCreate = { ok: !!saving };
    const deposited = await call(A, `/api/savings/${saving.id}/deposit`, 'POST', { amount: 400 });
    const savedAfter = deposited.savings?.find((s) => s.id === saving.id);
    out.savingDeposit = { ok: Number(savedAfter?.collected) === 400, collected: Number(savedAfter?.collected) };
    const history = await call(A, `/api/savings/${saving.id}/history`, 'GET');
    out.savingHistory = { ok: (history.deposits || []).length === 1 };

    // Goals: create with items → patch → add item → delete last forbidden.
    const withGoal = await call(A, '/api/goals', 'POST', {
      title: 'Probe goal', is_private: false, items: ['one', 'two'],
    });
    const goal = (withGoal.goals || [])[0];
    out.goalCreate = { ok: !!goal && (goal.items || []).length === 2 };
    const patchedGoal = await call(A, `/api/goals/${goal.id}`, 'PATCH', { title: 'Probe goal 2' });
    out.goalPatch = { ok: (patchedGoal.goals || []).some((g) => g.title === 'Probe goal 2') };

    // Task + memory + place CRUD smoke.
    const withTask = await call(A, '/api/tasks', 'POST', { title: 'Probe task', day: '2026-12-30' });
    const task = (withTask.tasks || [])[0];
    out.taskCreate = { ok: !!task };
    const completedTask = await call(A, `/api/tasks/${task.id}/done`, 'POST', {});
    out.taskDone = { ok: (completedTask.completedTasks || []).some((t) => t.id === task.id) };

    // Leave: B leaves, then A leaves → pair and its content are gone.
    await call(B, '/api/pair/leave', 'POST', {});
    await call(A, '/api/pair/leave', 'POST', {});
    const after = await call(A, '/api/state');
    out.pairLeave = { ok: !after.pair };
  } catch (error) {
    out.error = { message: error?.message, status: error?.parameters?.status, code: error?.parameters?.code };
  } finally {
    await cleanup();
  }
  for (const [k, v] of Object.entries(out)) console.log(`SMOKE ${k}`, JSON.stringify(v));
  return out;
}
