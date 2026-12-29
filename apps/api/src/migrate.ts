import { readdir, readFile } from 'node:fs/promises';
import { pool, tx } from './db.ts';

const dir = new URL('../migrations/', import.meta.url);
await tx(async (db) => {
  await db.query('SELECT pg_advisory_xact_lock(727001)');
  await db.query('CREATE TABLE IF NOT EXISTS _migrations (name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())');
  const done = new Set((await db.query<{ name: string }>('SELECT name FROM _migrations')).rows.map((r) => r.name));
  for (const f of (await readdir(dir)).filter((n) => n.endsWith('.sql')).sort()) {
    if (done.has(f)) continue;
    await db.query(await readFile(new URL(f, dir), 'utf8'));
    await db.query('INSERT INTO _migrations (name) VALUES ($1)', [f]);
    console.log('applied', f);
  }
});
await pool.end();
