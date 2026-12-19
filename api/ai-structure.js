// api/ai-structure.js
// P1 — Pro AI brain-dump structuring (Stage 4 of the calendar → P1 run).
// Receives free text (typed, or transcribed by /api/transcribe) and returns a
// STRUCTURED PROPOSAL: tasks and appointments in the app's exact shapes.
//
//   Request  (POST, JSON):  { text: "the brain dump", today: "YYYY-MM-DD" }
//            Header:        Authorization: Bearer <supabase access token>  (REQUIRED)
//   Response (JSON):        { tasks: [...], appointments: [...] }
//
// ⛔ THE TRUST BOUNDARY, SERVER SIDE: this endpoint NEVER writes to anyone's
// planner. It returns a proposal and nothing else. Committing approved items
// to state happens in the client, behind the review sheet's explicit
// "Add to planner" — there is no server path around that approval.
//
// Shapes (must match the Stage-1 schema exactly — nothing renders outside it):
//   task        { text, p: 'A'|'B'|'C', date: 'YYYY-MM-DD'|null }
//   appointment { title, date: 'YYYY-MM-DD', timeStart: 'HH:MM'|'', timeEnd: 'HH:MM'|'',
//                 with: '', location: '', notes: '', allDay: boolean }
// (ids/done/etc. are assigned client-side at commit, same as manual adds.)
//
// Security model = the proven transcribe.js pattern: Supabase JWT identifies
// the caller; per-user rate limits ride the existing transcribe_usage table
// (kind='ai', so voice and AI ceilings never couple); every call is logged
// with token usage for the cost band. Pro entitlement is checked against the
// entitlements table — Lifetime is Premium, NOT Pro, and does not pass.
//
// 19 Dec 2026 (App Room, P1 on the Claude API): the structuring call goes to
// the Claude API first (claude-haiku-5-5, Messages API, JSON output held to
// the same schema), paid from the monthly API credits. If Claude can't answer
// for ANY reason (no ANTHROPIC_API_KEY yet, credit or spend limit reached, an
// error, a timeout, a refusal, unusable output) the same request goes to the
// OpenAI call exactly as before, so members never see it stop. The gate, the
// ceilings, the caps, the validator and the trust boundary are unchanged and
// apply to both routes. Every call logs which route answered.
//

import { createClient } from '@supabase/supabase-js';
import { effectivePlan } from './_lib/plan.js';   // 31 Oct 2026: Groups step 0

// maxDuration (19 Dec 2026): room for the Claude call's 20 s limit plus the fallback call.
export const config = { api: { bodyParser: { sizeLimit: '1mb' } }, maxDuration: 60 };

// ---- Models. One line each, so a future swap stays a one-line change. ----
const MODEL = 'claude-haiku-5-5';        // first: Claude API (env ANTHROPIC_API_KEY)
const FALLBACK_MODEL = 'gpt-4o-mini';    // fallback: OpenAI, as before (env OPENAI_API_KEY)

// ---- The Claude call ----
const ANTHROPIC_URL = 'https://api.anthropic.com/v1/messages';
const ANTHROPIC_VERSION = '2026-10-21';  // current API version; it has no temperature parameter
const CLAUDE_MAX_TOKENS = 4000;          // thinking counts toward this; Playground runs used 286-1.7K
const CLAUDE_TIMEOUT_MS = 20000;         // Playground runs took 2-7 s; past this, the fallback answers

// ---- Ceilings. A heavy real user brain-dumps a handful of times a day. ----
const USER_PER_HOUR = 30;
const USER_PER_DAY  = 100;

// ---- Proposal caps — the validator's hard ceilings, whatever the model says. ----
const MAX_ITEMS = 20;          // per list
const MAX_TEXT  = 200;         // chars per task text / appt title
const MAX_FIELD = 300;         // chars per with/location/notes
const MAX_INPUT = 4000;        // chars of brain-dump accepted

const admin = (process.env.SUPABASE_URL && process.env.SUPABASE_SERVICE_ROLE_KEY)
  ? createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY)
  : null;

