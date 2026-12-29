import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { cors } from 'hono/cors';
import { HTTPException } from 'hono/http-exception';
import { secureHeaders } from 'hono/secure-headers';
import { serveStatic } from '@hono/node-server/serve-static';
import { z } from 'zod';
import { query } from './db.ts';
import { publicRoutes } from './routes/public.ts';
import { adminRoutes } from './routes/admin.ts';
import { scannerRoutes } from './routes/scanner.ts';

export const app = new Hono();
app.use(secureHeaders({
  // API publik dibaca dari domain undangan yang beda-beda; izinnya diatur CORS
  crossOriginResourcePolicy: 'cross-origin',
  contentSecurityPolicy: { defaultSrc: ["'self'"], frameAncestors: ["'none'"], objectSrc: ["'none'"], baseUri: ["'none'"] },
}));

const origins = (process.env.CORS_ORIGINS ?? '').split(',').map((s) => s.trim()).filter(Boolean);
app.use('/v1/*', cors({ origin: origins, maxAge: 86400 }));
app.use('/v1/*', bodyLimit({ maxSize: 2 * 1024 * 1024, onError: (c) => c.json({ error: 'body terlalu besar' }, 413) }));

app.get('/health', async (c) => { await query('SELECT 1'); return c.json({ ok: true }); });
app.route('/v1', publicRoutes);
app.route('/v1/admin', adminRoutes);
app.route('/v1/scanner', scannerRoutes);

// Dashboard hasil build, satu origin dengan API
app.use('*', serveStatic({ root: process.env.DASHBOARD_DIR ?? '../dashboard/dist' }));

app.notFound((c) => c.json({ error: 'tidak ditemukan' }, 404));
app.onError((e, c) => {
  if (e instanceof HTTPException) return c.json({ error: e.message || 'request ditolak', ...(typeof e.cause === 'string' && { code: e.cause }) }, e.status);
  if (e instanceof z.ZodError) {
    return c.json({ error: 'data tidak valid', issues: e.issues.map((i) => ({ path: i.path.join('.'), message: i.message })) }, 400);
  }
  console.error(e);
  return c.json({ error: 'terjadi kesalahan di server' }, 500);
});
