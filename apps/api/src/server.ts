import { serve } from '@hono/node-server';
import { app } from './app.ts';
import { pool } from './db.ts';
import { purgeExpired } from './purge.ts';

const port = Number(process.env.PORT ?? 4000);
const server = serve({ fetch: app.fetch, port }, () => console.log(`API + dashboard jalan di :${port}`));

const purge = () => purgeExpired().then((n) => n && console.log(`purge: ${n} tamu dihapus`), (e) => console.error('purge gagal', e));
void purge();
setInterval(purge, 6 * 3600_000).unref();

for (const sig of ['SIGINT', 'SIGTERM'] as const) {
  process.once(sig, () => server.close(() => pool.end().then(() => process.exit(0))));
}