// ---- Caller identity (strict: this endpoint has no anonymous mode) ----------
async function identify(req) {
  const auth = req.headers.authorization || '';
  const token = auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';
  if (!token || !admin) return null;
  try {
    const { data, error } = await admin.auth.getUser(token);
    if (error || !data?.user?.id) return null;
    return data.user.id;
  } catch (e) {
    return null;
  }
}

// ---- Pro gate ---------------------------------------------------------------
async function isPro(userId) {
  if (!admin) return false;
  // 31 Oct 2026 (Groups step 0): the plan comes from the one plan function
  // (api/_lib/plan.js), which falls back to this same entitlements read.
  return (await effectivePlan(admin, userId)) === 'pro';
}

// ---- Rate limit (transcribe_usage, kind='ai' — fails OPEN like transcribe) --
async function checkAndRecord(actor) {
  if (!admin) return { allowed: true, degraded: true };
  const now = Date.now();
  const hourAgo = new Date(now - 3600e3).toISOString();
  const dayAgo  = new Date(now - 86400e3).toISOString();
  try {
    const { count: hourCount, error: e1 } = await admin
      .from('transcribe_usage')
      .select('id', { count: 'exact', head: true })
      .eq('actor', actor).eq('kind', 'ai')
      .gte('created_at', hourAgo);
    if (e1) throw e1;
    if ((hourCount || 0) >= USER_PER_HOUR) {
      return { allowed: false, used: hourCount, limit: USER_PER_HOUR, window: 'hour' };
    }
    const { count: dayCount, error: e2 } = await admin
      .from('transcribe_usage')
      .select('id', { count: 'exact', head: true })
      .eq('actor', actor).eq('kind', 'ai')
      .gte('created_at', dayAgo);
    if (e2) throw e2;
    if ((dayCount || 0) >= USER_PER_DAY) {
      return { allowed: false, used: dayCount, limit: USER_PER_DAY, window: 'day' };
    }
    await admin.from('transcribe_usage').insert({ actor, kind: 'ai', created_at: new Date(now).toISOString() });
    return { allowed: true };
  } catch (e) {
    console.warn('ai-structure rate-limit degraded:', e.message);
    return { allowed: true, degraded: true };
  }
}

// ---- The structuring prompt -------------------------------------------------
// Fix 2 (27 Jul): the model must know the WEEKDAY, not just the date — a dump
// on "Sunday 26 July" said "dentist Tuesday at 2" and came back a Sunday.
// Exported for the fixture harness.
export function weekdayOf(dateKey) {
  return new Date(dateKey + 'T12:00:00Z').toLocaleDateString('en-GB', { weekday: 'long', timeZone: 'UTC' });
}
function systemPrompt(today) {
  const wd = weekdayOf(today);
  return [
    'You turn a person\'s spoken or typed brain dump into structured planner items.',
    `Today is ${wd}, ${today}. Resolve every relative date against that exact day:`,
    `- "tomorrow" = the day after ${today}.`,
    '- A bare weekday name ("Tuesday", "on Tuesday", "next Tuesday") = the FIRST such weekday STRICTLY AFTER today.',
    '- "by <weekday>" = the first such weekday on or after today (a deadline lands ON that day).',
    '- "this <weekday>" = the one inside the current Mon-Sun week if still ahead, otherwise the next one.',
    '- Double-check the arithmetic: the produced date\'s weekday must match the word used.',
    '- For EVERY item, also set dayRef to the exact relative day expression from the text ("tomorrow", "Tuesday", "by Friday", "next Monday") or null when an explicit date was given or no day was mentioned. Copy the words; do not resolve them in dayRef.',
    'Rules:',
    '- Every actionable item becomes ONE task or ONE appointment. Do not invent items that are not in the text.',
    '- An APPOINTMENT is anything at a specific time or with a person/place attached (meetings, calls, bookings). Everything else is a TASK.',
    '- Task priority: "A" if the text marks it urgent/important/must-do, "C" if explicitly someday/low, otherwise "B".',
    '- Dates are "YYYY-MM-DD". A task with no stated day gets date null. An appointment with no stated day gets today.',
    '- Times are 24h "HH:MM". An appointment with a stated time gets timeStart (and timeEnd if stated or clearly implied, e.g. "an hour with"). If a whole-day event ("all day", "conference on Friday"), set allDay true and leave times empty.',
    '- "with" is the person named for the appointment, if any. location and notes only when stated. Never fabricate.',
    '- notes holds only details the person actually said about that appointment, in their words. Never add who mentioned it, why, or anything inferred. If nothing more was said, notes is "".',
    '- Keep the person\'s own wording for task text and appointment titles, trimmed and tidied.',
    'Respond with the JSON object only.'
  ].join('\n');
}

