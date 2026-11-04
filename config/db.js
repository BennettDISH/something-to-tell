import pg from 'pg';
import { encryptionEnabled, encrypt, isEncrypted, tryDecrypt } from './crypto.js';
const { Pool } = pg;

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: process.env.NODE_ENV === 'production' ? { rejectUnauthorized: false } : false,
});

// An idle client can error (database restart, dropped connection). Without a listener
// that 'error' event is unhandled and takes the whole server down; the pool drops the
// broken client and makes a new one on the next query.
pool.on('error', (err) => {
  console.error('Postgres idle client error:', err.message);
});

export async function initDb() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS profiles (
      id SERIAL PRIMARY KEY,
      central_user_id INTEGER UNIQUE NOT NULL,
      username VARCHAR(100) NOT NULL,
      email VARCHAR(255),
      first_name VARCHAR(100),
      last_name VARCHAR(100),
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    );

    -- Central accounts may have no email (the auth-service made it optional), so the local
    -- mirror must accept NULL. Widening only — safe to re-run on every boot.
    ALTER TABLE profiles ALTER COLUMN email DROP NOT NULL;

    CREATE TABLE IF NOT EXISTS ai_configs (
      id SERIAL PRIMARY KEY,
      central_user_id INTEGER NOT NULL REFERENCES profiles(central_user_id) ON DELETE CASCADE,
      provider VARCHAR(50) NOT NULL DEFAULT 'anthropic',
      api_key TEXT NOT NULL,
      model VARCHAR(100),
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      UNIQUE(central_user_id)
    );

    CREATE TABLE IF NOT EXISTS groups (
      id SERIAL PRIMARY KEY,
      name VARCHAR(255) NOT NULL,
      description TEXT,
      join_code VARCHAR(20) UNIQUE NOT NULL,
      ai_prompt TEXT DEFAULT '',
      created_by INTEGER NOT NULL REFERENCES profiles(central_user_id),
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    );

    DO $$ BEGIN
      ALTER TABLE groups ADD COLUMN IF NOT EXISTS ai_prompt TEXT DEFAULT '';
    EXCEPTION WHEN others THEN NULL;
    END $$;

    DO $$ BEGIN
      ALTER TABLE groups ADD COLUMN IF NOT EXISTS room_config JSONB DEFAULT '{}';
    EXCEPTION WHEN others THEN NULL;
    END $$;

    CREATE TABLE IF NOT EXISTS group_members (
      id SERIAL PRIMARY KEY,
      group_id INTEGER NOT NULL REFERENCES groups(id) ON DELETE CASCADE,
      central_user_id INTEGER NOT NULL REFERENCES profiles(central_user_id),
      role VARCHAR(20) DEFAULT 'member',
      joined_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      UNIQUE(group_id, central_user_id)
    );

    CREATE TABLE IF NOT EXISTS secrets (
      id SERIAL PRIMARY KEY,
      group_id INTEGER NOT NULL REFERENCES groups(id) ON DELETE CASCADE,
      central_user_id INTEGER NOT NULL REFERENCES profiles(central_user_id),
      content TEXT NOT NULL,
      status VARCHAR(20) DEFAULT 'sealed',
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS vault_matches (
      id SERIAL PRIMARY KEY,
      group_id INTEGER NOT NULL REFERENCES groups(id) ON DELETE CASCADE,
      secret_a_id INTEGER NOT NULL REFERENCES secrets(id) ON DELETE CASCADE,
      secret_b_id INTEGER NOT NULL REFERENCES secrets(id) ON DELETE CASCADE,
      ai_reasoning TEXT,
      obfuscated_a TEXT[] DEFAULT '{}',
      obfuscated_b TEXT[] DEFAULT '{}',
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      UNIQUE(secret_a_id, secret_b_id)
    );

    CREATE TABLE IF NOT EXISTS comparisons (
      id SERIAL PRIMARY KEY,
      group_id INTEGER NOT NULL REFERENCES groups(id) ON DELETE CASCADE,
      secret_a_id INTEGER NOT NULL REFERENCES secrets(id) ON DELETE CASCADE,
      secret_b_id INTEGER NOT NULL REFERENCES secrets(id) ON DELETE CASCADE,
      matched BOOLEAN NOT NULL DEFAULT FALSE,
      confidence NUMERIC(3,2),
      ai_reasoning TEXT,
      user_summary TEXT,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    );

    -- Every room page and comparison run reads these by room.
    CREATE INDEX IF NOT EXISTS secrets_group_id_idx ON secrets(group_id);
    CREATE INDEX IF NOT EXISTS comparisons_group_id_idx ON comparisons(group_id);
    CREATE INDEX IF NOT EXISTS vault_matches_group_id_idx ON vault_matches(group_id);

    -- A room whose admin left before leaving handed the room on (routes/groups.js) has nobody
    -- who can run it: the member who has been there longest takes over, as on a leave now.
    UPDATE group_members SET role = 'admin' WHERE id IN (
      SELECT DISTINCT ON (group_id) id FROM group_members m
      WHERE NOT EXISTS (SELECT 1 FROM group_members a WHERE a.group_id = m.group_id AND a.role = 'admin')
      ORDER BY group_id, joined_at, id
    );
  `);

  await warnIfStoredRowsUnreadable();
  if (encryptionEnabled) {
    await encryptExistingRows();
  } else if (process.env.NODE_ENV === 'production') {
    console.error(
      '⚠ ENCRYPTION_KEY is not set — saving secrets and AI keys is refused (503) until it is. ' +
      'Set it to enable at-rest encryption; existing rows are encrypted automatically at next boot.'
    );
  } else {
    console.warn(
      '⚠ ENCRYPTION_KEY is not set — secrets and API keys are stored in PLAINTEXT. ' +
      'Set it to enable at-rest encryption; existing rows are encrypted automatically at next boot.'
    );
  }
}

// Every column that holds encrypted values.
const ENCRYPTED_COLUMNS = [
  { table: 'secrets', cols: ['content'] },
  { table: 'ai_configs', cols: ['api_key'] },
  { table: 'vault_matches', cols: ['ai_reasoning', 'obfuscated_a', 'obfuscated_b'] },
  { table: 'comparisons', cols: ['ai_reasoning', 'user_summary'] },
];

// A changed or missing ENCRYPTION_KEY crashes nothing: unreadable rows show a marker and
// compare skips them. So nobody notices, while new rows go in under the new key and the
// database ends up mixed. Say so loudly at boot. Runs before the backfill, so it only sees
// ciphertext that was already there, and it logs counts only, never content.
async function warnIfStoredRowsUnreadable() {
  let unreadable = 0;
  for (const { table, cols } of ENCRYPTED_COLUMNS) {
    const { rows } = await pool.query(`SELECT ${cols.join(', ')} FROM ${table}`);
    for (const row of rows) {
      for (const col of cols) {
        const values = Array.isArray(row[col]) ? row[col] : [row[col]];
        unreadable += values.filter((v) => isEncrypted(v) && !tryDecrypt(v).ok).length;
      }
    }
  }
  if (!unreadable) return;
  console.error(
    encryptionEnabled
      ? `⚠ ENCRYPTION_KEY cannot decrypt ${unreadable} stored value(s) — they were written under a different key. ` +
        'They show as an "[encrypted — …]" marker and comparisons skip them, while new rows are written under the ' +
        'current key. Put the original ENCRYPTION_KEY back.'
      : `⚠ ${unreadable} stored value(s) are encrypted but ENCRYPTION_KEY is not set — they cannot be read until it is.`
  );
}

// One-time (idempotent) backfill: encrypt any plaintext rows left from before
// encryption was enabled. Idempotency lives HERE, not in encrypt() — already-
// ciphertext values are skipped via isEncrypted(), so a user secret that merely
// starts with 'enc:v1:' still gets encrypted like any other plaintext.
// Data volumes are small, so row-at-a-time is fine.
const encryptIfNeeded = (v) => (isEncrypted(v) ? v : encrypt(v));

async function encryptExistingRows() {
  // Advisory lock: two Railway replicas booting together must not both rewrite
  // rows (a concurrent user write could otherwise be read stale and reverted).
  // try_ = non-blocking; the loser simply skips, the winner does the work.
  const { rows: [lock] } = await pool.query('SELECT pg_try_advisory_lock(8724531) AS got');
  if (!lock.got) {
    console.log('[crypto] backfill already running on another instance — skipping');
    return;
  }
  try {
    for (const { table, cols } of ENCRYPTED_COLUMNS) {
      const { rows } = await pool.query(`SELECT id, ${cols.join(', ')} FROM ${table}`);
      let updated = 0;
      for (const row of rows) {
        const patch = {};
        for (const col of cols) {
          const v = row[col];
          const encd = Array.isArray(v) ? v.map(encryptIfNeeded) : encryptIfNeeded(v);
          if (JSON.stringify(encd) !== JSON.stringify(v)) patch[col] = encd;
        }
        const keys = Object.keys(patch);
        if (!keys.length) continue;
        // Guard the write with the value we read: if a user changed the row
        // mid-backfill, their newer (already encrypted) value wins.
        const sets = keys.map((k, i) => `${k} = $${i + 2}`).join(', ');
        const wheres = keys.map((k, i) => `${k} IS NOT DISTINCT FROM $${keys.length + i + 2}`).join(' AND ');
        const { rowCount } = await pool.query(
          `UPDATE ${table} SET ${sets} WHERE id = $1 AND ${wheres}`,
          [row.id, ...keys.map((k) => patch[k]), ...keys.map((k) => row[k])],
        );
        if (rowCount) updated++;
      }
      if (updated) console.log(`[crypto] encrypted ${updated} pre-existing row(s) in ${table}`);
    }
  } finally {
    await pool.query('SELECT pg_advisory_unlock(8724531)');
  }
}

export default pool;
