import express from "express";
import { z } from "zod";
import { createClient } from "@supabase/supabase-js";
import { authMiddleware, invalidateAuthCacheForUser } from "../middleware/auth.js";
import { auditLog } from "../middleware/auditLog.js";
import { normalizeAppRole } from "../lib/roles.js";

const router = express.Router();
const supabase = createClient(process.env.SUPABASE_URL!, process.env.SUPABASE_SERVICE_ROLE_KEY!);

router.use(authMiddleware);
router.use(auditLog);

const CLOSED = ["won_closed", "lost_closed"];
const AGENT_MODES = ["Air", "Ocean", "Land"] as const;

function parseAgentMode(value?: string | null) {
  const mode = String(value || "").trim();
  return (AGENT_MODES as readonly string[]).includes(mode) ? mode : null;
}

const createSchema = z.object({
  enquiry_number: z.string().trim().min(3).max(80).optional().nullable(),
  title: z.string().trim().optional().nullable(),
  requirement: z.string().trim().min(10),
  standalone_project_name: z.string().trim().optional().nullable(),
  prospect_name: z.string().trim().optional().nullable(),
  client_email: z.string().email().optional().nullable().or(z.literal("").transform(() => null)),
  client_budget: z.number().optional().nullable(),
  client_currency: z.string().trim().optional().nullable(),
  deadline: z.string().optional().nullable(),
  priority: z.enum(["low", "medium", "high"]).optional(),
  notes: z.string().optional().nullable(),
  customer_contact: z.string().trim().optional().nullable(),
  customer_phone: z.string().trim().optional().nullable(),
  user_ids: z.array(z.string().uuid()).optional(),
});

async function isOperationsMember(userId: string, role?: string) {
  if (normalizeAppRole(role) === "super_admin") return { ok: true, superAdmin: true };
  const { data } = await supabase.from("users").select("in_operations").eq("id", userId).maybeSingle();
  return { ok: Boolean(data?.in_operations), superAdmin: false };
}

async function requireOperations(req: express.Request, res: express.Response) {
  const userId = req.user?.id;
  if (!userId) {
    res.status(401).json({ error: "Unauthorized" });
    return null;
  }
  const access = await isOperationsMember(userId, req.user?.role);
  if (!access.ok) {
    res.status(403).json({ error: "Operations pipeline is only for the operations team." });
    return null;
  }
  return { userId, superAdmin: access.superAdmin };
}

async function canWorkSend(
  access: { userId: string; superAdmin: boolean },
  send: { user_id: string; enquiry_id: string },
) {
  if (access.superAdmin || send.user_id === access.userId) return true;
  const { data } = await supabase
    .from("enquiry_operators")
    .select("user_id")
    .eq("enquiry_id", send.enquiry_id)
    .eq("user_id", access.userId)
    .maybeSingle();
  return Boolean(data);
}

async function ensureQuotation(enquiry: Record<string, any>, userId: string) {
  const { data: existing } = await supabase
    .from("quotations")
    .select("id, quotation_number")
    .eq("enquiry_id", enquiry.id)
    .order("created_at", { ascending: false })
    .limit(1)
    .maybeSingle();
  if (existing) return existing;

  const requirement = String(enquiry.requirement || "").trim();
  const payload: Record<string, unknown> = {
    requirement: requirement.length >= 10 ? requirement : `${requirement} freight enquiry`.padEnd(10, "."),
    status: "waiting_from_companies",
    enquiry_lead: enquiry.owner_id || userId,
    project_id: enquiry.project_id,
    standalone_project_name: enquiry.standalone_project_name,
    client_budget: enquiry.client_budget,
    client_currency: enquiry.client_currency || "GBP",
    client_price_notes: enquiry.client_price_notes,
    deadline: enquiry.deadline,
    enquiry_title: enquiry.title || enquiry.prospect_name || enquiry.standalone_project_name,
    enquiry_stage: enquiry.stage === "new_enquiry" || enquiry.stage === "under_review" ? "preparing" : enquiry.stage,
    priority: enquiry.priority || "medium",
    buyer_id: enquiry.buyer_id,
    client_email: enquiry.client_email,
    enquiry_id: enquiry.id,
    created_by: userId,
    updated_by: userId,
  };

  const { data, error } = await supabase.from("quotations").insert(payload).select("id, quotation_number").single();
  if (error || !data) throw new Error(error?.message || "Could not create the quotation");

  if (enquiry.stage === "new_enquiry" || enquiry.stage === "under_review") {
    await supabase.from("enquiries").update({ stage: "preparing", updated_by: userId }).eq("id", enquiry.id);
  }
  return data;
}

function hasQuote(send: { quoted_price?: number | null; notes?: string | null; is_best?: boolean; rate_screenshot_url?: string | null }) {
  return send.quoted_price != null || Boolean(String(send.notes || "").trim()) || Boolean(String(send.rate_screenshot_url || "").trim());
}

function columnFor(sends: Array<{ quoted_price?: number | null; notes?: string | null; is_best?: boolean; rate_screenshot_url?: string | null }>) {
  if (!sends.length) return "to_send";
  if (sends.some((send) => send.is_best)) return "best_selected";
  if (sends.some((send) => hasQuote(send))) return "choose_best";
  return "waiting";
}

function quoteFlags(notes?: string | null) {
  if (!String(notes || "").trim()) return { sent: false, revised: false };
  try {
    const parsed = JSON.parse(notes as string) as { sent?: boolean; revised?: string };
    return { sent: Boolean(parsed.sent), revised: Boolean(String(parsed.revised || "").trim()) };
  } catch {
    return { sent: false, revised: false };
  }
}

function isWon(row: { stage?: string | null; outcome?: string | null }) {
  return row.stage === "won_closed" && /^won\b/i.test(String(row.outcome || "").trim());
}

const MILESTONES = ["booking_confirmed", "cargo_ready", "departed", "in_transit", "arrived", "customs_clearance", "delivered"] as const;

function shipmentDefaults(enquiry: Record<string, any>, combined: Array<{ agent_name?: string | null }>) {
  const text = String(enquiry.requirement || "");
  const lines = text.split("\n").map((line) => line.trim()).filter(Boolean);
  const candidates = [...lines, String(enquiry.title || "")];
  const laneLine = candidates.find((line) => /→|->/.test(line)) || candidates.find((line) => /\bto\b/i.test(line)) || "";
  const lane = laneLine.split(" · ")[0];
  const [origin, destination] = lane.split(/\s*(?:→|->|\bto\b)\s*/i).map((part) => part.trim());
  const modeOf = (value: string) => {
    const lower = value.toLowerCase();
    return /\bair\b/.test(lower) ? "Air"
      : /ocean|\bsea\b|fcl|lcl/.test(lower) ? "Ocean"
        : /\bland\b|\broad\b|truck/.test(lower) ? "Land"
          : /courier|express/.test(lower) ? "Courier"
            : null;
  };
  const mode = laneLine.split(" · ").slice(1).map(modeOf).find(Boolean) || modeOf(text);
  const weight = text.match(/(\d[\d,.]*)\s*(?:kg|kgs)\b/i);
  return {
    shipment_number: `SHP-${enquiry.enquiry_number}`,
    mode,
    origin: origin || null,
    destination: destination || null,
    carrier: combined.map((send) => send.agent_name).filter(Boolean).join(", ") || null,
    chargeable_weight: weight ? `${weight[1]} kg` : null,
  };
}