const RESPONSE_SCHEMA = {
  name: 'planner_proposal',
  strict: true,
  schema: {
    type: 'object', additionalProperties: false,
    properties: {
      tasks: {
        type: 'array',
        items: {
          type: 'object', additionalProperties: false,
          properties: {
            text: { type: 'string' },
            p: { type: 'string', enum: ['A', 'B', 'C'] },
            date: { type: ['string', 'null'] },
            dayRef: { type: ['string', 'null'] },
          },
          required: ['text', 'p', 'date', 'dayRef'],
        },
      },
      appointments: {
        type: 'array',
        items: {
          type: 'object', additionalProperties: false,
          properties: {
            title: { type: 'string' },
            date: { type: 'string' },
            timeStart: { type: 'string' },
            timeEnd: { type: 'string' },
            with: { type: 'string' },
            location: { type: 'string' },
            notes: { type: 'string' },
            allDay: { type: 'boolean' },
            dayRef: { type: ['string', 'null'] },
          },
          required: ['title', 'date', 'timeStart', 'timeEnd', 'with', 'location', 'notes', 'allDay', 'dayRef'],
        },
      },
    },
    required: ['tasks', 'appointments'],
  },
};

// ---- Validation: NOTHING malformed ever reaches the UI ----------------------
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;
// Model-emitted junk for "no value" must never render in a field (the literal
// "null" that reached the With input, 27 Jul).
const NULLISH_RE = /^(null|undefined|none|n\/a|nil|-)$/i;
const clean = (v, max) => {
  if (typeof v !== 'string') return '';
  const t = v.replace(/\s+/g, ' ').trim().slice(0, max);
  return NULLISH_RE.test(t) ? '' : t;
};

// ---- Deterministic relative-day resolution (Fix, 27 Jul) --------------------
// The model EXTRACTS the expression (dayRef); the server does the arithmetic.
// "by Friday" → the first Friday ON OR AFTER today. Bare/on/next <weekday> →
// the first such weekday STRICTLY AFTER today. "this <weekday>" → within the
// current Mon–Sun week if still ahead, else the next one. Instruction-following
// is no longer load-bearing for dates. Exported for the fixture harness.
const WEEKDAYS = ['sunday','monday','tuesday','wednesday','thursday','friday','saturday'];
function addDays(dateKeyStr, n) {
  const d = new Date(dateKeyStr + 'T12:00:00Z');
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}
export function resolveDayRef(dayRef, today) {
  if (typeof dayRef !== 'string' || !DATE_RE.test(today)) return null;
  const t = dayRef.toLowerCase().replace(/\s+/g, ' ').trim();
  if (!t || NULLISH_RE.test(t)) return null;
  if (t === 'today' || t === 'tonight' || t === 'this evening' || t === 'this afternoon' || t === 'this morning') return today;
  if (t === 'tomorrow' || t.startsWith('tomorrow ') || t === 'by tomorrow') return addDays(today, 1);
  if (t === 'day after tomorrow' || t === 'the day after tomorrow') return addDays(today, 2);
  const m = t.match(/^(?:(by|on|next|this|before)\s+)?(sunday|monday|tuesday|wednesday|thursday|friday|saturday)\b/);
  if (!m) return null;
  const mode = m[1] || '';
  const target = WEEKDAYS.indexOf(m[2]);
  const todayDow = new Date(today + 'T12:00:00Z').getUTCDay();
  let diff = (target - todayDow + 7) % 7;
  if (mode === 'before') {
    // 19 Dec 2026: "before Wednesday" = done by the day before the first
    // Wednesday strictly after today (never earlier than today).
    if (diff === 0) diff = 7;
    return addDays(today, diff - 1);
  }
  if (mode === 'by') {
    // deadline lands ON that day; "by Monday" said on a Monday = today
    return addDays(today, diff);
  }
  if (mode === 'this') {
    // inside the current Mon–Sun week if still ahead, else the next one
    if (diff === 0) return addDays(today, 7);
    const mondayAnchoredToday = (todayDow + 6) % 7;            // Mon=0
    const mondayAnchoredTarget = (target + 6) % 7;
    return (mondayAnchoredTarget > mondayAnchoredToday) ? addDays(today, diff) : addDays(today, diff === 0 ? 7 : diff);
  }
  // bare / "on" / "next": first such weekday strictly after today
  if (diff === 0) diff = 7;
  return addDays(today, diff);
}

