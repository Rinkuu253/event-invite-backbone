/** Data contoh buat dev: acara "budi-ani" + 6 tamu. Butuh user dari create-user dulu. */
import { eventConfig, weddingContent } from '@undangan/core';
import { pool, query } from './db.ts';
import { newToken } from './security.ts';

const [t] = await query<{ id: string }>('SELECT id FROM tenants ORDER BY created_at LIMIT 1');
if (!t) { console.error('Bikin user dulu: npm run create-user'); process.exit(1); }
const day = new Date(Date.now() + 30 * 86400_000).toISOString().slice(0, 10);
const content = weddingContent.parse({
  title: 'Budi & Ani', opening: 'Dengan bahagia kami mengundang Anda.',
  couple: [{ name: 'Budi', fullName: 'Budi Contoh' }, { name: 'Ani', fullName: 'Ani Contoh' }],
  agenda: [
    { label: 'Akad', startsAt: `${day}T09:00:00+07:00`, place: 'Gedung Contoh' },
    { label: 'Resepsi', startsAt: `${day}T11:00:00+07:00`, place: 'Gedung Contoh' },
  ],
});
const [e] = await query<{ id: string }>(`INSERT INTO events (tenant_id, slug, type, theme_key, status, starts_at, purge_at, content, config)
  VALUES ($1, 'budi-ani', 'wedding', 'default', 'published', $2, $2::timestamptz + interval '90 days', $3, $4)
  ON CONFLICT (slug) DO NOTHING RETURNING id`, [t.id, `${day}T09:00:00+07:00`, content, eventConfig.parse({})]);
if (e) {
  for (const [name, group] of [['Rina', 'Kantor'], ['Dimas', 'Kantor'], ['Pak Joko', 'Keluarga'], ['Sari', 'Kampus'], ['Tono', 'Kampus'], ['Bu Wati', 'Keluarga']]) {
    await query('INSERT INTO guests (event_id, token, name, group_name) VALUES ($1,$2,$3,$4)', [e.id, newToken(), name, group]);
  }
}
console.log(e ? 'seed selesai' : 'acara budi-ani sudah ada');
await pool.end();
