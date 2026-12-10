import express from 'express';
import { z } from 'zod';
import { createClient } from '@supabase/supabase-js';
import { authMiddleware } from '../middleware/auth.js';
import { auditLog } from '../middleware/auditLog.js';

const router = express.Router();
const supabase = createClient(process.env.SUPABASE_URL!, process.env.SUPABASE_SERVICE_ROLE_KEY!);

router.use(authMiddleware);
router.use(auditLog);

const agentSchema = z.object({
  name: z.string().min(1),
  country: z.string().optional().nullable(),
  contact_person: z.string().optional().nullable(),
  email: z.string().optional().nullable(),
  phone: z.string().optional().nullable(),
});

const oceanSchema = z.object({
  agent_id: z.string().uuid().optional().nullable(),
  agent_name: z.string().min(1),
  route_type: z.string().optional().default('Port to Port'),
  mode: z.enum(['FCL', 'LCL']).optional().default('FCL'),
  unit: z.enum(['Container', 'RT']).optional().default('Container'),
  origin_country: z.string().optional().default(''),
  pol: z.string().min(1),
  region: z.string().optional().nullable(),
  dest_country: z.string().optional().default(''),
  pod: z.string().min(1),
  container: z.string().min(1),
  rate: z.number(),
  currency: z.string().optional().default('USD'),
  transit_time: z.string().optional().nullable(),
  valid_from: z.string().min(1),
  valid_to: z.string().min(1),
  free_time: z.union([z.string(), z.number()]).optional().nullable(),
  carrier: z.string().optional().nullable(),
  etd: z.string().optional().nullable(),
  via: z.string().optional().nullable(),
  remarks: z.string().optional().nullable(),
  received_at: z.string().optional().nullable(),
});

const airSchema = z.object({
  agent_id: z.string().uuid().optional().nullable(),
  agent_name: z.string().min(1),
  origin_country: z.string().optional().default(''),
  origin_airport: z.string().min(1),
  dest_country: z.string().optional().default(''),
  dest_airport: z.string().min(1),
  airline: z.string().optional().nullable(),
  min_charge: z.number().optional().nullable(),
  breaks: z.record(z.string(), z.number().nullable()).optional().default({}),
  fsc: z.number().optional().nullable(),
  ssc: z.number().optional().nullable(),
  currency: z.string().optional().default('USD'),
  transit_time: z.string().optional().nullable(),
  frequency: z.string().optional().nullable(),
  via: z.string().optional().nullable(),
  valid_from: z.string().min(1),
  valid_to: z.string().min(1),
  remarks: z.string().optional().nullable(),
  received_at: z.string().optional().nullable(),
});

function todayIso() {
  return new Date().toISOString().slice(0, 10);
}

function norm(value?: string | null) {
  return String(value || '')
    .trim()
    .toLowerCase()
    .replace(/\s+/g, ' ');
}

function containerKey(value?: string | null) {
  const v = String(value || '')
    .toUpperCase()
    .replace(/\s/g, '');
  if (/^20/.test(v)) return '20GP';
  if (/^40(HQ|HC)/.test(v)) return '40HC';
  if (/^40/.test(v)) return '40GP';
  return v;
}

function isActive(validTo?: string | null) {
  return Boolean(validTo && String(validTo).slice(0, 10) >= todayIso());
}

function oceanMatchKey(row: {
  agent_name?: string | null;
  pol?: string | null;
  pod?: string | null;
  container?: string | null;
  carrier?: string | null;
  mode?: string | null;
}) {
  return [norm(row.agent_name), norm(row.pol), norm(row.pod), containerKey(row.container), norm(row.carrier), row.mode || 'FCL'].join('|');
}

function airMatchKey(row: {
  agent_name?: string | null;
  origin_airport?: string | null;
  dest_airport?: string | null;
  airline?: string | null;
}) {
  return [norm(row.agent_name), norm(row.origin_airport), norm(row.dest_airport), norm(row.airline)].join('|');
}

