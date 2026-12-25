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

import { createClient } from '@supabase/supabase-js';
import { effectivePlan } from './_lib/plan.js';   // 31 Oct 2026: Groups step 0
import { askText, answeredBy, isTester } from './_lib/openai-models.js';   // 25 Dec 2026 (brief 0514): the models, and which one answers

export const config = { api: { bodyParser: { sizeLimit: '1mb' } }, maxDuration: 60 };   // two models can be asked, one after the other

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
// 25 Dec 2026 (brief 1303): the new model took "with a person/place attached" at its word and filed "Call the plumber tomorrow" as an
// appointment with no time. It gets the rules in WHAT_IS_WHAT instead. The old model (gone 14 Jan) keeps the words it has always had.
const WHAT_IS_WHAT = [
  '- A TASK is something to do: call, email, text, send, pay, buy, order, book, pick up, drop off, fix, ask. It stays a TASK when it names a person, a place or a day: "call the electrician on Monday", "email Raj the contract" and "drop the suit at the cleaners Friday" are tasks.',
  '- An APPOINTMENT is something that happens at a time: anything with a stated clock time ("call Dad at 3pm" too), an all-day event, or a plain meeting, visit or booking on a stated day ("vet on Monday", "coffee with Raj on Friday").',
  '- An appointment with no stated clock time gets allDay true and empty times. "First thing", "morning", "tonight" and "after work" are not clock times: never turn them into one, and keep those words in the text or title.',
  '- Something with no stated day and no stated clock time is always a TASK.',
];
function systemPrompt(today, forNew) {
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
    ...(forNew ? WHAT_IS_WHAT : ['- An APPOINTMENT is anything at a specific time or with a person/place attached (meetings, calls, bookings). Everything else is a TASK.']),
    (forNew ? '- Priority (p), on every task and every appointment: "A" if' : '- Task priority: "A" if') + ' the text marks it urgent/important/must-do, "C" if explicitly someday/low, otherwise "B".',
    '- Dates are "YYYY-MM-DD". A task with no stated day gets date null. An appointment with no stated day gets today.',
    '- Times are 24h "HH:MM". An appointment with a stated time gets timeStart (and timeEnd if stated or clearly implied, e.g. "an hour with"). If a whole-day event ("all day", "conference on Friday"), set allDay true and leave times empty.',
    '- "with" is the person named for the appointment, if any. location and notes only when stated. Never fabricate.',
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

// The new model also gives an appointment a priority, so one that turns out to be a task keeps it (settle, below).
const SCHEMA_NEW = JSON.parse(JSON.stringify(RESPONSE_SCHEMA));
{ const a = SCHEMA_NEW.schema.properties.appointments.items; a.properties.p = { type: 'string', enum: ['A', 'B', 'C'] }; a.required.push('p'); }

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
  if (t === 'tomorrow' || t.startsWith('tomorrow ')) return addDays(today, 1);
  if (t === 'day after tomorrow' || t === 'the day after tomorrow') return addDays(today, 2);
  const m = t.match(/^(?:(by|on|next|this)\s+)?(sunday|monday|tuesday|wednesday|thursday|friday|saturday)\b/);
  if (!m) return null;
  const mode = m[1] || '';
  const target = WEEKDAYS.indexOf(m[2]);
  const todayDow = new Date(today + 'T12:00:00Z').getUTCDay();
  let diff = (target - todayDow + 7) % 7;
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

// ---- A thing to do is a task (25 Dec 2026, brief 1303) -----------------------
// Checked on every answer, whichever model gave it, so an appointment with no time that isn't all day can't reach a member.
// The rule is the app's own for spoken words (index.html, vaAllDay): no time heard, so a meeting is all day and a thing to do is a task.
const DOING_RE = /^(?:(?:please|also|then|and|remember to|don['\u2019]?t forget to|(?:i )?(?:need|have|want|ought) to|(?:i )?(?:must|should))\s+)*(?:call(?!\s+with\b)|phone|ring|text|message|e-?mail|mail|post(?!\s+office)|ship|send|reply|respond|write|sign(?!\s+language)|buy|order(?!\s+of)|pay(?!\s+day)|invoice|transfer|deposit|book|reserve|renew|cancel|return|rsvp|invite|share|pick\s+(?:\S+\s+){0,5}?up|pick-up|collect|chase|drop(?!-?\s?in\b)|deliver|bring|take|get(?!-|\s+together)|grab|fetch|stop by|swing by|go to the (?:bank|store|shops?|post office|pharmacy|drugstore|library|supermarket|(?:grocery|hardware) store)|fix|repair|replace|install|assemble|hang|measure|change|clean|wash|vacuum|iron|tidy|sort|empty|unpack|refill|water|mow|rake|trim|paint|finish|submit|file|print|scan|upload|download|update|check(?!-?\s?(?:in|up)\b)|review|ask|tell|remind|let|thank|talk to|speak (?:to|with)|find|look|research|organi[sz]e|schedule|arrange|make(?!-?\s?up\b)|cook|bake|feed|walk\s+(?:the|my|our)|put|move\s+(?:the|my|our)|charge|pack|apply|register|enroll|confirm|follow\s+up|work\s+on|do|wrap|donate|sell|prepare|prep)\b/i;
// ... unless it's the name of an event: "Book club", "Paint night", "Return flight".
const EVENT_RE = /^(?:book\s+(?:clubs?|fairs?|group|signing|launch|reading|swap|sale|festival|talk|exchange|circle|night|week|discussion|chat)|return\s+(?:flight|trip|journey|visit)|water\s+(?:aerobics|polo|park|fitness)|(?:paint|cook|bake|pack|review|update|wash|print)\s+(?:day|night|class|club|party|sale|drive|meeting|session|training|workshop|lesson|call|fair|show))\b/i;
const HOUR = '(?:two|three|four|five|six|seven|eight|nine|ten|eleven|twelve)';
const TIME_SAID_RE = new RegExp(`\\d|\\b(?:noon|midday|midnight|lunchtime|o['\u2019]?clock|half past|quarter|${HOUR})\\b`   // "one" on its own often isn't a time: "this one can't wait"
  + `|\\b(?:at|by|from|to|un?til|till|around|about|before|after|past|between|today|tomorrow|\\w+day)\\s+one\\b|\\bone\\s+(?:[ap]\\.?m|to|un?til|till|thirty|fifteen|forty)\\b`, 'i');
const PART_OF_DAY_RE = /\b(?:morning|afternoon|evening|tonight|night|breakfast|brunch|lunch|dinner|supper|after (?:work|school)|first thing)\b/i;
const ALL_DAY_RE = /\b(?:all|whole|full|entire)[\s-]?day\b/i;
// a: one checked appointment. o: { p, noDay, by ("by Friday": something due, so a thing to do), said (the member's words), alone (the only item) }. Returns the appointment, or a task.
function settle(a, o) {
  const doing = (DOING_RE.test(a.title) && !EVENT_RE.test(a.title)) || o.by;
  let { timeStart, timeEnd } = a;
  // No time anywhere in what they said, so this one is made up ("first thing tomorrow" is not 9:00).
  if (timeStart && o.said && !TIME_SAID_RE.test(o.said.replace(/\$\s?[\d.,]+/g, '')) && (doing || !PART_OF_DAY_RE.test(o.said))) { timeStart = ''; timeEnd = ''; }
  if (timeStart) return { appointment: a };   // a time they said: an appointment, a call included, as when it's spoken
  if (doing ? !(a.allDay && (ALL_DAY_RE.test(a.title) || (o.alone && ALL_DAY_RE.test(o.said || '')))) : (!a.allDay && o.noDay)) {
    // The person, place and notes go into the words when they aren't there already, so nothing said is lost.
    const has = (v) => a.title.toLowerCase().includes(v.toLowerCase().replace(/^(?:the|my|our|a|an)\s+/, ''));
    const extra = [a.with, a.location, a.notes].filter((v) => v && !has(v)).join(', ');
    return { task: { text: (extra ? `${a.title} (${extra})` : a.title).slice(0, MAX_TEXT), p: o.p, date: o.noDay ? null : a.date } };
  }
  return { appointment: a.allDay ? a : { ...a, timeStart: '', timeEnd: '', allDay: true } };
}

// 25 Dec 2026 (after brief 1303): an end after midnight, by the app's own rule for one that's typed (apEndOk, index.html; change both
// together): up to 12 hours, or from 5pm until noon the next day. 10pm to 6am and 8pm to midnight are kept, 3pm to 4am isn't.
export function endOk(s, e) {
  const m = (v) => Number(v.slice(0, 2)) * 60 + Number(v.slice(3));
  return m(e) >= m(s) || (m(e) + 24 * 60 - m(s) <= 12 * 60) || (m(s) >= 17 * 60 && m(e) <= 12 * 60);
}

// "Dinner 7 to 9" answered as 19:00 to 09:00 is a slip, not a night: the same end 12 hours later would fit the same evening, and
// nobody said a morning. The end is left empty, as it always was.
const MORNING_SAID_RE = new RegExp(`(?:\\d|\\bone|\\b${HOUR})\\s*a\\.?\\s?m\\b|\\b0\\d:\\d\\d|\\b(?:morning|overnight|night shift|next day|noon|midday|sunrise|dawn)\\b`, 'i');
const slipped = (s, e, said) => e < s && !!said && Number(e.slice(0, 2)) * 60 + Number(e.slice(3)) + 12 * 60 > Number(s.slice(0, 2)) * 60 + Number(s.slice(3)) && !MORNING_SAID_RE.test(said);

// Exported for the test harness. Returns { tasks, appointments } or null when
// the payload is unusable. Individually broken items are dropped, not "fixed".
// said: the member's own words. onMoved: told how many appointments became tasks or all-day (for the log).
export function validateProposal(raw, today, said = '', onMoved) {
  if (!raw || typeof raw !== 'object') return null;
  if (!Array.isArray(raw.tasks) || !Array.isArray(raw.appointments)) return null;

  const tasks = [];
  for (const t of raw.tasks.slice(0, MAX_ITEMS)) {
    if (!t || typeof t !== 'object') continue;
    const text = clean(t.text, MAX_TEXT);
    if (!text) continue;
    const p = ['A', 'B', 'C'].includes(t.p) ? t.p : 'B';
    let date = (typeof t.date === 'string' && DATE_RE.test(t.date)) ? t.date : null;
    const snapped = resolveDayRef(t.dayRef, today);
    if (snapped) date = snapped;   // deterministic arithmetic beats the model's
    tasks.push({ text, p, date });
  }

  const appointments = [];
  const alone = raw.tasks.length + raw.appointments.length === 1;
  let moved = 0;
  for (const a of raw.appointments.slice(0, MAX_ITEMS)) {
    if (!a || typeof a !== 'object') continue;
    const title = clean(a.title, MAX_TEXT);
    if (!title) continue;
    let date = (typeof a.date === 'string' && DATE_RE.test(a.date)) ? a.date : today;
    const snapped = resolveDayRef(a.dayRef, today);
    if (snapped) date = snapped;
    const allDay = a.allDay === true;
    let timeStart = (typeof a.timeStart === 'string' && TIME_RE.test(a.timeStart)) ? a.timeStart : '';
    const end = a.timeEnd === '24:00' ? '00:00' : a.timeEnd;            // midnight, the other way to write it
    let timeEnd   = (typeof end === 'string' && TIME_RE.test(end)) ? end : '';
    if (allDay) { timeStart = ''; timeEnd = ''; }
    if (!allDay && !timeStart && timeEnd) { timeStart = timeEnd; timeEnd = ''; }
    if (timeStart && timeEnd && (timeEnd === timeStart || !endOk(timeStart, timeEnd) || slipped(timeStart, timeEnd, said))) timeEnd = '';
    const checked = {
      title, date, timeStart, timeEnd,
      with: clean(a.with, MAX_FIELD),
      location: clean(a.location, MAX_FIELD),
      notes: clean(a.notes, MAX_FIELD),
      allDay,
    };
    // An appointment always carries a date, and it's today when no day was said.
    const noDay = !snapped && date === today && !clean(a.dayRef, MAX_FIELD);
    const is = settle(checked, { p: ['A', 'B', 'C'].includes(a.p) ? a.p : 'B', noDay, by: /^by\s/i.test(clean(a.dayRef, MAX_FIELD)), said, alone });
    if (is.appointment !== checked) moved++;
    if (is.appointment) appointments.push(is.appointment);
    else {
      const same = tasks.find((t) => t.text.toLowerCase() === is.task.text.toLowerCase() && (!t.date || !is.task.date || t.date === is.task.date));
      if (same) same.date = same.date || is.task.date; else tasks.push(is.task);   // the model gave it both ways
    }
  }
  if (moved && onMoved) onMoved(moved);

  if (!tasks.length && !appointments.length) return null;
  return { tasks, appointments };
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
    if (!process.env.OPENAI_API_KEY) return res.status(500).json({ error: 'Server is missing OPENAI_API_KEY' });

    // 5. One structuring call: one model, and the other if it refuses, fails or answers with something unusable (openai-models.js).
    //    6. Each answer is validated there with this route's own validator, so nothing malformed gets through.
    let moved = 0;
    const a = await askText({
      route: 'ai-structure', actor: userId, tester: await isTester(admin, userId, 'text'), test: req.body.test,
      system: systemPrompt(todayKey), systemNew: systemPrompt(todayKey, true), user: dump,
      schema: RESPONSE_SCHEMA, schemaNew: SCHEMA_NEW, maxTokens: 1200, maxTokensNew: 2400,
      validate: (p) => validateProposal(p, todayKey, dump, (n) => { moved = n; }),
    });
    if (!a.ok) {
      if (a.status === 200) console.error(`ai-structure invalid-output actor=${userId} ${answeredBy(a)} reason=${a.reason}`);
      else console.error(`ai-structure upstream fail actor=${userId} status=${a.status} ${answeredBy(a)} reason=${a.reason}`);
      return res.status(502).json({ error: 'Could not structure this — try again', ...(a.test ? { test: a.test } : {}) });
    }
    const proposal = a.proposal;

    // 7. Cost logging (the priced band: fractions of a cent per call)
    console.log(`ai-structure ok actor=${userId} ${answeredBy(a)} in=${a.usage.in} out=${a.usage.out} tasks=${proposal.tasks.length} appts=${proposal.appointments.length}${moved ? ' moved=' + moved : ''}`);

    return res.status(200).json(a.test ? { ...proposal, test: a.test } : proposal);
  } catch (e) {
    return res.status(500).json({ error: 'Server error', detail: String((e && e.message) || e).slice(0, 300) });
  }
}
