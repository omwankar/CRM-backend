import pg from 'pg';
import dotenv from 'dotenv';
dotenv.config();

const c = new pg.Client({
  connectionString: process.env.DATABASE_URL,
  ssl: { rejectUnauthorized: false },
});
await c.connect();

async function cols(t) {
  const { rows } = await c.query(
    `select column_name from information_schema.columns where table_schema='public' and table_name=$1 order by 1`,
    [t],
  );
  return rows.map((r) => r.column_name);
}

async function tablesLike(pat) {
  const { rows } = await c.query(
    `select table_name from information_schema.tables where table_schema='public' and table_name ilike $1 order by 1`,
    [pat],
  );
  return rows.map((r) => r.table_name);
}

console.log('company_emails:', (await cols('company_emails')).join(', '));
console.log(
  'users special:',
  (await cols('users')).filter((x) => /ms|oauth|salary|basic|token/i.test(x)).join(', ') || '(none)',
);
console.log(
  'enquiry_agent_sends rate/screen:',
  (await cols('enquiry_agent_sends')).filter((x) => /screen|rate/i.test(x)).join(', ') || '(none)',
);
console.log('follow* tables:', (await tablesLike('%follow%')).join(', ') || '(none)');
console.log('salar* tables:', (await tablesLike('%salar%')).join(', ') || '(none)');
console.log('oauth/ms tables:', (await tablesLike('%oauth%')).concat(await tablesLike('%ms_%')).join(', ') || '(none)');
console.log('ops_ship* tables:', (await tablesLike('%shipment%')).join(', ') || '(none)');
console.log('freight* tables:', (await tablesLike('%freight%')).join(', ') || '(none)');

const checks = [
  ['company_emails.category', async () => (await cols('company_emails')).includes('category')],
  ['company_emails.body', async () => (await cols('company_emails')).includes('body')],
  ['enquiry_agent_sends.rate_screenshot_url', async () =>
    (await cols('enquiry_agent_sends')).includes('rate_screenshot_url')],
  ['follow_ups', async () => (await tablesLike('follow_ups')).includes('follow_ups')],
  ['ops_shipments', async () => (await tablesLike('ops_shipments')).includes('ops_shipments')],
  ['freight_agents', async () => (await tablesLike('freight_agents')).includes('freight_agents')],
  ['ocean_freight_rates', async () => (await tablesLike('ocean_freight_rates')).includes('ocean_freight_rates')],
  ['air_freight_rates', async () => (await tablesLike('air_freight_rates')).includes('air_freight_rates')],
];

console.log('\nFinal checks:');
for (const [name, fn] of checks) {
  console.log(`  ${(await fn()) ? 'OK' : 'MISSING'}  ${name}`);
}

await c.end();
