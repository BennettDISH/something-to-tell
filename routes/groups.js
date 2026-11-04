import { Router } from 'express';
import crypto from 'crypto';
import pool from '../config/db.js';
import { authenticate } from '../middleware/auth.js';
import { serverError } from '../middleware/errors.js';

const router = Router();

// 16 hex characters (64 bits). Rooms made before this have 8-character codes, which keep
// working: a join looks the code up exactly as stored.
function generateJoinCode() {
  return crypto.randomBytes(8).toString('hex');
}

// A join code is all that keeps a stranger out of a room, and Waypoint accounts cost nothing
// to make (guests are refused here, but anyone can register), so wrong codes are limited per
// client IP rather than per account. Once a client is over the
// limit even a right code is refused, or the limit would still tell a guesser when it hit.
// In-process only, like the one-run-per-room guard in secrets.js: fine while the app runs
// as one instance.
const MAX_FAILED_JOINS = 10;
const FAILED_JOIN_WINDOW_MS = 15 * 60 * 1000;
const failedJoins = new Map(); // ip -> { count, resetAt }

function joinsBlocked(ip, now = Date.now()) {
  const entry = failedJoins.get(ip);
  return !!entry && entry.resetAt > now && entry.count >= MAX_FAILED_JOINS;
}

function recordFailedJoin(ip, now = Date.now()) {
  if (failedJoins.size > 10000) {
    for (const [key, entry] of failedJoins) if (entry.resetAt <= now) failedJoins.delete(key);
  }
  const entry = failedJoins.get(ip);
  if (!entry || entry.resetAt <= now) failedJoins.set(ip, { count: 1, resetAt: now + FAILED_JOIN_WINDOW_MS });
  else entry.count++;
}

// Only a room's admin can run its comparisons, change its rules or delete it, so a room is never
// left without one: when the admin leaves, the member who has been in the room longest takes
// over, and someone who joins a room everyone has left gets it (config/db.js does the same at
// boot for rooms stranded before this). `fn` runs in a transaction that holds the room's row,
// so a leave and a join can't cross and leave nobody in charge; `fn` returning false undoes
// it all (and inRoom answers false).
async function inRoom(groupId, fn) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT id FROM groups WHERE id = $1 FOR UPDATE', [groupId]);
    if ((await fn(client)) === false) {
      await client.query('ROLLBACK');
      return false;
    }
    await client.query(
      `UPDATE group_members SET role = 'admin'
       WHERE id = (SELECT id FROM group_members WHERE group_id = $1 ORDER BY joined_at, id LIMIT 1)
         AND NOT EXISTS (SELECT 1 FROM group_members WHERE group_id = $1 AND role = 'admin')`,
      [groupId]
    );
    await client.query('COMMIT');
    return true;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

// List groups the user belongs to
router.get('/', authenticate, async (req, res) => {
  try {
    const { rows } = await pool.query(
      `SELECT g.*, gm.role,
        (SELECT COUNT(*) FROM group_members WHERE group_id = g.id) as member_count,
        (SELECT COUNT(*) FROM secrets WHERE group_id = g.id AND central_user_id = $1) as my_secrets
       FROM groups g
       JOIN group_members gm ON g.id = gm.group_id
       WHERE gm.central_user_id = $1
       ORDER BY g.created_at DESC`,
      [req.user.central_user_id]
    );
    res.json({ groups: rows });
  } catch (err) {
    serverError(req, res, err);
  }
});

// Get single group with members
router.get('/:id', authenticate, async (req, res) => {
  try {
    const { rows: membership } = await pool.query(
      'SELECT * FROM group_members WHERE group_id = $1 AND central_user_id = $2',
      [req.params.id, req.user.central_user_id]
    );
    if (!membership[0]) return res.status(403).json({ error: 'Not a member of this group' });

    const { rows: [group] } = await pool.query('SELECT * FROM groups WHERE id = $1', [req.params.id]);
    const { rows: members } = await pool.query(
      `SELECT p.central_user_id, p.username, p.first_name, p.last_name, gm.role, gm.joined_at
       FROM group_members gm
       JOIN profiles p ON gm.central_user_id = p.central_user_id
       WHERE gm.group_id = $1
       ORDER BY gm.joined_at`,
      [req.params.id]
    );
    res.json({ group: { ...group, members } });
  } catch (err) {
    serverError(req, res, err);
  }
});