async function ensureShipment(enquiryId: string, userId: string) {
  const existing = await supabase.from("ops_shipments").select("*").eq("enquiry_id", enquiryId).maybeSingle();
  if (existing.error) throw new Error(existing.error.message);
  if (existing.data) return existing.data;
  const { data: enquiry } = await supabase.from("enquiries").select("id, enquiry_number, title, requirement").eq("id", enquiryId).maybeSingle();
  if (!enquiry) throw new Error("Enquiry not found");
  const { data: combined } = await supabase.from("enquiry_agent_sends").select("agent_name").eq("enquiry_id", enquiryId).eq("is_best", true);
  const { data, error } = await supabase
    .from("ops_shipments")
    .insert({ enquiry_id: enquiryId, ...shipmentDefaults(enquiry, combined || []), created_by: userId })
    .select("*")
    .single();
  if (error && /duplicate|unique/i.test(error.message || "")) {
    const again = await supabase.from("ops_shipments").select("*").eq("enquiry_id", enquiryId).single();
    return again.data;
  }
  if (error || !data) throw new Error(error?.message || "Could not open the shipment");
  return data;
}

async function refreshShipmentStatus(shipmentId: string) {
  const { data: events } = await supabase.from("ops_shipment_events").select("milestone").eq("shipment_id", shipmentId);
  const reached = (events || []).reduce((best, event) => Math.max(best, MILESTONES.indexOf(event.milestone)), -1);
  await supabase
    .from("ops_shipments")
    .update({ status: MILESTONES[Math.max(0, reached)], updated_at: new Date().toISOString() })
    .eq("id", shipmentId);
}

function firstAmount(text: string) {
  const match = String(text || "").replace(/,/g, "").match(/(\d+(?:\.\d+)?)/);
  return match ? Number(match[1]) : null;
}

function routeLine(row: { title?: string | null; requirement?: string | null }) {
  const line = String(row.requirement || "").split("\n").map((part) => part.trim()).find(Boolean);
  return line || row.title || "";
}

async function operationsEnquiryIds() {
  const flagged = await supabase.from("enquiries").select("id").eq("in_operations", true);
  if (!flagged.error) return (flagged.data || []).map((row) => row.id);
  const ops = await supabase.from("enquiry_operators").select("enquiry_id");
  return Array.from(new Set((ops.data || []).map((row) => row.enquiry_id)));
}

async function deleteOperationsEnquiryById(enquiryId: string) {
  const { data: quotes } = await supabase.from("quotations").select("id").eq("enquiry_id", enquiryId);
  const quoteIds = (quotes || []).map((row) => row.id);
  if (quoteIds.length) {
    const removedQuotes = await supabase.from("quotation_vendor_quotes").delete().in("quotation_id", quoteIds);
    if (removedQuotes.error) throw new Error(removedQuotes.error.message);
    const removed = await supabase.from("quotations").delete().in("id", quoteIds);
    if (removed.error) throw new Error(removed.error.message);
  }
  await supabase.from("enquiry_updates").delete().eq("enquiry_id", enquiryId);
  await supabase.from("enquiry_agent_sends").delete().eq("enquiry_id", enquiryId);
  await supabase.from("enquiry_operators").delete().eq("enquiry_id", enquiryId);
  const { error } = await supabase.from("enquiries").delete().eq("id", enquiryId);
  if (error) throw new Error(error.message);
}

async function rememberCustomer(company?: string | null, contact?: string | null, email?: string | null, phone?: string | null) {
  const name = String(company || "").trim();
  if (name.length < 2) return;
  const lookup = await supabase.from("operations_customers").select("id, contact_name, email, phone").ilike("company_name", name).limit(1);
  if (lookup.error) return;
  const row = lookup.data?.[0];
  const next = {
    contact_name: contact || row?.contact_name || null,
    email: email || row?.email || null,
    phone: phone || row?.phone || null,
  };
  if (row) {
    await supabase.from("operations_customers").update(next).eq("id", row.id);
    return;
  }
  await supabase.from("operations_customers").insert({ company_name: name, ...next });
}

