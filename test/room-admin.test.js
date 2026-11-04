// A room always has an admin: only they can run its comparisons, change its rules or delete it.
// When the admin leaves, the member who has been there longest takes over; the last one out
// deletes the vault, once the page has said so; a room emptied before this goes to the next who
// joins; and rooms stranded before this are handed on at boot.
import { it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startApp, startPostgres, compareAndWait } from './helpers.js';

let db;
let app;
before(async () => {
  db = await startPostgres();
  app = await startApp({ db });
});
after(async () => {
  await app?.stop();
  await db?.stop();
});

const roles = async (who, group) =>
  (await who.as('GET', `/api/groups/${group.id}`)).body.group.members.map((m) => [m.central_user_id, m.role]);

async function roomWith(n) {
  const admin = await app.user();
  const group = (await admin.as('POST', '/api/groups', { name: 'Room' })).body.group;
  const members = [];
  for (let i = 0; i < n; i++) {
    const m = await app.user();
    assert.equal((await m.as('POST', '/api/groups/join', { code: group.join_code })).status, 201);
    members.push(m);
  }
  return { admin, group, members };
}

it('when the room admin leaves, the member who joined first takes over, and can run the room', async () => {
  const { admin, group, members: [ann, bob] } = await roomWith(2);
  assert.equal((await admin.as('DELETE', `/api/groups/${group.id}/leave`)).status, 200);

  assert.deepEqual(await roles(bob, group), [[ann.user.central_user_id, 'admin'], [bob.user.central_user_id, 'member']]);
  assert.equal((await admin.as('GET', `/api/groups/${group.id}`)).status, 403, 'the old admin is out');
  assert.equal((await bob.as('PUT', `/api/groups/${group.id}`, { name: 'Mine now' })).status, 403);
  assert.equal((await ann.as('PUT', `/api/groups/${group.id}`, { room_config: { deniability: 0 } })).status, 200);

  // Ann runs a comparison on her own key.
  await ann.as('PUT', '/api/ai/config', { provider: 'openai', api_key: 'sk-ann' });
  for (const [who, text] of [[ann, 'I have an alpha secret'], [bob, 'So do I, an alpha one']]) {
    const id = (await who.as('POST', `/api/secrets/group/${group.id}`, { content: text })).body.secret.id;
    await who.as('PATCH', `/api/secrets/${id}/submit`);
  }
  app.openai.calls.length = 0;
  const run = await compareAndWait(ann.as, group.id);
  assert.equal(run.status, 202);
  assert.equal(run.body.matches.length, 1);
  assert.ok(app.openai.calls.every((c) => c.authorization === 'Bearer sk-ann'));
});

it('a member leaving leaves the admin as they were', async () => {
  const { admin, group, members: [ann, bob] } = await roomWith(2);
  assert.equal((await ann.as('DELETE', `/api/groups/${group.id}/leave`)).status, 200);
  assert.deepEqual(await roles(admin, group), [[admin.user.central_user_id, 'admin'], [bob.user.central_user_id, 'member']]);
});

it('the last one out deletes the vault, but only when the page said it would', async () => {
  const { admin, group } = await roomWith(0);
  const secretId = (await admin.as('POST', `/api/secrets/group/${group.id}`, { content: 'mine alone' })).body.secret.id;
  const leave = (body) => admin.as('DELETE', `/api/groups/${group.id}/leave`, body);

  // The page offered "becomes its admin" (everyone else left since): nothing happens.
  const refused = await leave({ deleteIfLast: false });
  assert.equal(refused.status, 409);
  assert.match(refused.body.error, /would delete it/);
  assert.equal((await leave()).status, 409, 'no word from the page at all');
  assert.deepEqual(await roles(admin, group), [[admin.user.central_user_id, 'admin']]);

  // The page said leaving deletes it.
  const gone = await leave({ deleteIfLast: true });
  assert.equal(gone.status, 200);
  assert.equal(gone.body.deleted, true);
  assert.equal((await db.query('SELECT 1 FROM groups WHERE id = $1', [group.id])).rows.length, 0);
  assert.equal((await db.query('SELECT 1 FROM secrets WHERE id = $1', [secretId])).rows.length, 0);
  assert.deepEqual((await admin.as('GET', '/api/groups')).body.groups.filter((g) => g.id === group.id), []);
});

it('a room admin who says "delete if last" with others still there only hands the room on', async () => {
  const { admin, group, members: [ann] } = await roomWith(1);
  const res = await admin.as('DELETE', `/api/groups/${group.id}/leave`, { deleteIfLast: true });
  assert.equal(res.status, 200);
  assert.ok(!res.body.deleted);
  assert.deepEqual(await roles(ann, group), [[ann.user.central_user_id, 'admin']]);
});

it('a room everyone left before this goes to the next who joins, and only to them', async () => {
  const { admin, group } = await roomWith(0);
  // How the last one out used to leave a room: empty, and still there.
  await db.query('DELETE FROM group_members WHERE group_id = $1', [group.id]);
  assert.equal((await admin.as('GET', `/api/groups/${group.id}`)).status, 403);

  const [cat, dan] = [await app.user(), await app.user()];
  assert.equal((await cat.as('POST', '/api/groups/join', { code: group.join_code })).status, 201);
  assert.equal((await dan.as('POST', '/api/groups/join', { code: group.join_code })).status, 201);
  assert.deepEqual(await roles(dan, group), [[cat.user.central_user_id, 'admin'], [dan.user.central_user_id, 'member']]);
});

it('a room stranded before this, with members but no admin, is handed to its longest member at boot', async () => {
  const { group, members: [ann, bob] } = await roomWith(2);
  const { group: fine, admin: fineAdmin, members: [eve] } = await roomWith(1);
  // How a room looked after its admin left, before leaving handed it on.
  await db.query("DELETE FROM group_members WHERE group_id = $1 AND role = 'admin'", [group.id]);

  await app.stop();
  app = await startApp({ db });
  const reload = (who) => ({ ...who, as: (method, url, body) => app.request(method, url, { token: who.token, body }) });

  assert.deepEqual(await roles(reload(bob), group), [[ann.user.central_user_id, 'admin'], [bob.user.central_user_id, 'member']]);
  assert.deepEqual(await roles(reload(eve), fine), [[fineAdmin.user.central_user_id, 'admin'], [eve.user.central_user_id, 'member']], 'a room with an admin is left alone');
});