// Create group
router.post('/', authenticate, async (req, res) => {
  try {
    const { name, description } = req.body;
    const joinCode = generateJoinCode();
    const { rows: [group] } = await pool.query(
      'INSERT INTO groups (name, description, join_code, created_by) VALUES ($1,$2,$3,$4) RETURNING *',
      [name, description || '', joinCode, req.user.central_user_id]
    );
    await pool.query(
      'INSERT INTO group_members (group_id, central_user_id, role) VALUES ($1,$2,$3)',
      [group.id, req.user.central_user_id, 'admin']
    );
    res.status(201).json({ group });
  } catch (err) {
    serverError(req, res, err);
  }
});

// Join group by code
router.post('/join', authenticate, async (req, res) => {
  try {
    if (joinsBlocked(req.ip)) {
      return res.status(429).json({ error: 'Too many wrong join codes. Try again in a few minutes.' });
    }
    const { code } = req.body;
    const { rows: [group] } = await pool.query('SELECT * FROM groups WHERE join_code = $1', [code]);
    if (!group) {
      recordFailedJoin(req.ip);
      return res.status(404).json({ error: 'Invalid join code' });
    }

    const { rows: existing } = await pool.query(
      'SELECT * FROM group_members WHERE group_id = $1 AND central_user_id = $2',
      [group.id, req.user.central_user_id]
    );
    if (existing[0]) return res.json({ group, message: 'Already a member' });

    await inRoom(group.id, (client) => client.query(
      'INSERT INTO group_members (group_id, central_user_id) VALUES ($1,$2)',
      [group.id, req.user.central_user_id]
    ));
    res.status(201).json({ group });
  } catch (err) {
    serverError(req, res, err);
  }
});

// Update group settings (admin only)
router.put('/:id', authenticate, async (req, res) => {
  try {
    const { rows: membership } = await pool.query(
      "SELECT * FROM group_members WHERE group_id = $1 AND central_user_id = $2 AND role = 'admin'",
      [req.params.id, req.user.central_user_id]
    );
    if (!membership[0]) return res.status(403).json({ error: 'Only the group admin can update settings' });

    const { name, description, ai_prompt, room_config } = req.body;
    const { rows: [group] } = await pool.query(
      `UPDATE groups SET name = COALESCE($1, name), description = COALESCE($2, description), ai_prompt = COALESCE($3, ai_prompt), room_config = COALESCE($4, room_config)
       WHERE id = $5 RETURNING *`,
      [name, description, ai_prompt, room_config ? JSON.stringify(room_config) : null, req.params.id]
    );
    res.json({ group });
  } catch (err) {
    serverError(req, res, err);
  }
});

// Leave group. A room admin who leaves hands the room to the member who has been in it longest.
// The last one out deletes the vault, with every secret in it, but only when the page asked
// for that ({ deleteIfLast: true }, after saying so): if everyone else left after the page
// said the room would pass to someone, the leave is undone and answers 409 instead.
router.delete('/:id/leave', authenticate, async (req, res) => {
  try {
    const groupId = req.params.id;
    let deleted = false;
    const left = await inRoom(groupId, async (client) => {
      const { rowCount } = await client.query(
        'DELETE FROM group_members WHERE group_id = $1 AND central_user_id = $2',
        [groupId, req.user.central_user_id]
      );
      if (!rowCount) return true;
      const { rows: [{ n }] } = await client.query('SELECT COUNT(*)::int AS n FROM group_members WHERE group_id = $1', [groupId]);
      if (n > 0) return true;
      if (req.body?.deleteIfLast !== true) return false;
      await client.query('DELETE FROM groups WHERE id = $1', [groupId]);
      deleted = true;
      return true;
    });
    if (!left) {
      return res.status(409).json({ error: 'Everyone else has left this vault, so leaving now would delete it. Reload the page to see it as it is.' });
    }
    if (deleted) return res.json({ message: 'Left group and deleted it', deleted: true });
    res.json({ message: 'Left group' });
  } catch (err) {
    serverError(req, res, err);
  }
});

// Delete group (admin only)
router.delete('/:id', authenticate, async (req, res) => {
  try {
    const { rows: membership } = await pool.query(
      "SELECT * FROM group_members WHERE group_id = $1 AND central_user_id = $2 AND role = 'admin'",
      [req.params.id, req.user.central_user_id]
    );
    if (!membership[0]) return res.status(403).json({ error: 'Only the group admin can delete the group' });

    await pool.query('DELETE FROM groups WHERE id = $1', [req.params.id]);
    res.json({ message: 'Group deleted successfully' });
  } catch (err) {
    serverError(req, res, err);
  }
});

export default router;