// GET /api/operations/pipeline
router.get("/pipeline", async (req, res) => {
  const access = await requireOperations(req, res);
  if (!access) return;

  const includeClosed = req.query.closed === "1";
  const opsIds = await operationsEnquiryIds();
  const enquiryCols = "id, enquiry_number, title, requirement, stage, created_at, created_by, prospect_name, client_email, client_currency, standalone_project_name, client_price_notes, outcome, notes";
  const emptyId = "00000000-0000-0000-0000-000000000000";
  const scopeIds = opsIds.length ? opsIds : [emptyId];

  const openQuery = supabase
    .from("enquiries")
    .select(enquiryCols)
    .in("id", scopeIds)
    .neq("stage", "won_closed")
    .neq("stage", "lost_closed")
    .order("created_at", { ascending: false })
    .limit(400);
  const noRows = Promise.resolve({ data: [] as Array<Record<string, never>>, error: null });
  const closedQuery = includeClosed
    ? supabase.from("enquiries").select(enquiryCols).in("id", scopeIds).eq("stage", "lost_closed").order("created_at", { ascending: false }).limit(200)
    : null;
  const wonQuery = includeClosed
    ? supabase.from("enquiries").select(enquiryCols).in("id", scopeIds).eq("stage", "won_closed").order("created_at", { ascending: false }).limit(300)
    : null;

  const [{ data: members }, openRes, closedRes, wonRes] = await Promise.all([
    supabase.from("users").select("id, full_name").eq("in_operations", true).eq("is_active", true).order("full_name"),
    openQuery,
    closedQuery ?? noRows,
    wonQuery ?? noRows,
  ]);
  const error = openRes.error || closedRes.error || wonRes.error;
  const enquiries = [...(openRes.data || []), ...(wonRes.data || []), ...(closedRes.data || [])] as Array<Record<string, any>>;
  let directoryQuery = await supabase.from("operations_agents").select("id, company_name, contact_name, email, phone, country, mode, created_at").order("company_name");
  if (directoryQuery.error && /country|mode/i.test(directoryQuery.error.message || "")) {
    directoryQuery = await supabase.from("operations_agents").select("id, company_name, contact_name, email, phone, created_at").order("company_name") as typeof directoryQuery;
  }
  const customersQuery = await supabase.from("operations_customers").select("id, company_name, contact_name, email, phone, created_at").order("company_name");
  const directoryFallback = directoryQuery.error && /phone/i.test(directoryQuery.error.message || "")
    ? await supabase.from("operations_agents").select("id, company_name, contact_name, email, created_at").order("company_name")
    : null;
  const directory = (directoryFallback ? (directoryFallback.data || []).map((row) => ({ ...row, phone: null as string | null })) : directoryQuery.data || []).map((row) => ({
    ...row,
    country: (row as { country?: string | null }).country ?? null,
    mode: (row as { mode?: string | null }).mode ?? null,
  }));
  const directoryError = directoryFallback ? directoryFallback.error : directoryQuery.error;

  if (error) return res.status(500).json({ error: error.message });
  if (directoryError) return res.status(500).json({ error: directoryError.message });
  const customers = customersQuery.error ? [] : customersQuery.data || [];

  const rows = enquiries || [];
  const ids = rows.map((row) => row.id);
  let operators: Array<{ enquiry_id: string; user_id: string; status: string; joined_at: string }> = [];
  let sends: Array<Record<string, any>> = [];
  let updates: Array<Record<string, any>> = [];
  let shipments: Array<{ id: string; enquiry_id: string; shipment_number: string; status: string; eta: string | null }> = [];
  if (ids.length) {
    const [opRes, sendRes, updateRes, shipRes] = await Promise.all([
      supabase.from("enquiry_operators").select("enquiry_id, user_id, status, joined_at").in("enquiry_id", ids),
      supabase.from("enquiry_agent_sends").select("*").in("enquiry_id", ids).order("sent_at", { ascending: true }),
      supabase.from("enquiry_updates").select("id, enquiry_id, user_id, body, created_at").in("enquiry_id", ids).order("created_at", { ascending: false }),
      supabase.from("ops_shipments").select("id, enquiry_id, shipment_number, status, eta").in("enquiry_id", ids),
    ]);
    if (opRes.error) return res.status(500).json({ error: opRes.error.message });
    if (sendRes.error) return res.status(500).json({ error: sendRes.error.message });
    if (updateRes.error) return res.status(500).json({ error: updateRes.error.message });
    operators = opRes.data || [];
    sends = sendRes.data || [];
    updates = updateRes.data || [];
    shipments = shipRes.error ? [] : shipRes.data || [];
  }

  const nameIds = new Set<string>([
    ...(members || []).map((m) => m.id),
    ...operators.map((o) => o.user_id),
    ...sends.map((s) => s.user_id),
    ...updates.map((u) => u.user_id).filter(Boolean),
    ...rows.map((row) => row.created_by).filter(Boolean),
  ]);
  let names: Record<string, string> = {};
  if (nameIds.size) {
    const { data: people } = await supabase.from("users").select("id, full_name").in("id", Array.from(nameIds));
    names = (people || []).reduce((acc: Record<string, string>, person) => {
      acc[person.id] = person.full_name || "Operations";
      return acc;
    }, {});
  }

  const openRows = rows.filter((row) => {
    const flags = quoteFlags(row.client_price_notes);
    return !CLOSED.includes(row.stage) && !flags.sent && !flags.revised;
  });
  const openIds = new Set(openRows.map((row) => row.id));
  const rank = new Map(openRows.map((row, index) => [row.id, index + 1]));

  const workloadMap = new Map<string, { user_id: string; full_name: string; open_count: number; rates_awaited: number }>();
  for (const member of members || []) {
    workloadMap.set(member.id, {
      user_id: member.id,
      full_name: member.full_name || "Operations",
      open_count: 0,
      rates_awaited: 0,
    });
  }

  const inquiries = rows.map((row) => {
    const rowSends = sends.filter((send) => send.enquiry_id === row.id);
    const rowOps = operators.filter((op) => op.enquiry_id === row.id);
    const flags = quoteFlags(row.client_price_notes);
    const shipment = shipments.find((item) => item.enquiry_id === row.id) || null;
    return {
      ...row,
      route: routeLine(row),
      shipment,
      column: isWon(row) || (shipment && row.stage === "won_closed")
        ? "shipment"
        : CLOSED.includes(row.stage)
        ? "closed"
        : flags.revised
          ? "revised"
          : flags.sent
            ? "quote_sent"
            : columnFor(rowSends),
      priority_rank: rank.get(row.id) ?? null,
      rates_sent: rowSends.length,
      rates_received: rowSends.filter((send) => hasQuote(send)).length,
      operators: rowOps.map((op) => ({
        user_id: op.user_id,
        full_name: names[op.user_id] || "Operations",
        status: op.status,
      })),
      sends: rowSends.map((send) => ({
        ...send,
        user_name: names[send.user_id] || "Operations",
      })),
      updates: updates
        .filter((update) => update.enquiry_id === row.id)
        .map((update) => ({
          ...update,
          user_name: names[update.user_id] || "Operations",
        })),
    };
  }) as Array<Record<string, any>>;

  for (const inquiry of inquiries) {
    if (!openIds.has(inquiry.id)) continue;
    for (const op of inquiry.operators) {
      const current = workloadMap.get(op.user_id) || {
        user_id: op.user_id,
        full_name: op.full_name,
        open_count: 0,
        rates_awaited: 0,
      };
      current.open_count += 1;
      const own = (inquiry.sends as unknown as Array<{ user_id: string; quoted_price?: number | null }>).filter((send) => send.user_id === op.user_id);
      if (!own.some((send) => hasQuote(send))) current.rates_awaited += 1;
      workloadMap.set(op.user_id, current);
    }
  }

  const numberById = new Map(rows.map((row) => [row.id, row.enquiry_number]));
  const activity: Array<{ id: string; at: string; user_id: string | null; user_name: string; enquiry_id: string; enquiry_number: string; text: string }> = [];
  for (const row of rows) {
    activity.push({
      id: `created-${row.id}`,
      at: row.created_at,
      user_id: row.created_by,
      user_name: names[row.created_by] || "Operations",
      enquiry_id: row.id,
      enquiry_number: row.enquiry_number,
      text: "created the inquiry",
    });
  }
  for (const op of operators) {
    activity.push({
      id: `join-${op.enquiry_id}-${op.user_id}`,
      at: op.joined_at,
      user_id: op.user_id,
      user_name: names[op.user_id] || "Operations",
      enquiry_id: op.enquiry_id,
      enquiry_number: numberById.get(op.enquiry_id) || "",
      text: "started work",
    });
  }
  for (const send of sends) {
    activity.push({
      id: `send-${send.id}`,
      at: send.sent_at,
      user_id: send.user_id,
      user_name: names[send.user_id] || "Operations",
      enquiry_id: send.enquiry_id,
      enquiry_number: numberById.get(send.enquiry_id) || "",
      text: `contacted ${send.agent_name}`,
    });
    if (hasQuote(send)) {
      activity.push({
        id: `rate-${send.id}`,
        at: send.quoted_at || send.sent_at,
        user_id: send.user_id,
        user_name: names[send.user_id] || "Operations",
        enquiry_id: send.enquiry_id,
        enquiry_number: numberById.get(send.enquiry_id) || "",
        text: `got a quote from ${send.agent_name}`,
      });
    }
    if (send.is_best) {
      activity.push({
        id: `best-${send.id}`,
        at: send.chosen_at || send.quoted_at || send.sent_at,
        user_id: send.user_id,
        user_name: names[send.user_id] || "Operations",
        enquiry_id: send.enquiry_id,
        enquiry_number: numberById.get(send.enquiry_id) || "",
        text: `selected ${send.agent_name} for the combined quote`,
      });
    }
  }
  for (const update of updates) {
    activity.push({
      id: `update-${update.id}`,
      at: update.created_at,
      user_id: update.user_id,
      user_name: names[update.user_id] || "Operations",
      enquiry_id: update.enquiry_id,
      enquiry_number: numberById.get(update.enquiry_id) || "",
      text: `posted: ${update.body}`,
    });
  }
  activity.sort((a, b) => new Date(b.at).getTime() - new Date(a.at).getTime());

  const agentStats = (directory || []).map((agent) => {
    const matched = sends.filter((send) => String(send.agent_name || "").trim().toLowerCase() === String(agent.company_name || "").trim().toLowerCase());
    return {
      ...agent,
      requests: matched.length,
      rates: matched.filter((send) => hasQuote(send)).length,
      chosen: matched.filter((send) => send.is_best).length,
    };
  });

  const customerStats = customers.map((customer) => {
    const company = String(customer.company_name || "").trim().toLowerCase();
    const mail = String(customer.email || "").trim().toLowerCase();
    const matched = inquiries.filter((inquiry) => {
      const names = [inquiry.standalone_project_name, inquiry.prospect_name].map((value) => String(value || "").trim().toLowerCase());
      const email = String((inquiry as { client_email?: string | null }).client_email || "").trim().toLowerCase();
      return (company && names.some((name) => name === company || name.includes(company))) || (mail && email === mail);
    });
    return { ...customer, inquiries: matched.length };
  });

  res.json({
    workload: Array.from(workloadMap.values()).sort((a, b) => b.open_count - a.open_count || a.full_name.localeCompare(b.full_name)),
    inquiries,
    activity,
    agents: agentStats,
    customers: customerStats,
    viewer_is_super_admin: access.superAdmin,
  });
});

