import { getConnInfo } from '@hono/node-server/conninfo';
import type { Context } from 'hono';
import { HTTPException } from 'hono/http-exception';
import type { z } from 'zod';

type Status = ConstructorParameters<typeof HTTPException>[0];
/** `code` ikut ke respons, buat error yang perlu dibedain oleh dashboard. */
export const fail = (status: NonNullable<Status>, message: string, code?: string) => new HTTPException(status, { message, cause: code });

export async function body<S extends z.ZodType>(c: Context, schema: S): Promise<z.output<S>> {
  let raw: unknown;
  try { raw = await c.req.json(); } catch { throw fail(400, 'body harus JSON'); }
  return schema.parse(raw);
}
const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
export function uuidParam(c: Context, name = 'id') {
  const v = c.req.param(name) ?? '';
  if (!UUID.test(v)) throw fail(404, 'tidak ditemukan');
  return v;
}

export function clientIp(c: Context) {
  if (process.env.TRUST_CLOUDFLARE === 'true') return c.req.header('cf-connecting-ip') ?? 'unknown';
  try { return getConnInfo(c).remote.address ?? 'unknown'; } catch { return 'unknown'; }
}