async function ensureAgent(
  name: string,
  extras?: { country?: string | null; contact_person?: string | null; email?: string | null; phone?: string | null },
  userId?: string,
) {
  const trimmed = name.trim();
  const { data: existing } = await supabase
    .from('freight_agents')
    .select('*')
    .ilike('name', trimmed)
    .limit(1)
    .maybeSingle();

  if (existing) {
    const patch: Record<string, string> = {};
    if (!existing.country && extras?.country) patch.country = extras.country;
    if (!existing.contact_person && extras?.contact_person) patch.contact_person = extras.contact_person;
    if (!existing.email && extras?.email) patch.email = extras.email;
    if (!existing.phone && extras?.phone) patch.phone = extras.phone;
    if (Object.keys(patch).length) {
      await supabase.from('freight_agents').update(patch).eq('id', existing.id);
    }
    return existing;
  }

  const { data, error } = await supabase
    .from('freight_agents')
    .insert({
      name: trimmed,
      country: extras?.country || null,
      contact_person: extras?.contact_person || null,
      email: extras?.email || null,
      phone: extras?.phone || null,
      created_by: userId || null,
    })
    .select('*')
    .single();

  if (error) throw new Error(error.message);
  return data;
}

router.get('/', async (_req, res) => {
  const [agentsRes, oceanRes, airRes] = await Promise.all([
    supabase.from('freight_agents').select('*').order('name'),
    supabase.from('ocean_freight_rates').select('*').order('received_at', { ascending: false }).order('created_at', { ascending: false }),
    supabase.from('air_freight_rates').select('*').order('received_at', { ascending: false }).order('created_at', { ascending: false }),
  ]);

  if (agentsRes.error) return res.status(500).json({ error: agentsRes.error.message });
  if (oceanRes.error) return res.status(500).json({ error: oceanRes.error.message });
  if (airRes.error) return res.status(500).json({ error: airRes.error.message });

  res.json({
    agents: agentsRes.data || [],
    ocean: oceanRes.data || [],
    air: airRes.data || [],
  });
});

router.post('/agents', async (req, res) => {
  const parsed = agentSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: parsed.error.flatten() });
  try {
    const agent = await ensureAgent(parsed.data.name, parsed.data, req.user?.id);
    res.status(201).json(agent);
  } catch (e) {
    res.status(400).json({ error: (e as Error).message });
  }
});

router.put('/agents/:id', async (req, res) => {
  const parsed = agentSchema.partial().safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: parsed.error.flatten() });
  const { data: current } = await supabase.from('freight_agents').select('name').eq('id', req.params.id).maybeSingle();
  const { data, error } = await supabase
    .from('freight_agents')
    .update(parsed.data)
    .eq('id', req.params.id)
    .select('*')
    .single();
  if (error) return res.status(400).json({ error: error.message });
  if (parsed.data.name && data?.name) {
    await supabase.from('ocean_freight_rates').update({ agent_name: data.name }).eq('agent_id', req.params.id);
    await supabase.from('air_freight_rates').update({ agent_name: data.name }).eq('agent_id', req.params.id);
    if (current?.name && current.name !== data.name) {
      await supabase.from('ocean_freight_rates').update({ agent_name: data.name, agent_id: data.id }).eq('agent_name', current.name);
      await supabase.from('air_freight_rates').update({ agent_name: data.name, agent_id: data.id }).eq('agent_name', current.name);
    }
  }
  res.json(data);
});

router.delete('/agents/:id', async (req, res) => {
  const { error } = await supabase.from('freight_agents').delete().eq('id', req.params.id);
  if (error) return res.status(400).json({ error: error.message });
  res.json({ ok: true });
});

router.post('/ocean', async (req, res) => {
  const parsed = oceanSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: parsed.error.flatten() });
  try {
    const agent = await ensureAgent(parsed.data.agent_name, undefined, req.user?.id);
    const row = {
      ...parsed.data,
      agent_id: parsed.data.agent_id || agent.id,
      agent_name: agent.name,
      free_time: parsed.data.free_time != null ? String(parsed.data.free_time) : null,
      received_at: parsed.data.received_at || new Date().toISOString().slice(0, 10),
      created_by: req.user?.id || null,
    };
    const { data, error } = await supabase.from('ocean_freight_rates').insert(row).select('*').single();
    if (error) return res.status(400).json({ error: error.message });
    res.status(201).json(data);
  } catch (e) {
    res.status(400).json({ error: (e as Error).message });
  }
});