// POST /api/operations/enquiries — paste inbox creates a real enquiry and starts work
router.post("/enquiries", async (req, res) => {
  const access = await requireOperations(req, res);
  if (!access) return;

  const parsed = createSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: "Validation failed", issues: parsed.error.issues });

  const { user_ids, customer_phone, customer_contact, ...fields } = parsed.data;
  const payload: Record<string, unknown> = {
    ...fields,
    stage: "new_enquiry",
    in_operations: true,
    owner_id: access.userId,
    created_by: access.userId,
    updated_by: access.userId,
  };
  if (!fields.enquiry_number) delete payload.enquiry_number;
  const received = String(fields.deadline || "").slice(0, 10);
  if (/^\d{4}-\d{2}-\d{2}$/.test(received)) payload.created_at = `${received}T12:00:00.000Z`;

  let inserted = await supabase
    .from("enquiries")
    .insert(payload)
    .select("id, enquiry_number, title, created_at")
    .single();
  if (inserted.error && /created_at/i.test(inserted.error.message || "")) {
    const { created_at: _created, ...withoutDate } = payload;
    inserted = await supabase.from("enquiries").insert(withoutDate).select("id, enquiry_number, title, created_at").single();
  }
  if (inserted.error && /in_operations/i.test(inserted.error.message || "")) {
    const { in_operations: _flag, ...withoutFlag } = payload;
    inserted = await supabase.from("enquiries").insert(withoutFlag).select("id, enquiry_number, title, created_at").single();
  }
  const { data, error } = inserted;

  if (error || !data) {
    if (/enquiry_number|duplicate|unique/i.test(error?.message || "")) {
      return res.status(409).json({ error: "That inquiry ID already exists. Edit it, or open the existing inquiry." });
    }
    return res.status(500).json({ error: error?.message || "Could not create the enquiry" });
  }

  const assignees = Array.from(new Set([access.userId, ...(user_ids || [])]));
  await supabase.from("enquiry_operators").upsert(
    assignees.map((userId) => ({ enquiry_id: data.id, user_id: userId, status: "working" })),
    { onConflict: "enquiry_id,user_id", ignoreDuplicates: true },
  );
  await rememberCustomer(fields.standalone_project_name, customer_contact, fields.client_email, customer_phone);

  res.status(201).json(data);
});

// POST /api/operations/enquiries/:id/join
router.post("/enquiries/:id/join", async (req, res) => {
  const access = await requireOperations(req, res);
  if (!access) return;

  const { data: enquiry } = await supabase.from("enquiries").select("id, stage").eq("id", req.params.id).maybeSingle();
  if (!enquiry) return res.status(404).json({ error: "Enquiry not found" });
  if (CLOSED.includes(enquiry.stage)) return res.status(400).json({ error: "This enquiry is already closed" });

  const { error } = await supabase.from("enquiry_operators").upsert(
    { enquiry_id: enquiry.id, user_id: access.userId, status: "working" },
    { onConflict: "enquiry_id,user_id", ignoreDuplicates: true },
  );
  if (error) return res.status(500).json({ error: error.message });
  res.json({ ok: true });
});

// PUT /api/operations/enquiries/:id/assignees — super admin picks who works this inquiry
router.put("/enquiries/:id/assignees", async (req, res) => {
  const access = await requireOperations(req, res);
  if (!access) return;
  if (!access.superAdmin) return res.status(403).json({ error: "Only a super admin can choose who works an inquiry" });

  const parsed = z.object({ user_ids: z.array(z.string().uuid()) }).safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: "Choose the people for this inquiry" });

  const { data: enquiry } = await supabase.from("enquiries").select("id, stage").eq("id", req.params.id).maybeSingle();
  if (!enquiry) return res.status(404).json({ error: "Enquiry not found" });
  if (CLOSED.includes(enquiry.stage)) return res.status(400).json({ error: "This enquiry is already closed" });

  const userIds = Array.from(new Set(parsed.data.user_ids));
  const { data: existing, error: existingError } = await supabase
    .from("enquiry_operators")
    .select("user_id")
    .eq("enquiry_id", enquiry.id);
  if (existingError) return res.status(500).json({ error: existingError.message });

  const keep = new Set(userIds);
  const remove = (existing || []).map((row) => row.user_id).filter((id) => !keep.has(id));
  if (remove.length) {
    const removed = await supabase.from("enquiry_operators").delete().eq("enquiry_id", enquiry.id).in("user_id", remove);
    if (removed.error) return res.status(500).json({ error: removed.error.message });
  }
  if (userIds.length) {
    const saved = await supabase.from("enquiry_operators").upsert(
      userIds.map((userId) => ({ enquiry_id: enquiry.id, user_id: userId, status: "working" })),
      { onConflict: "enquiry_id,user_id", ignoreDuplicates: true },
    );
    if (saved.error) return res.status(500).json({ error: saved.error.message });
  }
  res.json({ ok: true, user_ids: userIds });
});

