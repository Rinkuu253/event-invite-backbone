/** ADMIN_PASSWORD=... npm run create-user -w @undangan/api -- "Nama Tenant" email@kamu.com */
import { pool, tx } from './db.ts';
import { hashPassword } from './security.ts';

const [tenant, email] = process.argv.slice(2);
const password = process.env.ADMIN_PASSWORD ?? '';
if (!tenant || !email || password.length < 12) {
  console.error('Pakai: ADMIN_PASSWORD=<min 12 karakter> create-user "Nama Tenant" email');
  process.exit(1);
}
const hash = await hashPassword(password);
await tx(async (db) => {
  const { rows: [t] } = await db.query<{ id: string }>('INSERT INTO tenants (name) VALUES ($1) RETURNING id', [tenant]);
  await db.query('INSERT INTO users (tenant_id, email, password_hash) VALUES ($1, $2, $3)', [t!.id, email.toLowerCase(), hash]);
});
console.log('user dibuat:', email.toLowerCase());
await pool.end();
