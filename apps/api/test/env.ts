// Harus di-import pertama. Tes manggil purge, jadi jangan pernah pakai DB dev atau production.
if (!process.env.TEST_DATABASE_URL) throw new Error('Set TEST_DATABASE_URL ke database kosong khusus tes');
process.env.DATABASE_URL = process.env.TEST_DATABASE_URL;
process.env.JWT_SECRET = 'x'.repeat(64);
const { execFileSync } = await import('node:child_process');
execFileSync(process.execPath, ['--import', 'tsx', 'src/migrate.ts'], { stdio: 'inherit', env: process.env });
export {};