// POST /api/operations/enquiries/:id/agents
router.post("/enquiries/:id/agents", async (req, res) => {
  const access = await requireOperations(req, res);
  if (!access) return;

  const parsed = z.object({
    agent_name: z.string().trim().min(2).optional(),
    contact_name: z.string().trim().optional().nullable(),
    contact_email: z.string().trim().optional().nullable(),
    contact_phone: z.string().trim().optional().nullable(),
    country: z.string().trim().optional().nullable(),
    mode: z.string().trim().optional().nullable(),
    saved_agent_ids: z.array(z.string().uuid()).optional(),
    vendor_id: z.string().uuid().optional().nullable(),
    currency: z.string().trim().optional().nullable(),
  }).safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: "Enter the agent name" });

  const { data: enquiry } = await supabase.from("enquiries").select("id, stage, client_currency").eq("id", req.params.id).maybeSingle();
  if (!enquiry) return res.status(404).json({ error: "Enquiry not found" });
  if (CLOSED.includes(enquiry.stage)) return res.status(400).json({ error: "This enquiry is already closed" });

  await supabase.from("enquiry_operators").upsert(
    { enquiry_id: enquiry.id, user_id: access.userId, status: "working" },
    { onConflict: "enquiry_id,user_id", ignoreDuplicates: true },
  );

  const toAdd: Array<{ agent_name: string; contact_name: string | null; contact_email: string | null; contact_phone: string | null; country: string | null; mode: string | null }> = [];
  if (parsed.data.saved_agent_ids?.length) {
    let savedQuery = await supabase
      .from("operations_agents")
      .select("company_name, contact_name, email, phone, country, mode")
      .in("id", parsed.data.saved_agent_ids);
    if (savedQuery.error && /country|mode/i.test(savedQuery.error.message || "")) {
      savedQuery = await supabase.from("operations_agents").select("company_name, contact_name, email, phone").in("id", parsed.data.saved_agent_ids) as typeof savedQuery;
    }
    const savedFallback = savedQuery.error && /phone/i.test(savedQuery.error.message || "")
      ? await supabase.from("operations_agents").select("company_name, contact_name, email").in("id", parsed.data.saved_agent_ids)
      : null;
    const saved = savedFallback ? (savedFallback.data || []).map((row) => ({ ...row, phone: null as string | null })) : savedQuery.data;
    const error = savedFallback ? savedFallback.error : savedQuery.error;
    if (error) return res.status(500).json({ error: error.message });
    for (const agent of saved || []) {
      toAdd.push({
        agent_name: agent.company_name,
        contact_name: agent.contact_name,
        contact_email: agent.email,
        contact_phone: agent.phone,
        country: (agent as { country?: string | null }).country || null,
        mode: parseAgentMode((agent as { mode?: string | null }).mode),
      });
    }
  }
  if (parsed.data.agent_name) {
    toAdd.push({
      agent_name: parsed.data.agent_name,
      contact_name: parsed.data.contact_name || null,
      contact_email: parsed.data.contact_email || null,
      contact_phone: parsed.data.contact_phone || null,
      country: parsed.data.country?.trim() || null,
      mode: parseAgentMode(parsed.data.mode),
    });
  }
  if (!toAdd.length) return res.status(400).json({ error: "Enter the agent name" });

  const created = [];
  for (const agent of toAdd) {
    try {
      await rememberAgent(agent.agent_name, agent.contact_name, agent.contact_email, agent.contact_phone, agent.country, agent.mode);
    } catch {
      /* directory unique index may still be in place; the inquiry send is saved anyway */
    }
    const payload: Record<string, unknown> = {
      enquiry_id: enquiry.id,
      user_id: access.userId,
      agent_name: agent.agent_name,
      contact_name: agent.contact_name,
      contact_email: agent.contact_email,
      contact_phone: agent.contact_phone,
      country: agent.country,
      mode: agent.mode,
      vendor_id: parsed.data.vendor_id || null,
      currency: parsed.data.currency || enquiry.client_currency || "GBP",
    };
    let result = await supabase.from("enquiry_agent_sends").insert(payload).select("*").single();
    if (result.error && /country|mode/i.test(result.error.message || "")) {
      const { country: _country, mode: _mode, ...withoutPlace } = payload;
      result = await supabase.from("enquiry_agent_sends").insert(withoutPlace).select("*").single();
    }
    if (result.error && /contact_phone/i.test(result.error.message || "")) {
      const { contact_phone: _phone, ...withoutPhone } = payload;
      result = await supabase.from("enquiry_agent_sends").insert(withoutPhone).select("*").single();
    }
    const { data, error } = result;
    if (error || !data) return res.status(500).json({ error: error?.message || "Could not add the agent" });
    created.push(data);
  }

  res.status(201).json(created.length === 1 ? created[0] : created);
});

async function rememberAgent(
  company: string,
  contact?: string | null,
  email?: string | null,
  phone?: string | null,
  country?: string | null,
  mode?: string | null,
) {
  const name = company.trim();
  if (name.length < 2) return;
  const who = String(contact || "").trim();
  let lookup = await supabase.from("operations_agents").select("id, contact_name, email, phone, country, mode").ilike("company_name", name);
  if (lookup.error && /country|mode/i.test(lookup.error.message || "")) {
    lookup = await supabase.from("operations_agents").select("id, contact_name, email, phone").ilike("company_name", name) as typeof lookup;
  }
  const existing = lookup.error && /phone/i.test(lookup.error.message || "")
    ? await supabase.from("operations_agents").select("id, contact_name, email").ilike("company_name", name)
    : null;
  const rows = ((existing ? existing.data : lookup.data) || []) as Array<{ id: string; contact_name?: string | null; email?: string | null; phone?: string | null; country?: string | null; mode?: string | null }>;
  const row = who
    ? rows.find((item) => String(item.contact_name || "").trim().toLowerCase() === who.toLowerCase())
    : rows.find((item) => !String(item.contact_name || "").trim()) || (rows.length === 1 ? rows[0] : undefined);
  const next = {
    contact_name: who || row?.contact_name || null,
    email: email || row?.email || null,
    phone: phone || row?.phone || null,
    country: String(country || "").trim() || row?.country || null,
    mode: parseAgentMode(mode) || row?.mode || null,
  };
  if (row) {
    let updated = await supabase.from("operations_agents").update(next).eq("id", row.id);
    if (updated.error && /country|mode/i.test(updated.error.message || "")) {
      const { country: _c, mode: _m, ...withoutPlace } = next;
      updated = await supabase.from("operations_agents").update(withoutPlace).eq("id", row.id);
    }
    if (updated.error && /phone/i.test(updated.error.message || "")) {
      await supabase.from("operations_agents").update({ contact_name: next.contact_name, email: next.email }).eq("id", row.id);
    }
    return;
  }
  let inserted = await supabase.from("operations_agents").insert({ company_name: name, ...next });
  if (inserted.error && /country|mode/i.test(inserted.error.message || "")) {
    const { country: _c, mode: _m, ...withoutPlace } = next;
    inserted = await supabase.from("operations_agents").insert({ company_name: name, ...withoutPlace });
  }
  if (inserted.error && /phone/i.test(inserted.error.message || "")) {
    const retry = await supabase.from("operations_agents").insert({ company_name: name, contact_name: next.contact_name, email: next.email });
    if (retry.error && /unique|duplicate/i.test(retry.error.message || "")) {
      throw new Error("This company already has a contact saved. Run the agent-contacts migration to add more people, or edit the existing contact.");
    }
    return;
  }
  if (inserted.error && /unique|duplicate/i.test(inserted.error.message || "")) {
    throw new Error("This company already has a contact saved. Run supabase/migrations/056_operations_agent_contacts.sql in the Supabase SQL editor to allow more people at the same company.");
  }
  if (inserted.error) throw new Error(inserted.error.message);
}

// PUT /api/operations/agents/:id — record the rate
router.put("/agents/:id", async (req, res) => {
  const access = await requireOperations(req, res);
  if (!access) return;

  const parsed = z.object({
    quoted_price: z.number().positive().optional().nullable(),
    currency: z.string().trim().optional().nullable(),
    notes: z.string().optional().nullable(),
    screenshot_url: z.string().trim().max(8000).optional().nullable(),
  }).safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: "Paste the quote you received" });
  const quoteText = parsed.data.notes ?? undefined;
  const screenshot = parsed.data.screenshot_url === undefined ? undefined : (parsed.data.screenshot_url || null);
  const amount = parsed.data.quoted_price ?? (quoteText ? firstAmount(quoteText) : null);
  if (amount == null && !String(quoteText || "").trim() && !screenshot) return res.status(400).json({ error: "Paste the quote or upload a rate screenshot" });

  const { data: send } = await supabase.from("enquiry_agent_sends").select("*").eq("id", req.params.id).maybeSingle();
  if (!send) return res.status(404).json({ error: "Agent send not found" });
  if (!(await canWorkSend(access, send))) {
    return res.status(403).json({ error: "Join this inquiry before adding a quote" });
  }

  const patch: Record<string, unknown> = {
    quoted_price: amount ?? send.quoted_price,
    currency: parsed.data.currency || send.currency,
    notes: quoteText !== undefined ? quoteText : send.notes,
    quoted_at: new Date().toISOString(),
  };
  if (screenshot !== undefined) patch.rate_screenshot_url = screenshot;

  let { data, error } = await supabase.from("enquiry_agent_sends").update(patch).eq("id", send.id).select("*").single();
  if (error && screenshot !== undefined && /rate_screenshot/i.test(error.message || "")) {
    delete patch.rate_screenshot_url;
    const retry = await supabase.from("enquiry_agent_sends").update(patch).eq("id", send.id).select("*").single();
    data = retry.data;
    error = retry.error;
  }

  if (error || !data) return res.status(500).json({ error: error?.message || "Could not save the rate" });

  if (send.vendor_quote_id) {
    await supabase
      .from("quotation_vendor_quotes")
      .update({
        quoted_price: amount,
        currency: parsed.data.currency || send.currency,
      })
      .eq("id", send.vendor_quote_id);
  }

  res.json(data);
});