router.put('/ocean/:id', async (req, res) => {
  const parsed = oceanSchema.partial().safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: parsed.error.flatten() });
  const patch: Record<string, unknown> = { ...parsed.data };
  if (patch.free_time != null) patch.free_time = String(patch.free_time);
  if (parsed.data.agent_name) {
    try {
      const agent = await ensureAgent(parsed.data.agent_name, undefined, req.user?.id);
      patch.agent_id = agent.id;
      patch.agent_name = agent.name;
    } catch (e) {
      return res.status(400).json({ error: (e as Error).message });
    }
  }
  const { data, error } = await supabase
    .from('ocean_freight_rates')
    .update(patch)
    .eq('id', req.params.id)
    .select('*')
    .single();
  if (error) return res.status(400).json({ error: error.message });
  res.json(data);
});

router.delete('/ocean/:id', async (req, res) => {
  const { error } = await supabase.from('ocean_freight_rates').delete().eq('id', req.params.id);
  if (error) return res.status(400).json({ error: error.message });
  res.json({ ok: true });
});

async function upsertOceanRates(rows: Array<Record<string, unknown>>) {
  const agentName = String(rows[0]?.agent_name || '');
  const { data: existing, error: loadError } = await supabase
    .from('ocean_freight_rates')
    .select('*')
    .ilike('agent_name', agentName.replace(/[%_]/g, '\\$&'));
  if (loadError) throw new Error(loadError.message);

  const active = new Map<string, Array<{ id: string }>>();
  (existing || []).forEach((row) => {
    if (!isActive(row.valid_to)) return;
    const key = oceanMatchKey(row);
    const list = active.get(key) || [];
    list.push(row);
    active.set(key, list);
  });

  const saved: unknown[] = [];
  for (const row of rows) {
    const key = oceanMatchKey(row as Parameters<typeof oceanMatchKey>[0]);
    const matches = active.get(key) || [];
    if (matches.length) {
      const [keep, ...extras] = matches;
      const { data, error } = await supabase.from('ocean_freight_rates').update(row).eq('id', keep.id).select('*').single();
      if (error) throw new Error(error.message);
      if (extras.length) {
        const { error: deleteError } = await supabase
          .from('ocean_freight_rates')
          .delete()
          .in(
            'id',
            extras.map((item) => item.id),
          );
        if (deleteError) throw new Error(deleteError.message);
      }
      active.set(key, [{ id: keep.id }]);
      saved.push(data);
    } else {
      const { data, error } = await supabase.from('ocean_freight_rates').insert(row).select('*').single();
      if (error) throw new Error(error.message);
      active.set(key, [{ id: data.id }]);
      saved.push(data);
    }
  }
  return saved;
}

async function upsertAirRates(rows: Array<Record<string, unknown>>) {
  const agentName = String(rows[0]?.agent_name || '');
  const { data: existing, error: loadError } = await supabase
    .from('air_freight_rates')
    .select('*')
    .ilike('agent_name', agentName.replace(/[%_]/g, '\\$&'));
  if (loadError) throw new Error(loadError.message);

  const active = new Map<string, Array<{ id: string }>>();
  (existing || []).forEach((row) => {
    if (!isActive(row.valid_to)) return;
    const key = airMatchKey(row);
    const list = active.get(key) || [];
    list.push(row);
    active.set(key, list);
  });

  const saved: unknown[] = [];
  for (const row of rows) {
    const key = airMatchKey(row as Parameters<typeof airMatchKey>[0]);
    const matches = active.get(key) || [];
    if (matches.length) {
      const [keep, ...extras] = matches;
      const { data, error } = await supabase.from('air_freight_rates').update(row).eq('id', keep.id).select('*').single();
      if (error) throw new Error(error.message);
      if (extras.length) {
        const { error: deleteError } = await supabase
          .from('air_freight_rates')
          .delete()
          .in(
            'id',
            extras.map((item) => item.id),
          );
        if (deleteError) throw new Error(deleteError.message);
      }
      active.set(key, [{ id: keep.id }]);
      saved.push(data);
    } else {
      const { data, error } = await supabase.from('air_freight_rates').insert(row).select('*').single();
      if (error) throw new Error(error.message);
      active.set(key, [{ id: data.id }]);
      saved.push(data);
    }
  }
  return saved;
}

