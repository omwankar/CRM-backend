import pg from 'pg';
import { readFileSync } from 'fs';
import { resolve, dirname } from 'path';
import { fileURLToPath } from 'url';
import dotenv from 'dotenv';

const __dirname = dirname(fileURLToPath(import.meta.url));
dotenv.config({ path: resolve(__dirname, '../.env') });

const sqlPath = resolve(__dirname, '../../supabase/migrations/062_freight_rates.sql');
const sql = readFileSync(sqlPath, 'utf8');

if (!process.env.DATABASE_URL) {
  console.error('Missing DATABASE_URL in backend/.env');
  process.exit(1);
}

const client = new pg.Client({
  connectionString: process.env.DATABASE_URL,
  ssl: { rejectUnauthorized: false },
});

await client.connect();
try {
  await client.query(sql);
  console.log('Migration 062_freight_rates.sql applied successfully');
  const check = await client.query(`
    select table_name
    from information_schema.tables
    where table_schema = 'public'
      and table_name in ('freight_agents', 'ocean_freight_rates', 'air_freight_rates')
    order by 1
  `);
  console.log('Tables:', check.rows.map((r) => r.table_name).join(', '));
} catch (e) {
  console.error('Migration failed:', e.message);
  process.exit(1);
} finally {
  await client.end();
}