router.delete("/agents/:id", async (req, res) => {
  const access = await requireOperations(req, res);
  if (!access) return;
  const { data: send } = await supabase.from("enquiry_agent_sends").select("*").eq("id", req.params.id).maybeSingle();
  if (!send) return res.status(404).json({ error: "Agent send not found" });
  if (!(await canWorkSend(access, send))) {
    return res.status(403).json({ error: "Join this inquiry before removing an agent" });
  }
  if (send.vendor_quote_id) {
    const { data: quote } = await supabase.from("quotation_vendor_quotes").select("quotation_id, is_chosen").eq("id", send.vendor_quote_id).maybeSingle();
    if (quote?.is_chosen) {
      await supabase.from("quotations").update({ chosen_quote_id: null, updated_by: access.userId }).eq("id", quote.quotation_id);
      await supabase.from("quotation_vendor_quotes").update({ is_chosen: false }).eq("id", send.vendor_quote_id);
    }
  }
  const { error } = await supabase.from("enquiry_agent_sends").delete().eq("id", send.id);
  if (error) return res.status(500).json({ error: error.message });
  res.json({ ok: true });
});

// POST /api/operations/agents/:id/best — this person's best rate becomes the enquiry's chosen quote
router.post("/agents/:id/best", async (req, res) => {
  const access = await requireOperations(req, res);
  if (!access) return;

  const { data: send } = await supabase.from("enquiry_agent_sends").select("*").eq("id", req.params.id).maybeSingle();
  if (!send) return res.status(404).json({ error: "Agent send not found" });
  if (!(await canWorkSend(access, send))) {
    return res.status(403).json({ error: "Join this inquiry before choosing a best quote" });
  }
  if (send.is_best) {
    await supabase.from("enquiry_agent_sends").update({ is_best: false, chosen_at: null }).eq("id", send.id);
    return res.json({ ok: true, combined: false, enquiry_number: send.enquiry_id });
  }
  if (send.quoted_price == null && !String(send.notes || "").trim() && !String(send.rate_screenshot_url || "").trim()) {
    return res.status(400).json({ error: "Paste the quote or upload a screenshot before adding this agent to the combined quote" });
  }
  if (send.quoted_price == null) {
    const amount = firstAmount(send.notes || "") || 1;
    await supabase.from("enquiry_agent_sends").update({ quoted_price: amount }).eq("id", send.id);
    send.quoted_price = amount;
  }

  const { data: enquiry } = await supabase.from("enquiries").select("*").eq("id", send.enquiry_id).maybeSingle();
  if (!enquiry) return res.status(404).json({ error: "Enquiry not found" });

  const { data: actor } = await supabase.from("users").select("full_name").eq("id", send.user_id).maybeSingle();
  const who = actor?.full_name || "Operations";

  const chosenAt = new Date().toISOString();
  let vendorQuoteId = send.vendor_quote_id as string | null;
  let quotationId: string | null = null;
  try {
    const quotation = await ensureQuotation(enquiry, access.userId);
    quotationId = quotation.id;
    const note = [`Selected by ${who}`, send.notes].filter(Boolean).join(" — ");
    if (vendorQuoteId) {
      await supabase
        .from("quotation_vendor_quotes")
        .update({
          quoted_price: send.quoted_price,
          currency: send.currency || enquiry.client_currency || "GBP",
          vendor_name: send.agent_name,
          notes: note,
          logged_by: send.user_id,
          quote_received_at: chosenAt,
        })
        .eq("id", vendorQuoteId);
    } else {
      const { data: created } = await supabase
        .from("quotation_vendor_quotes")
        .insert({
          quotation_id: quotation.id,
          vendor_id: send.vendor_id,
          vendor_name: send.agent_name,
          quoted_price: send.quoted_price,
          currency: send.currency || enquiry.client_currency || "GBP",
          quote_received_at: chosenAt,
          notes: note,
          logged_by: send.user_id,
          is_chosen: false,
        })
        .select("id")
        .single();
      vendorQuoteId = created?.id || null;
    }
    if (vendorQuoteId) {
      await supabase.from("quotation_vendor_quotes").update({ is_chosen: true, quote_line_status: "finalised" }).eq("id", vendorQuoteId);
      await supabase.from("quotations").update({ chosen_quote_id: vendorQuoteId, updated_by: access.userId }).eq("id", quotation.id);
    }
  } catch {
    /* pipeline still records the combined agent even if the CRM quotation row cannot be opened */
  }

  await supabase.from("enquiry_agent_sends").update({
    is_best: true,
    vendor_quote_id: vendorQuoteId,
    chosen_at: chosenAt,
  }).eq("id", send.id);
  await supabase.from("enquiry_operators").update({ status: "quoted" }).eq("enquiry_id", send.enquiry_id).eq("user_id", send.user_id);

  res.json({ ok: true, combined: true, quotation_id: quotationId, vendor_quote_id: vendorQuoteId, enquiry_number: enquiry.enquiry_number });
});

const directorySchema = z.object({
  company_name: z.string().trim().min(2),
  contact_name: z.string().trim().optional().nullable(),
  email: z.string().trim().email().optional().nullable().or(z.literal("").transform(() => null)),
  phone: z.string().trim().optional().nullable(),
  country: z.string().trim().optional().nullable(),
  mode: z.enum(["Air", "Ocean", "Land", ""]).optional().nullable(),
});

router.post("/directory", async (req, res) => {
  const access = await requireOperations(req, res);
  if (!access) return;
  const parsed = directorySchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: "Enter the agent company" });
  try {
    await rememberAgent(parsed.data.company_name, parsed.data.contact_name, parsed.data.email, parsed.data.phone, parsed.data.country, parsed.data.mode);
  } catch (err) {
    return res.status(400).json({ error: err instanceof Error ? err.message : "Could not save the contact" });
  }
  let query = supabase.from("operations_agents").select("*").ilike("company_name", parsed.data.company_name);
  if (parsed.data.contact_name) query = query.ilike("contact_name", parsed.data.contact_name);
  const { data } = await query.order("created_at", { ascending: false }).limit(1);
  res.status(201).json(data?.[0] || { ok: true });
});

router.put("/directory/:id", async (req, res) => {
  const access = await requireOperations(req, res);
  if (!access) return;
  const parsed = directorySchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: "Enter the agent company" });
  const changes = {
    company_name: parsed.data.company_name,
    contact_name: parsed.data.contact_name || null,
    email: parsed.data.email || null,
    phone: parsed.data.phone || null,
    country: parsed.data.country?.trim() || null,
    mode: parseAgentMode(parsed.data.mode),
  };
  let result = await supabase.from("operations_agents").update(changes).eq("id", req.params.id).select("*").single();
  if (result.error && /country|mode/i.test(result.error.message || "")) {
    const { country: _c, mode: _m, ...withoutPlace } = changes;
    result = await supabase.from("operations_agents").update(withoutPlace).eq("id", req.params.id).select("*").single();
  }
  if (result.error && /phone/i.test(result.error.message || "")) {
    const { phone: _phone, ...withoutPhone } = changes;
    result = await supabase.from("operations_agents").update(withoutPhone).eq("id", req.params.id).select("*").single();
  }
  const { data, error } = result;
  if (error || !data) return res.status(500).json({ error: error?.message || "Could not update the agent" });
  res.json(data);
});

