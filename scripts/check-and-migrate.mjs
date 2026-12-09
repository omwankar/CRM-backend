import pg from 'pg';
import { readdirSync, readFileSync } from 'fs';
import { resolve, dirname, basename } from 'path';
import { fileURLToPath } from 'url';
import dotenv from 'dotenv';

const __dirname = dirname(fileURLToPath(import.meta.url));
dotenv.config({ path: resolve(__dirname, '../.env') });

const migrationsDir = resolve(__dirname, '../../supabase/migrations');
if (!process.env.DATABASE_URL) {
  console.error('Missing DATABASE_URL');
  process.exit(1);
}

const client = new pg.Client({
  connectionString: process.env.DATABASE_URL,
  ssl: { rejectUnauthorized: false },
});

await client.connect();

async function tableExists(name) {
  const { rows } = await client.query(
    `select 1 from information_schema.tables where table_schema='public' and table_name=$1 limit 1`,
    [name],
  );
  return rows.length > 0;
}

async function columnExists(table, column) {
  const { rows } = await client.query(
    `select 1 from information_schema.columns where table_schema='public' and table_name=$1 and column_name=$2 limit 1`,
    [table, column],
  );
  return rows.length > 0;
}

try {
  await client.query(`
    create table if not exists public.schema_migrations (
      id text primary key,
      applied_at timestamptz not null default now()
    );
  `);

  const { rows: trackedRows } = await client.query(`select id from public.schema_migrations order by id`);
  const tracked = new Set(trackedRows.map((r) => r.id));

  const { rows: publicTables } = await client.query(`
    select table_name from information_schema.tables where table_schema='public' order by 1
  `);
  const tables = new Set(publicTables.map((r) => r.table_name));

  console.log(`Tracked migrations: ${tracked.size}`);
  console.log(`Public tables: ${tables.size}`);
  console.log([...tables].join(', '));
  console.log('');

  // Explicit probes for every numbered migration we care about
  const checks = [
    ['005_projects_supervisor_assigned_person', async () => columnExists('projects', 'supervisor_id')],
    ['006_fix_users_rls', async () => tableExists('users')],
    ['007_tasks_module', async () => tableExists('tasks')],
    ['008_projects_add_cancelled_status', async () => true],
    ['018_simplify_roles', async () => columnExists('users', 'role')],
    ['019_hr_module', async () => columnExists('users', 'employee_id') || tableExists('hr_appreciations')],
    ['020_hr_revision', async () => tableExists('leave_requests') || columnExists('users', 'employee_id')],
    ['021_monthly_salary', async () => tableExists('monthly_salaries') || columnExists('users', 'basic_salary')],
    ['022_invoicing', async () => tableExists('invoices')],
    ['023_invoice_taxes', async () => columnExists('invoices', 'tax_amount') || columnExists('invoices', 'cgst')],
    ['024_invoice_editor_extras', async () => columnExists('invoices', 'notes') || columnExists('invoices', 'bank_details')],
    ['025_quotation_invoice_link', async () => columnExists('invoices', 'quotation_id')],
    ['026_workplace_modules', async () => tableExists('announcements') || tableExists('knowledge_articles')],
    ['027_leave_tracker', async () => tableExists('leave_requests')],
    ['028_leads_contacts', async () => tableExists('leads') || tableExists('contacts')],
    ['029_company_emails', async () => tableExists('company_emails')],
    ['030_company_email_category', async () => columnExists('company_emails', 'category')],
    ['031_user_ms_oauth', async () => columnExists('users', 'ms_access_token') || tableExists('user_ms_oauth')],
    ['032_enquiries', async () => tableExists('enquiries')],
    ['033_leads_soft_delete_assignment', async () => columnExists('leads', 'deleted_at') || columnExists('leads', 'assigned_to')],
    ['034_opportunities', async () => tableExists('opportunities')],
    ['035_companies', async () => tableExists('companies')],
    ['036_contact_links', async () => tableExists('contact_links')],
    ['037_activities', async () => tableExists('activities')],
    ['038_unified_tasks', async () => columnExists('tasks', 'task_title') || columnExists('tasks', 'source')],
    ['039_quotations_enquiry_required', async () => columnExists('quotations', 'enquiry_id')],
    ['040_jobs_module', async () => tableExists('jobs')],
    ['041_partners_company_link', async () => columnExists('partnerships', 'company_id') || tableExists('partners')],
    ['042_payments_credit_status', async () => tableExists('payments') || tableExists('credit_status')],
    ['043_manager_write_rls', async () => true],
    ['044_partnerships_terms_url', async () => columnExists('partnerships', 'terms_url')],
    ['045_projects_assignee_columns', async () => columnExists('projects', 'assigned_person_id')],
    ['046_company_emails_body', async () => columnExists('company_emails', 'body')],
    ['047_storage_documents_bucket', async () => true],
    ['048_followups', async () => tableExists('followups')],
    ['049_task_assignees', async () => tableExists('task_assignees')],
    ['050_holidays_2027', async () => true],
    ['051_holidays_2026', async () => true],
    ['051_notification_read_at', async () => columnExists('notifications', 'read_at')],
    ['052_operations_pipeline', async () => tableExists('operations_agents')],
    ['053_operations_demo', async () => true],
    ['054_operations_agent_phone', async () => columnExists('operations_agents', 'phone')],
    ['055_operations_customers', async () => tableExists('operations_customers')],
    ['056_operations_agent_contacts', async () => tableExists('operations_agent_contacts') || columnExists('operations_agents', 'contact_name')],
    ['057_operations_agent_country_mode', async () => columnExists('operations_agents', 'country') || columnExists('operations_agents', 'mode')],
    ['058_operations_amaldas', async () => true],
    ['059_leads_category_contacted', async () => columnExists('leads', 'category') || columnExists('leads', 'contacted_at')],
    ['060_operations_rate_screenshot', async () => columnExists('operations_agent_sends', 'rate_screenshot_url')],
    ['061_operations_shipments', async () => tableExists('operations_shipments')],
    ['062_freight_rates', async () =>
      (await tableExists('freight_agents')) &&
      (await tableExists('ocean_freight_rates')) &&
      (await tableExists('air_freight_rates'))],
  ];

  const pending = [];
  const ok = [];
  for (const [id, probe] of checks) {
    const file = `${id}.sql`;
    const path = resolve(migrationsDir, file);
    let existsOnDisk = true;
    try {
      readFileSync(path, 'utf8');
    } catch {
      existsOnDisk = false;
    }
    if (!existsOnDisk) {
      console.log(`SKIP (no file): ${file}`);
      continue;
    }
    const applied = await probe();
    if (applied) {
      ok.push(id);
      if (!tracked.has(id)) {
        await client.query(`insert into public.schema_migrations(id) values ($1) on conflict do nothing`, [id]);
      }
      console.log(`OK     ${file}`);
    } else {
      pending.push(file);
      console.log(`NEED   ${file}`);
    }
  }

  console.log(`\nAlready present: ${ok.length}`);
  console.log(`Need to apply: ${pending.length}`);
  if (pending.length) console.log(pending.join('\n'));

  const appliedNow = [];
  const failed = [];

  for (const file of pending) {
    const id = basename(file, '.sql');
    const sql = readFileSync(resolve(migrationsDir, file), 'utf8');
    console.log(`\nApplying ${file}...`);
    try {
      await client.query('begin');
      await client.query(sql);
      await client.query(`insert into public.schema_migrations(id) values ($1) on conflict do nothing`, [id]);
      await client.query('commit');
      appliedNow.push(file);
      console.log(`APPLIED ${file}`);
    } catch (e) {
      await client.query('rollback');
      failed.push({ file, error: e.message });
      console.log(`FAILED  ${file}: ${e.message}`);
    }
  }

  console.log('\n=== SUMMARY ===');
  console.log(`Applied now: ${appliedNow.length ? appliedNow.join(', ') : '(none)'}`);
  console.log(`Failed: ${failed.length ? failed.map((f) => `${f.file} => ${f.error}`).join(' | ') : '(none)'}`);

  // Final key table check
  const key = [
    'users',
    'tasks',
    'enquiries',
    'opportunities',
    'companies',
    'jobs',
    'invoices',
    'operations_agents',
    'operations_shipments',
    'freight_agents',
    'ocean_freight_rates',
    'air_freight_rates',
  ];
  console.log('\nKey tables:');
  for (const t of key) {
    console.log(`  ${(await tableExists(t)) ? 'OK' : 'MISSING'}  ${t}`);
  }
} finally {
  await client.end();
}
