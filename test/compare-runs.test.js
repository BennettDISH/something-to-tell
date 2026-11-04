// Comparison runs as a whole: each one is a string of AI calls on the room admin's key, so it
// answers at once and goes on in the background, and the room admin's page follows it.
import { it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startApp, runEnded, compareAndWait } from './helpers.js';

let app;
before(async () => { app = await startApp(); });
after(async () => { await app?.stop(); });

// A room whose admin has an AI key; each text becomes one new member's submitted secret.
async function room(texts) {
  const admin = await app.user();
  const group = (await admin.as('POST', '/api/groups', { name: 'Room' })).body.group;
  await admin.as('PUT', '/api/ai/config', { provider: 'openai', api_key: 'sk-room-admin' });
  const members = [];
  for (const text of texts) {
    const m = await app.user();
    await m.as('POST', '/api/groups/join', { code: group.join_code });
    const id = (await m.as('POST', `/api/secrets/group/${group.id}`, { content: text })).body.secret.id;
    await m.as('PATCH', `/api/secrets/${id}/submit`);
    members.push(m);
  }
  const url = `/api/secrets/group/${group.id}/compare`;
  return { admin, group, members, url };
}

it('a second run in the same room while one is going gets a 409, not a repeat of every AI call', async () => {
  // Three members with unrelated secrets: three AI calls, half a second apart.
  const r = await room(['I hate cilantro', 'I cried at a car advert', 'I never learned to swim']);
  const compare = () => r.admin.as('POST', r.url);

  app.openai.calls.length = 0;
  const starts = await Promise.all([compare(), compare()]);
  assert.deepEqual(starts.map((s) => s.status).sort(), [202, 409]);
  // Until the first run ends, every further start is refused too.
  assert.equal((await compare()).status, 409);
  const run = await runEnded(r.admin.as, r.group.id);
  assert.equal(run.status, 'done');
  assert.equal(app.openai.calls.length, 3);

  // Once it has finished, the room can run again.
  assert.equal((await compareAndWait(r.admin.as, r.group.id)).status, 202);
});

it('answers before the AI does, and the room admin can follow the run to its end', async () => {
  // "slow": the stand-in AI holds its answer until release().
  const r = await room(['slow: my alpha ferret bit the mailman', 'My alpha ferret stole a sock']);
  const start = await r.admin.as('POST', r.url);
  assert.equal(start.status, 202, 'the start answers while the AI is still thinking');
  assert.equal(start.body.run.status, 'running');
  assert.equal(start.body.run.compared, 2);
  assert.equal(start.body.run.pairs, 1);

  try {
    while (!app.openai.waiting()) await new Promise((resolve) => setTimeout(resolve, 20));
    const going = await r.admin.as('GET', r.url);
    assert.equal(going.status, 200);
    assert.equal(going.body.run.status, 'running');
    assert.equal(going.body.run.done, 0);

    // Members, and anyone else, learn nothing about it.
    assert.equal((await r.members[0].as('GET', r.url)).status, 403);
    assert.equal((await (await app.user()).as('GET', r.url)).status, 403);
  } finally {
    app.openai.release();
  }

  const run = await runEnded(r.admin.as, r.group.id);
  assert.equal(run.status, 'done');
  assert.equal(run.done, 1);
  assert.equal(run.matches.length, 1);
  assert.equal(run.errors, 0);
  assert.ok(run.started_at && run.finished_at);
  const text = JSON.stringify(run);
  for (const word of ['ferret', 'sock', 'mailman']) assert.ok(!text.includes(word), `"${word}" is in the run`);

  // The vault is open for its two members.
  const view = await r.members[1].as('GET', `/api/secrets/group/${r.group.id}`);
  assert.equal(view.body.matches.length, 1);
});

it("a room that hasn't run since the server started has no run to show", async () => {
  const r = await room([]);
  const res = await r.admin.as('GET', r.url);
  assert.equal(res.status, 200);
  assert.equal(res.body.run, null);
});

it('a run that an error of ours stops partway says so, keeps what it wrote, and frees the room', async () => {
  const r = await room(['slow: I hate cilantro', 'I never learned to swim', 'I cried at a car advert']);
  assert.equal((await r.admin.as('POST', r.url)).status, 202);
  // The first pair is with the AI; the database loses a table before the next one.
  while (!app.openai.waiting()) await new Promise((resolve) => setTimeout(resolve, 20));
  await app.db.query('ALTER TABLE vault_matches RENAME TO vault_matches_away');
  let run;
  try {
    app.openai.release();
    run = await runEnded(r.admin.as, r.group.id);
  } finally {
    await app.db.query('ALTER TABLE vault_matches_away RENAME TO vault_matches');
  }
  assert.equal(run.status, 'failed');
  assert.ok(run.finished_at);
  assert.match(app.log(), /\[compare\] the run in group \d+ stopped after/);
  const { rows: [{ n }] } = await app.db.query('SELECT COUNT(*)::int AS n FROM comparisons WHERE group_id = $1', [r.group.id]);
  assert.equal(n, run.done - 1, 'the pairs it finished are kept; the one it stopped on is counted as gone through');
  assert.ok(n < run.pairs, JSON.stringify(run));

  // The next run goes through them all (the slow pairs are let through as they come).
  assert.equal((await r.admin.as('POST', r.url)).status, 202);
  let again;
  do {
    app.openai.release();
    await new Promise((resolve) => setTimeout(resolve, 25));
    again = (await r.admin.as('GET', r.url)).body.run;
  } while (again.status === 'running');
  assert.equal(again.status, 'done');
  assert.equal(again.done, 3);
});

it('one room, however its id is written, is one room to the one-run guard', async () => {
  const r = await room(['slow: I hate cilantro', 'I never learned to swim']);
  assert.equal((await r.admin.as('POST', r.url)).status, 202);
  try {
    while (!app.openai.waiting()) await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal((await r.admin.as('POST', `/api/secrets/group/0${r.group.id}/compare`)).status, 409);
  } finally {
    app.openai.release();
  }
  assert.equal((await runEnded(r.admin.as, r.group.id)).status, 'done');
});