router.delete("/directory/:id", async (req, res) => {
  const access = await requireOperations(req, res);
  if (!access) return;
  const { error } = await supabase.from("operations_agents").delete().eq("id", req.params.id);
  if (error) return res.status(500).json({ error: error.message });
  res.json({ ok: true });
});

router.put("/enquiries/:id/pricing", async (req, res) => {
  const access = await requireOperations(req, res);
  if (!access) return;
  const parsed = z.object({
    profit: z.string().optional().nullable(),
    final: z.string().optional().nullable(),
    sent: z.boolean().optional(),
    sent_at: z.string().optional().nullable(),
    revised: z.string().optional().nullable(),
    revised_profit: z.string().optional().nullable(),
    revised_at: z.string().optional().nullable(),
    revised_sent: z.boolean().optional(),
  }).safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: "Save the quote first" });

  const { data: enquiry } = await supabase.from("enquiries").select("id, stage").eq("id", req.params.id).maybeSingle();
  if (!enquiry) return res.status(404).json({ error: "Enquiry not found" });
  if (!(await canWorkSend(access, { user_id: "", enquiry_id: enquiry.id })) && !access.superAdmin) {
    return res.status(403).json({ error: "Join this inquiry before saving the quote" });
  }

  const notes = JSON.stringify({
    profit: String(parsed.data.profit || "").trim(),
    final: String(parsed.data.final || "").trim(),
    sent: Boolean(parsed.data.sent),
    sent_at: parsed.data.sent_at || undefined,
    revised: String(parsed.data.revised || "").trim() || undefined,
    revised_profit: String(parsed.data.revised_profit || "").trim() || undefined,
    revised_at: parsed.data.revised_at || undefined,
    revised_sent: Boolean(parsed.data.revised_sent),
  });
  const patch: Record<string, unknown> = {
    client_price_notes: notes,
    updated_by: access.userId,
  };
  if (!CLOSED.includes(enquiry.stage)) {
    if (String(parsed.data.revised || "").trim()) patch.stage = "follow_up";
    else if (parsed.data.sent) patch.stage = "quote_sent";
  }
  const { data, error } = await supabase.from("enquiries").update(patch).eq("id", enquiry.id).select("id, client_price_notes, stage").single();
  if (error || !data) return res.status(500).json({ error: error?.message || "Could not save the quote" });
  res.json(data);
});

router.post("/enquiries/:id/updates", async (req, res) => {
  const access = await requireOperations(req, res);
  if (!access) return;
  const parsed = z.object({ body: z.string().trim().min(1).max(2000) }).safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: "Write an update first" });
  const { data: enquiry } = await supabase.from("enquiries").select("id").eq("id", req.params.id).maybeSingle();
  if (!enquiry) return res.status(404).json({ error: "Enquiry not found" });
  const { data, error } = await supabase
    .from("enquiry_updates")
    .insert({ enquiry_id: enquiry.id, user_id: access.userId, body: parsed.data.body })
    .select("*")
    .single();
  if (error || !data) return res.status(500).json({ error: error?.message || "Could not post the update" });
  res.status(201).json(data);
});

router.post("/enquiries/:id/close", async (req, res) => {
  const access = await requireOperations(req, res);
  if (!access) return;
  const parsed = z.object({
    outcome: z.enum(["Won", "Closed", "Lost", "No response", "Follow-up closed"]).optional(),
    remark: z.string().trim().optional().nullable(),
  }).safeParse(req.body || {});
  const outcome = parsed.success ? parsed.data.outcome || "Closed" : "Closed";
  const remark = parsed.success ? parsed.data.remark || null : null;
  const { data, error } = await supabase
    .from("enquiries")
    .update({
      stage: outcome === "Lost" || outcome === "No response" ? "lost_closed" : "won_closed",
      outcome: [outcome, remark].filter(Boolean).join(" — "),
      updated_by: access.userId,
    })
    .eq("id", req.params.id)
    .select("id, enquiry_number, stage, outcome")
    .single();
  if (error || !data) return res.status(500).json({ error: error?.message || "Could not close the inquiry" });
  let shipment = null;
  if (outcome === "Won") {
    try {
      shipment = await ensureShipment(data.id, access.userId);
    } catch (err) {
      return res.status(500).json({ error: err instanceof Error ? err.message : "Inquiry is won, but the shipment could not be opened" });
    }
  }
  res.json({ ...data, shipment });
});

async function shipmentBundle(shipmentId: string) {
  const [shipRes, eventRes, docRes] = await Promise.all([
    supabase.from("ops_shipments").select("*").eq("id", shipmentId).maybeSingle(),
    supabase.from("ops_shipment_events").select("*").eq("shipment_id", shipmentId).order("event_at", { ascending: false }),
    supabase.from("ops_shipment_documents").select("*").eq("shipment_id", shipmentId).order("created_at", { ascending: false }),
  ]);
  if (shipRes.error) throw new Error(shipRes.error.message);
  if (!shipRes.data) return null;
  const userIds = Array.from(new Set([...(eventRes.data || []).map((row) => row.created_by), ...(docRes.data || []).map((row) => row.uploaded_by)].filter(Boolean)));
  let names: Record<string, string> = {};
  if (userIds.length) {
    const { data: people } = await supabase.from("users").select("id, full_name").in("id", userIds);
    names = Object.fromEntries((people || []).map((person) => [person.id, person.full_name || "Operations"]));
  }
  return {
    shipment: shipRes.data,
    events: (eventRes.data || []).map((row) => ({ ...row, created_by_name: row.created_by ? names[row.created_by] || "Operations" : null })),
    documents: (docRes.data || []).map((row) => ({ ...row, uploaded_by_name: row.uploaded_by ? names[row.uploaded_by] || "Operations" : null })),
  };
}

async function shipmentFor(req: express.Request, res: express.Response) {
  const access = await requireOperations(req, res);
  if (!access) return null;
  const { data: shipment } = await supabase.from("ops_shipments").select("id, enquiry_id").eq("id", req.params.id).maybeSingle();
  if (!shipment) {
    res.status(404).json({ error: "Shipment not found" });
    return null;
  }
  return { access, shipment };
}

// GET /api/operations/enquiries/:id/shipment — opens the shipment for a won inquiry
router.get("/enquiries/:id/shipment", async (req, res) => {
  const access = await requireOperations(req, res);
  if (!access) return;
  const { data: enquiry } = await supabase.from("enquiries").select("id, stage, outcome").eq("id", req.params.id).maybeSingle();
  if (!enquiry) return res.status(404).json({ error: "Enquiry not found" });
  const { data: existing } = await supabase.from("ops_shipments").select("id").eq("enquiry_id", enquiry.id).maybeSingle();
  if (!existing && !isWon(enquiry)) return res.status(404).json({ error: "Close this inquiry as Won to open the shipment" });
  try {
    const shipment = existing || (await ensureShipment(enquiry.id, access.userId));
    res.json(await shipmentBundle(shipment.id));
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : "Could not open the shipment" });
  }
});

router.get("/shipments/:id", async (req, res) => {
  const ctx = await shipmentFor(req, res);
  if (!ctx) return;
  res.json(await shipmentBundle(ctx.shipment.id));
});

const optionalText = z.string().trim().max(500).optional().nullable();
const optionalDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().nullable().or(z.literal("").transform(() => null));

