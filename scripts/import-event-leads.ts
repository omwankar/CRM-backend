/**
 * Import Verified Contacts (Full List) into leads under
 * "Scottish manufacturing event 2026".
 *
 * Usage:
 *   npx tsx scripts/import-event-leads.ts "C:\Users\vaibh\Downloads\Contact list 2.xlsx"
 */
import "../src/loadEnvFile.js";
import { spawnSync } from "node:child_process";
import { createClient } from "@supabase/supabase-js";

const CATEGORY = "Scottish manufacturing event 2026";
const CONTACTED = new Set(["Freeda", "Shyam", "Manju", "Santhosh"]);

const EXTRA_LINKEDIN: Record<string, { company?: string; person?: string; website?: string }> = {
  "goto ventures ltd": {
    company: "https://www.linkedin.com/company/goto-ventures-limited",
    person: "https://www.linkedin.com/in/amit-asharfilal",
    website: "https://gotoventures.co.uk/",
  },
  "fortecx eco": {
    person: "https://www.linkedin.com/in/steven-dunnett-9a844036",
    website: "https://fortecxeco.com/",
  },
  "saarholdings ltd": {
    company: "https://www.linkedin.com/company/saar-holdings-uk-ltd",
    person: "https://www.linkedin.com/in/asif-raza-291035102",
    website: "https://saarholdings.co.uk/",
  },
  "saar holdings ltd": {
    company: "https://www.linkedin.com/company/saar-holdings-uk-ltd",
    website: "https://saarholdings.co.uk/",
  },
  "portequip": {
    company: "https://www.linkedin.com/company/portequip-limited",
    person: "https://www.linkedin.com/in/niall-johnstone-929a16160",
    website: "https://www.portequip.co.uk/",
  },
  "maestro pathways": {
    person: "https://www.linkedin.com/in/chaudharyrajatbabri",
  },
  "africalba": {
    website: "https://www.africalba.org",
  },
};

function clean(value: unknown) {
  if (value == null) return null;
  const text = String(value).trim();
  return text || null;
}

function asUrl(value: unknown) {
  const text = clean(value);
  if (!text) return null;
  if (/^https?:\/\//i.test(text)) return text;
  if (text.startsWith("linkedin.com") || text.startsWith("www.")) return `https://${text}`;
  return text;
}

function phone(value: unknown) {
  if (value == null || value === "") return null;
  const text = String(value).replace(/\.0$/, "").trim();
  return text || null;
}

function contactedBy(value: unknown) {
  const name = String(value || "").trim();
  if (CONTACTED.has(name)) return name;
  if (/santosh/i.test(name)) return "Santhosh";
  if (/freeda|jose/i.test(name)) return "Freeda";
  if (/manju/i.test(name)) return "Manju";
  if (/shyam/i.test(name)) return "Shyam";
  return null;
}

function companyKey(name: string) {
  return name.toLowerCase().replace(/\s+/g, " ").trim();
}

const xlsxPath = process.argv[2] || String.raw`C:\Users\vaibh\Downloads\Contact list 2.xlsx`;
const py = spawnSync(
  "python",
  [
    "-c",
    [
      "import json,sys,openpyxl",
      "wb=openpyxl.load_workbook(sys.argv[1], data_only=True)",
      "ws=wb[wb.sheetnames[0]]",
      "rows=list(ws.iter_rows(values_only=True))",
      "headers=[str(h).strip() if h else f'c{i}' for i,h in enumerate(rows[0])]",
      "out=[]",
      "for r in rows[1:]:",
      "    if not any(r): continue",
      "    out.append({headers[i]: (r[i] if i < len(r) else None) for i in range(len(headers))})",
      "print(json.dumps(out, default=str))",
    ].join("\n"),
    xlsxPath,
  ],
  { encoding: "utf-8", maxBuffer: 10 * 1024 * 1024 },
);

if (py.status !== 0) {
  console.error(py.stderr || py.stdout || "Could not read the Excel file");
  process.exit(1);
}

const rows = JSON.parse(py.stdout) as Array<Record<string, unknown>>;
const supabase = createClient(process.env.SUPABASE_URL!, process.env.SUPABASE_SERVICE_ROLE_KEY!);

const probe = await supabase.from("leads").select("category").limit(1);
if (probe.error && /category|contacted_by|linkedin/i.test(probe.error.message || "")) {
  console.error("Run supabase/migrations/059_leads_category_contacted.sql in the Supabase SQL editor first.");
  console.error(probe.error.message);
  process.exit(1);
}

const { data: creator } = await supabase.from("users").select("id").eq("role", "super_admin").eq("is_active", true).limit(1).maybeSingle();
const createdBy = creator?.id || null;

const { data: existing } = await supabase
  .from("leads")
  .select("email, company_name, contact_person")
  .eq("category", CATEGORY)
  .is("deleted_at", null);

const seen = new Set(
  (existing || []).map((row) =>
    `${String(row.email || "").toLowerCase()}|${String(row.company_name || "").toLowerCase()}|${String(row.contact_person || "").toLowerCase()}`,
  ),
);

let inserted = 0;
let skipped = 0;
for (const row of rows) {
  const first = clean(row["First Name"]) || "";
  const last = clean(row["Last Name"]) || "";
  const person = [first, last].filter(Boolean).join(" ").trim() || null;
  const company = clean(row["Company"]);
  const emailRaw = clean(row["Email"]);
  const email = emailRaw && emailRaw.includes("@") ? emailRaw : null;
  const extra = EXTRA_LINKEDIN[companyKey(company || "")] || {};
  const leadName = company || person || email || "Event contact";
  const key = `${String(email || "").toLowerCase()}|${String(company || "").toLowerCase()}|${String(person || "").toLowerCase()}`;
  if (seen.has(key)) {
    skipped += 1;
    continue;
  }
  seen.add(key);

  const notes = [
    clean(row["Verification Status"]),
    clean(row["Verification Notes"]),
    clean(row["Postcode"]) ? `Postcode ${clean(row["Postcode"])}` : null,
  ]
    .filter(Boolean)
    .join(" — ");

  const payload = {
    lead_name: leadName,
    company_name: company,
    contact_person: person,
    email,
    phone: phone(row["Phone"]),
    source: "event",
    status: "new",
    notes: notes || null,
    category: CATEGORY,
    contacted_by: contactedBy(row["Assigned Person"]),
    job_title: clean(row["Position"]),
    city: clean(row["City"]),
    website: asUrl(row["Verified Website"]) || extra.website || null,
    linkedin_company: asUrl(row["Verified Company LinkedIn"]) || extra.company || null,
    linkedin_person: asUrl(row["Verified Personal LinkedIn"]) || extra.person || null,
    created_by: createdBy,
  };

  const { error } = await supabase.from("leads").insert(payload);
  if (error) {
    console.error(`Failed ${leadName}: ${error.message}`);
    continue;
  }
  inserted += 1;
}

console.log(`Imported ${inserted} leads into "${CATEGORY}" (${skipped} already present, ${rows.length} on sheet 1).`);