// ---- Notes carry only what was said (19 Dec 2026) ---------------------------
// Both models were seen adding a note the dump never stated ("Jess mentioned
// it"). A note is kept only when every word in it that carries meaning (3+
// letters, not a small joining word) was said in the dump; otherwise the note
// is emptied and the appointment kept. Exported for the fixture harness.
const NOTE_SKIP = new Set(['the', 'and', 'for', 'with', 'from', 'that', 'this', 'are', 'was', 'were', 'has', 'have', 'had',
  'its', 'into', 'onto', 'about', 'will', 'can', 'but', 'not', 'any', 'our', 'your', 'their', 'his', 'her', 'them', 'they', 'you']);
const noteWords = (s) => (String(s).toLowerCase().replace(/[’']s\b/g, '').match(/[\p{L}\p{N}]+/gu) || []);
export function saidIn(note, dump) {
  if (!note) return true;
  const heard = new Set();
  for (const w of noteWords(dump)) { heard.add(w); if (w.length > 3 && w.endsWith('s')) heard.add(w.slice(0, -1)); }
  for (const w of noteWords(note)) {
    if (w.length < 3 || NOTE_SKIP.has(w)) continue;
    const bare = w.endsWith('s') ? w.slice(0, -1) : w;   // "IDs" said as "ID"
    if (!heard.has(w) && !heard.has(bare)) return false;
  }
  return true;
}

// Exported for the test harness. Returns { tasks, appointments } or null when
// the payload is unusable. Individually broken items are dropped, not "fixed".
// dump (19 Dec 2026): the member's text, for the notes check; without it the
// notes check is skipped.
export function validateProposal(raw, today, dump) {
  if (!raw || typeof raw !== 'object') return null;
  if (!Array.isArray(raw.tasks) || !Array.isArray(raw.appointments)) return null;

  const tasks = [];
  for (const t of raw.tasks.slice(0, MAX_ITEMS)) {
    if (!t || typeof t !== 'object') continue;
    const text = clean(t.text, MAX_TEXT);
    if (!text) continue;
    const pIn = typeof t.p === 'string' ? t.p.trim().toUpperCase() : '';   // JSON output can change enum case
    const p = ['A', 'B', 'C'].includes(pIn) ? pIn : 'B';
    let date = (typeof t.date === 'string' && DATE_RE.test(t.date)) ? t.date : null;
    const snapped = resolveDayRef(t.dayRef, today);
    if (snapped) date = snapped;   // deterministic arithmetic beats the model's
    tasks.push({ text, p, date });
  }

  const appointments = [];
  for (const a of raw.appointments.slice(0, MAX_ITEMS)) {
    if (!a || typeof a !== 'object') continue;
    const title = clean(a.title, MAX_TEXT);
    if (!title) continue;
    let date = (typeof a.date === 'string' && DATE_RE.test(a.date)) ? a.date : today;
    const snapped = resolveDayRef(a.dayRef, today);
    if (snapped) date = snapped;
    const allDay = a.allDay === true;
    let timeStart = (typeof a.timeStart === 'string' && TIME_RE.test(a.timeStart)) ? a.timeStart : '';
    let timeEnd   = (typeof a.timeEnd   === 'string' && TIME_RE.test(a.timeEnd))   ? a.timeEnd   : '';
    if (allDay) { timeStart = ''; timeEnd = ''; }
    if (!allDay && !timeStart && timeEnd) { timeStart = timeEnd; timeEnd = ''; }
    if (timeStart && timeEnd && timeEnd <= timeStart) timeEnd = '';
    let notes = clean(a.notes, MAX_FIELD);
    if (notes && typeof dump === 'string' && !saidIn(notes, dump)) notes = '';
    appointments.push({
      title, date, timeStart, timeEnd,
      with: clean(a.with, MAX_FIELD),
      location: clean(a.location, MAX_FIELD),
      notes,
      allDay,
    });
  }

  if (!tasks.length && !appointments.length) return null;
  return { tasks, appointments };
}

// ---- The Claude call (19 Dec 2026) -------------------------------------------
// Returns { ok: true, parsed, usage, requestId } or { ok: false, reason, ... }.
// Never throws. Nothing from Claude's error body goes back to the member.
async function callClaude(system, dump) {
  const key = process.env.ANTHROPIC_API_KEY;
  if (!key) return { ok: false, reason: 'no_key' };
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), CLAUDE_TIMEOUT_MS);
  try {
    const r = await fetch(ANTHROPIC_URL, {
      method: 'POST',
      signal: ac.signal,
      headers: {
        'x-api-key': key,
        'anthropic-version': ANTHROPIC_VERSION,
        'content-type': 'application/json',
      },
      // Thinking and effort are left at the model's API defaults (adaptive
      // thinking, medium effort for claude-haiku-5-5).
      body: JSON.stringify({
        model: MODEL,
        max_tokens: CLAUDE_MAX_TOKENS,
        system,
        messages: [{ role: 'user', content: dump }],
        output_config: { format: { type: 'json_schema', schema: RESPONSE_SCHEMA.schema } },
      }),
    });
    const requestId = r.headers.get('request-id') || '';
    if (!r.ok) {
      // Credit used up or a spend limit reached comes back as 400, 402 or 429.
      // Every one of them, and any other error, goes to the fallback.
      const body = await r.json().catch(() => null);
      return { ok: false, reason: `http_${r.status}`, status: r.status, type: body?.error?.type || '', requestId };
    }
    const data = await r.json();
    if (data?.stop_reason !== 'end_turn') {
      return { ok: false, reason: `stop_${data?.stop_reason || 'none'}`, requestId, usage: data?.usage };
    }
    const block = Array.isArray(data.content) ? data.content.find((b) => b && b.type === 'text') : null;
    if (!block || typeof block.text !== 'string') return { ok: false, reason: 'no_text', requestId, usage: data.usage };
    let parsed = null;
    try { parsed = JSON.parse(block.text); } catch (e) { parsed = null; }
    if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.tasks) || !Array.isArray(parsed.appointments)) {
      return { ok: false, reason: 'bad_json', requestId, usage: data.usage };
    }
    return { ok: true, parsed, usage: data.usage || {}, requestId };
  } catch (e) {
    return { ok: false, reason: (e && e.name === 'AbortError') ? 'timeout' : 'network' };
  } finally {
    clearTimeout(timer);
  }
}