router.put("/shipments/:id", async (req, res) => {
  const ctx = await shipmentFor(req, res);
  if (!ctx) return;
  const parsed = z.object({
    shipment_number: z.string().trim().min(1).max(120).optional(),
    mode: optionalText,
    origin: optionalText,
    destination: optionalText,
    etd: optionalDate,
    eta: optionalDate,
    carrier: optionalText,
    flight_or_vessel: optionalText,
    awb_bl: optionalText,
    chargeable_weight: optionalText,
  }).safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: "Check the shipment details and try again" });
  const patch: Record<string, unknown> = { updated_at: new Date().toISOString() };
  for (const [key, value] of Object.entries(parsed.data)) {
    if (value !== undefined) patch[key] = typeof value === "string" ? value.trim() || null : value;
  }
  const { error } = await supabase.from("ops_shipments").update(patch).eq("id", ctx.shipment.id);
  if (error) return res.status(500).json({ error: error.message });
  res.json(await shipmentBundle(ctx.shipment.id));
});

const eventSchema = z.object({
  milestone: z.enum(MILESTONES),
  event_at: z.string().min(10),
  location: optionalText,
  remark: z.string().trim().max(2000).optional().nullable(),
});

router.post("/shipments/:id/events", async (req, res) => {
  const ctx = await shipmentFor(req, res);
  if (!ctx) return;
  const parsed = eventSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: "Choose a milestone and date" });
  const when = new Date(parsed.data.event_at);
  if (Number.isNaN(when.getTime())) return res.status(400).json({ error: "Enter a valid date and time" });
  const { error } = await supabase.from("ops_shipment_events").insert({
    shipment_id: ctx.shipment.id,
    milestone: parsed.data.milestone,
    event_at: when.toISOString(),
    location: parsed.data.location || null,
    remark: parsed.data.remark || null,
    created_by: ctx.access.userId,
  });
  if (error) return res.status(500).json({ error: error.message });
  await refreshShipmentStatus(ctx.shipment.id);
  res.status(201).json(await shipmentBundle(ctx.shipment.id));
});

router.put("/shipments/:id/events/:eventId", async (req, res) => {
  const ctx = await shipmentFor(req, res);
  if (!ctx) return;
  const parsed = eventSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: "Choose a milestone and date" });
  const when = new Date(parsed.data.event_at);
  if (Number.isNaN(when.getTime())) return res.status(400).json({ error: "Enter a valid date and time" });
  const { error } = await supabase
    .from("ops_shipment_events")
    .update({
      milestone: parsed.data.milestone,
      event_at: when.toISOString(),
      location: parsed.data.location || null,
      remark: parsed.data.remark || null,
    })
    .eq("id", req.params.eventId)
    .eq("shipment_id", ctx.shipment.id);
  if (error) return res.status(500).json({ error: error.message });
  await refreshShipmentStatus(ctx.shipment.id);
  res.json(await shipmentBundle(ctx.shipment.id));
});

router.delete("/shipments/:id/events/:eventId", async (req, res) => {
  const ctx = await shipmentFor(req, res);
  if (!ctx) return;
  const { error } = await supabase.from("ops_shipment_events").delete().eq("id", req.params.eventId).eq("shipment_id", ctx.shipment.id);
  if (error) return res.status(500).json({ error: error.message });
  await refreshShipmentStatus(ctx.shipment.id);
  res.json(await shipmentBundle(ctx.shipment.id));
});

router.post("/shipments/:id/documents", async (req, res) => {
  const ctx = await shipmentFor(req, res);
  if (!ctx) return;
  const parsed = z.object({
    doc_type: z.enum(["Booking confirmation", "AWB/BL", "Commercial invoice", "Packing list", "Other"]).default("Other"),
    file_name: z.string().trim().min(1).max(300),
    file_url: z.string().trim().min(1).max(8000),
    size: z.number().int().nonnegative().optional().nullable(),
  }).safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: "Upload the file first" });
  const { error } = await supabase.from("ops_shipment_documents").insert({
    shipment_id: ctx.shipment.id,
    ...parsed.data,
    size: parsed.data.size ?? null,
    uploaded_by: ctx.access.userId,
  });
  if (error) return res.status(500).json({ error: error.message });
  res.status(201).json(await shipmentBundle(ctx.shipment.id));
});

router.delete("/shipments/:id/documents/:docId", async (req, res) => {
  const ctx = await shipmentFor(req, res);
  if (!ctx) return;
  const { error } = await supabase.from("ops_shipment_documents").delete().eq("id", req.params.docId).eq("shipment_id", ctx.shipment.id);
  if (error) return res.status(500).json({ error: error.message });
  res.json(await shipmentBundle(ctx.shipment.id));
});

router.delete("/enquiries/:id", async (req, res) => {
  const access = await requireOperations(req, res);
  if (!access) return;
  try {
    await deleteOperationsEnquiryById(req.params.id);
  } catch (err) {
    return res.status(500).json({ error: err instanceof Error ? err.message : "Could not delete the inquiry" });
  }
  res.json({ ok: true });
});

router.get("/crm-people", async (req, res) => {
  const access = await requireOperations(req, res);
  if (!access) return;
  const { data, error } = await supabase
    .from("users")
    .select("id, full_name, email, in_operations, is_active")
    .eq("is_active", true)
    .order("full_name");
  if (error) return res.status(500).json({ error: error.message });
  res.json({
    data: (data || []).map((row) => ({
      id: row.id,
      full_name: row.full_name || row.email || "User",
      email: row.email,
      in_operations: Boolean(row.in_operations),
    })),
  });
});

router.post("/team", async (req, res) => {
  const access = await requireOperations(req, res);
  if (!access) return;
  const parsed = z.object({ user_ids: z.array(z.string().uuid()).min(1) }).safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: "Choose someone from CRM" });
  const { data, error } = await supabase
    .from("users")
    .update({ in_operations: true })
    .in("id", parsed.data.user_ids)
    .eq("is_active", true)
    .select("id, full_name, email, in_operations");
  if (error) return res.status(500).json({ error: error.message });
  for (const row of data || []) invalidateAuthCacheForUser(row.id);
  if (!data?.length) return res.status(404).json({ error: "No matching CRM users were found" });
  res.json({ data });
});

const customerSchema = z.object({
  company_name: z.string().trim().min(2),
  contact_name: z.string().trim().optional().nullable(),
  email: z.string().trim().email().optional().nullable().or(z.literal("").transform(() => null)),
  phone: z.string().trim().optional().nullable(),
});

router.post("/customers", async (req, res) => {
  const access = await requireOperations(req, res);
  if (!access) return;
  const parsed = customerSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: "Enter the customer company" });
  await rememberCustomer(parsed.data.company_name, parsed.data.contact_name, parsed.data.email, parsed.data.phone);
  const { data } = await supabase.from("operations_customers").select("*").ilike("company_name", parsed.data.company_name).limit(1);
  res.status(201).json(data?.[0] || { ok: true });
});

router.put("/customers/:id", async (req, res) => {
  const access = await requireOperations(req, res);
  if (!access) return;
  const parsed = customerSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: "Enter the customer company" });
  const { data, error } = await supabase
    .from("operations_customers")
    .update({
      company_name: parsed.data.company_name,
      contact_name: parsed.data.contact_name || null,
      email: parsed.data.email || null,
      phone: parsed.data.phone || null,
    })
    .eq("id", req.params.id)
    .select("*")
    .single();
  if (error || !data) return res.status(500).json({ error: error?.message || "Could not update the customer" });
  res.json(data);
});

router.delete("/customers/:id", async (req, res) => {
  const access = await requireOperations(req, res);
  if (!access) return;
  const { error } = await supabase.from("operations_customers").delete().eq("id", req.params.id);
  if (error) return res.status(500).json({ error: error.message });
  res.json({ ok: true });
});

export function registerOperationsRoutes(api: express.Router) {
  api.use("/operations", router);
}
