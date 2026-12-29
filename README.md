# undangan-backbone

Satu backend untuk semua website undangan: data acara, tamu, RSVP, ucapan, dan check-in QR. Tampilan undangan dibuat terpisah dan tinggal manggil API.

- `apps/api`: Hono + Postgres
- `apps/dashboard`: React + Vite, disajikan langsung oleh API
- `packages/core`: tipe dan validasi Zod (bentuk `content` dan `config`)

## Pasang di server

```bash
cp .env.example .env      # isi POSTGRES_PASSWORD, JWT_SECRET, CORS_ORIGINS, INVITE_BASE_URL
docker compose up -d --build
docker compose exec -e ADMIN_PASSWORD='minimal-12-karakter' api \
  node dist/create-user.js "Nama Tenant" email@kamu.com
```

Migrasi jalan otomatis saat start. API dan dashboard ada di `127.0.0.1:4000`; arahkan Cloudflare Tunnel atau reverse proxy ke situ.

Kalau lewat Cloudflare Tunnel, set `TRUST_CLOUDFLARE=true`. Tanpa itu semua orang kelihatan dari 1 IP, jadi limit login (10x per 15 menit) kepakai bareng.

Backup: `docker compose exec -T db pg_dump -U undangan undangan | gzip > backup.sql.gz`

## Dev

```bash
npm install
cp .env.example .env      # DATABASE_URL ke Postgres lokal, JWT_SECRET diisi
npm run db:migrate
ADMIN_PASSWORD='minimal-12-karakter' npm run create-user -w @undangan/api -- "Dev" dev@example.com
npm run db:seed           # opsional: acara contoh budi-ani
npm run dev:api
npm run dev:dashboard     # terminal kedua
```

Tes butuh database kosong terpisah: `TEST_DATABASE_URL=postgres://... npm test`

## API publik (dipanggil website undangan)

| Endpoint | Fungsi |
|---|---|
| `GET /v1/events/:slug` | Data acara. Sama untuk semua tamu |
| `GET /v1/events/:slug/wishes?cursor=` | Ucapan, 20 per halaman |
| `GET /v1/invites/:token` | Nama tamu, batas orang, dan `sessions`: sesi yang dia diundang, lengkap dengan RSVP dan check-in |
| `PUT /v1/invites/:token/rsvp` | `{ "status": "attending", "pax": 2 }` atau `{ "status": "declined", "pax": 0 }`. Tambah `"session": "akad"` kalau tamunya diundang ke lebih dari 1 sesi |
| `POST /v1/invites/:token/wishes` | `{ "message": "..." }` |

Link tamu berbentuk `<INVITE_BASE_URL>/<slug>#<token>`. Bagian setelah `#` ga dikirim ke server, jadi 1 halaman bisa di-cache untuk semua tamu.

```js
const API = 'https://api.domainmu.com';
const token = location.hash.slice(1);
const event = await fetch(`${API}/v1/events/budi-ani`).then((r) => r.json());
const guest = token ? await fetch(`${API}/v1/invites/${token}`).then((r) => (r.ok ? r.json() : null)) : null;

await fetch(`${API}/v1/invites/${token}/rsvp`, {
  method: 'PUT',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ status: 'attending', pax: 2 }),
});
```

### Akad dan resepsi terpisah

Kasih `key` di tiap item `content.agenda`, atau centang "Pisah tamu, RSVP, dan check-in per rangkaian" di dashboard:

```json
"agenda": [
  { "key": "akad", "label": "Akad", "startsAt": "2027-02-06T08:00:00+07:00", "place": "Masjid Contoh" },
  { "key": "resepsi", "label": "Resepsi", "startsAt": "2027-02-06T11:00:00+07:00", "place": "Gedung Contoh" }
]
```

- Isi `key` di semua item atau ga sama sekali. Tanpa `key`, acara punya 1 sesi (`main`) dan `session`/`sesi` ga perlu disebut di mana pun.
- `sessions` di undangan cuma berisi sesi yang tamu itu diundang. RSVP dikirim 1 request per sesi.
- `GET /v1/events/:slug` sama untuk semua tamu, jadi isi agendanya lengkap. Tema yang harus nyembunyiin akad dari tamu yang ga diundang (cocokkan `agenda[].key` dengan `sessions[].key`), tapi itu cuma tampilan: datanya tetap bisa dibaca siapa pun yang tahu slug-nya.
- Label dan jam boleh diganti kapan aja. Mengganti `key` sama dengan menghapus sesi lama dan bikin yang baru.
- Acara yang baru dipisah: semua tamu yang ada ikut ke tiap sesi beserta RSVP-nya. Sesi yang ditambah setelah itu mulai tanpa tamu.
- Menghapus sesi yang sudah punya RSVP atau check-in ditolak 409 (`code: "session_has_data"`), kecuali `PATCH` dikirim dengan `"dropSessions": true`. Token scanner sesi itu ikut mati.

Daftarkan origin tiap website di `CORS_ORIGINS`. Tampilkan nama dan ucapan sebagai teks, jangan sebagai HTML.

### Cache

`/v1/events/*` sudah mengirim `s-maxage` (acara 60 detik, ucapan 15 detik), tapi Cloudflare ga nge-cache JSON sampai dibuatkan Cache Rule: path diawali `/v1/events/`, Eligible for cache, Edge TTL ikut header origin. Jangan cache `/v1/invites`, `/v1/admin`, atau `/v1/scanner`.

## API admin

`POST /v1/admin/login` mengembalikan `token` (12 jam), dikirim sebagai `Authorization: Bearer`. Semua path di bawah `/v1/admin/events`:

| Endpoint | Fungsi |
|---|---|
| `GET / POST`, `GET / PATCH /:id` | Acara |
| `GET /:id/guests` (`?format=csv`), `POST /:id/guests/import`, `PATCH / DELETE /:id/guests/:guestId` | Tamu. `PATCH` dengan `{ "sessions": ["akad", "resepsi"] }` mengganti sesi yang diundang |
| `GET /:id/stats` | Rekap per sesi |
| `GET /:id/wishes`, `PATCH /:id/wishes/:wishId` | Moderasi ucapan |
| `PUT /:id/media` | Daftar key file di R2 (upload file dilakukan sendiri) |
| `POST /:id/scanners` | Token scanner untuk 1 sesi: `{ "name": "Gate 1", "session": "akad" }`. Cuma ditampilkan sekali |

CSV import pakai header `nama,hp,grup,pax`, ditambah `sesi` (`akad`, `resepsi`, atau `akad|resepsi`) kalau acaranya dipisah. Tamu yang sudah ada ga dobel; sesi barunya ditambahin.

## API scanner

Pakai token scanner sebagai Bearer. Token terikat ke 1 sesi, jadi gate akad dan gate resepsi pakai token yang beda.

- `GET /v1/scanner/bundle`: semua tamu sesi itu, disimpan di device sebelum acara
- `POST /v1/scanner/sync`: `{ "items": [{ id, guestId, pax, scannedAt }], "since": null }`. `id` adalah UUID buatan device, jadi aman dikirim ulang. Simpan `serverTime` dari respons sebagai `since` berikutnya.

## Batasan

- Rate limit disimpan di memori, jadi jalankan 1 instance API.
- Data tamu otomatis dihapus saat `purgeAt` lewat (default 90 hari setelah acara) dan ga bisa dikembalikan selain dari backup.
- Belum ada: app scanner, tema undangan, upload media, batas orang per sesi (`maxPax` berlaku sama di semua sesi).