router.post('/ocean/import', async (req, res) => {
  const body = z
    .object({
      rates: z.array(oceanSchema),
      agent: agentSchema.optional(),
    })
    .safeParse(req.body);
  if (!body.success) return res.status(400).json({ error: body.error.flatten() });

  try {
    let agentName = body.data.rates[0]?.agent_name;
    let agentId: string | null = null;
    if (body.data.agent?.name) {
      const agent = await ensureAgent(body.data.agent.name, body.data.agent, req.user?.id);
      agentName = agent.name;
      agentId = agent.id;
    } else if (agentName) {
      const agent = await ensureAgent(agentName, undefined, req.user?.id);
      agentName = agent.name;
      agentId = agent.id;
    }

    const rows = body.data.rates.map((r) => ({
      ...r,
      agent_id: r.agent_id || agentId,
      agent_name: agentName || r.agent_name,
      free_time: r.free_time != null ? String(r.free_time) : null,
      received_at: r.received_at || new Date().toISOString().slice(0, 10),
      created_by: req.user?.id || null,
    }));

    const saved = await upsertOceanRates(rows);
    res.status(201).json({ data: saved, count: saved.length });
  } catch (e) {
    res.status(400).json({ error: (e as Error).message });
  }
});

router.post('/air', async (req, res) => {
  const parsed = airSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: parsed.error.flatten() });
  try {
    const agent = await ensureAgent(parsed.data.agent_name, undefined, req.user?.id);
    const row = {
      ...parsed.data,
      agent_id: parsed.data.agent_id || agent.id,
      agent_name: agent.name,
      origin_airport: parsed.data.origin_airport.toUpperCase(),
      dest_airport: parsed.data.dest_airport.toUpperCase(),
      received_at: parsed.data.received_at || new Date().toISOString().slice(0, 10),
      created_by: req.user?.id || null,
    };
    const { data, error } = await supabase.from('air_freight_rates').insert(row).select('*').single();
    if (error) return res.status(400).json({ error: error.message });
    res.status(201).json(data);
  } catch (e) {
    res.status(400).json({ error: (e as Error).message });
  }
});

router.put('/air/:id', async (req, res) => {
  const parsed = airSchema.partial().safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: parsed.error.flatten() });
  const patch: Record<string, unknown> = { ...parsed.data };
  if (typeof patch.origin_airport === 'string') patch.origin_airport = patch.origin_airport.toUpperCase();
  if (typeof patch.dest_airport === 'string') patch.dest_airport = patch.dest_airport.toUpperCase();
  if (parsed.data.agent_name) {
    try {
      const agent = await ensureAgent(parsed.data.agent_name, undefined, req.user?.id);
      patch.agent_id = agent.id;
      patch.agent_name = agent.name;
    } catch (e) {
      return res.status(400).json({ error: (e as Error).message });
    }
  }
  const { data, error } = await supabase
    .from('air_freight_rates')
    .update(patch)
    .eq('id', req.params.id)
    .select('*')
    .single();
  if (error) return res.status(400).json({ error: error.message });
  res.json(data);
});

router.delete('/air/:id', async (req, res) => {
  const { error } = await supabase.from('air_freight_rates').delete().eq('id', req.params.id);
  if (error) return res.status(400).json({ error: error.message });
  res.json({ ok: true });
});

router.post('/air/import', async (req, res) => {
  const body = z
    .object({
      rates: z.array(airSchema),
      agent: agentSchema.optional(),
    })
    .safeParse(req.body);
  if (!body.success) return res.status(400).json({ error: body.error.flatten() });

  try {
    let agentName = body.data.rates[0]?.agent_name;
    let agentId: string | null = null;
    if (body.data.agent?.name) {
      const agent = await ensureAgent(body.data.agent.name, body.data.agent, req.user?.id);
      agentName = agent.name;
      agentId = agent.id;
    } else if (agentName) {
      const agent = await ensureAgent(agentName, undefined, req.user?.id);
      agentName = agent.name;
      agentId = agent.id;
    }

    const rows = body.data.rates.map((r) => ({
      ...r,
      agent_id: r.agent_id || agentId,
      agent_name: agentName || r.agent_name,
      origin_airport: r.origin_airport.toUpperCase(),
      dest_airport: r.dest_airport.toUpperCase(),
      received_at: r.received_at || new Date().toISOString().slice(0, 10),
      created_by: req.user?.id || null,
    }));

    const saved = await upsertAirRates(rows);
    res.status(201).json({ data: saved, count: saved.length });
  } catch (e) {
    res.status(400).json({ error: (e as Error).message });
  }
});

export function registerFreightRatesRoutes(api: express.Router) {
  api.use('/freight-rates', router);
}
