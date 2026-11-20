/**
 * Set a CRM user's role to super_admin.
 * Usage: npx tsx scripts/set-super-admin.ts f.jose@clarusto.co.uk
 */
import "../src/loadEnvFile.js";
import { createClient } from "@supabase/supabase-js";

const email = String(process.argv[2] || "").trim().toLowerCase();
if (!email || !email.includes("@")) {
  console.error("Pass a user email, e.g. npx tsx scripts/set-super-admin.ts f.jose@clarusto.co.uk");
  process.exit(1);
}

const supabase = createClient(process.env.SUPABASE_URL!, process.env.SUPABASE_SERVICE_ROLE_KEY!);

const { data, error } = await supabase
  .from("users")
  .update({ role: "super_admin" })
  .ilike("email", email)
  .select("id, full_name, email, role, is_active");

if (error) {
  console.error(error.message);
  process.exit(1);
}
if (!data?.length) {
  const { data: nearby } = await supabase.from("users").select("full_name, email, role").ilike("email", `%${email.split("@")[0]}%`);
  console.error(`No users row matched ${email}.`);
  if (nearby?.length) {
    for (const row of nearby) console.error(`  close: ${row.full_name} <${row.email}> role=${row.role}`);
  }
  process.exit(1);
}

for (const row of data) {
  console.log(`Set ${row.full_name} <${row.email}> role=${row.role} is_active=${row.is_active}`);
}