// ---- Handler ----------------------------------------------------------------
export default async function handler(req, res) {
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    return res.status(405).json({ error: 'Method not allowed' });
  }
  try {
    // 1. Who is calling? (strict — no anonymous mode on a Pro feature)
    const userId = await identify(req);
    if (!userId) return res.status(401).json({ error: 'Sign in to use AI structuring' });

    // 2. Are they Pro?
    if (!(await isPro(userId))) {
      return res.status(403).json({ error: 'AI structuring is a Pro feature', code: 'not_pro' });
    }

    // 3. Over the ceiling?
    const gate = await checkAndRecord(userId);
    if (!gate.allowed) {
      console.warn(`ai-structure rate-limited actor=${userId} used=${gate.used}/${gate.limit} per ${gate.window}`);
      res.setHeader('Retry-After', gate.window === 'day' ? '3600' : '600');
      return res.status(429).json({ error: `AI limit reached (${gate.limit} per ${gate.window}). Try again shortly.` });
    }

    // 4. Input
    const { text, today } = req.body || {};
    const dump = clean(text, MAX_INPUT);
    if (!dump || dump.length < 3) return res.status(400).json({ error: 'Nothing to structure' });
    const todayKey = (typeof today === 'string' && DATE_RE.test(today))
      ? today
      : new Date().toISOString().slice(0, 10);
    const system = systemPrompt(todayKey);

    // 5a. The structuring call on the Claude API.
    const started = Date.now();
    const c = await callClaude(system, dump);
    if (c.ok) {
      const u = c.usage || {};
      const said = c.parsed.tasks.length + c.parsed.appointments.length;
      const proposal = validateProposal(c.parsed, todayKey, dump);
      if (proposal) {
        console.log(`ai-structure ok actor=${userId} route=claude provider=anthropic model=${MODEL} in=${u.input_tokens || 0} out=${u.output_tokens || 0} tasks=${proposal.tasks.length} appts=${proposal.appointments.length} ms=${Date.now() - started} req=${c.requestId}`);
        return res.status(200).json(proposal);
      }
      if (said === 0) {
        // Claude found nothing to file. Same answer as before; no second call,
        // so a dump with an instruction hidden in it gets no second try.
        console.error(`ai-structure invalid-output actor=${userId} route=claude provider=anthropic model=${MODEL} reason=nothing_to_file in=${u.input_tokens || 0} out=${u.output_tokens || 0} req=${c.requestId}`);
        return res.status(502).json({ error: 'Could not structure this — try again' });
      }
      c.reason = 'invalid_items';
    }
    const cu = c.usage || null;   // a Claude call that ran but couldn't be used still cost tokens
    console.warn(`ai-structure claude-failed actor=${userId} provider=anthropic model=${MODEL} reason=${c.reason}${c.type ? ' type=' + c.type : ''}${cu ? ` in=${cu.input_tokens || 0} out=${cu.output_tokens || 0}` : ''}${c.requestId ? ' req=' + c.requestId : ''} ms=${Date.now() - started} -> fallback`);

    // 5b. Fallback: the OpenAI call exactly as before.
    if (!process.env.OPENAI_API_KEY) return res.status(500).json({ error: 'Server is missing OPENAI_API_KEY' });
    const r = await fetch('https://api.openai.com/v1/chat/completions', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${process.env.OPENAI_API_KEY}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        model: FALLBACK_MODEL,
        max_tokens: 1200,
        temperature: 0,
        response_format: { type: 'json_schema', json_schema: RESPONSE_SCHEMA },
        messages: [
          { role: 'system', content: system },
          { role: 'user', content: dump },
        ],
      }),
    });

    if (!r.ok) {
      const detail = await r.text().catch(() => '');
      console.error(`ai-structure upstream fail actor=${userId} route=fallback provider=openai status=${r.status}`);
      return res.status(502).json({ error: 'Could not structure this — try again', detail: detail.slice(0, 300) });
    }

    const data = await r.json();
    let parsed = null;
    try { parsed = JSON.parse(data?.choices?.[0]?.message?.content || ''); } catch (e) { parsed = null; }

    // 6. Validate — malformed output fails LOUD, never a silent write.
    const proposal = validateProposal(parsed, todayKey, dump);
    if (!proposal) {
      console.error(`ai-structure invalid-output actor=${userId} route=fallback provider=openai model=${FALLBACK_MODEL}`);
      return res.status(502).json({ error: 'Could not structure this — try again' });
    }

    // 7. Cost logging (the priced band: fractions of a cent per call)
    const u = data.usage || {};
    console.log(`ai-structure ok actor=${userId} route=fallback provider=openai model=${FALLBACK_MODEL} in=${u.prompt_tokens || 0} out=${u.completion_tokens || 0} tasks=${proposal.tasks.length} appts=${proposal.appointments.length} ms=${Date.now() - started} claude=${c.reason}`);

    return res.status(200).json(proposal);
  } catch (e) {
    return res.status(500).json({ error: 'Server error', detail: String((e && e.message) || e).slice(0, 300) });
  }
}
