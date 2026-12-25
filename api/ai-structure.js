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
  '- A clock time said in words is a stated clock time: "quarter to four" is 15:45, "quarter past nine" 09:15, "half past two" 14:30, "ten past three" 15:10, "five to eight" 07:55, "noon" 12:00, "midnight" 00:00. Midnight keeps the day they said: "Saturday at midnight" has Saturday\'s date. With one, even something to do with no stated day is an APPOINTMENT: "collect the cake at quarter to four" gets timeStart 15:45. A time inside a message or about something else ("tell Raj the game is at half past six") does not make the item an appointment.',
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
const MORNING_SAID_RE = new RegExp(`(?:\\d|\\bone|\\b${HOUR})\\s*a\\.?\\s?m\\b|\\b0\\d:\\d\\d|\\b(?:morning|overnight|night[\\s-]?shifts?|graveyard|next day|noon|midday|sunrise|dawn)\\b`, 'i');
const slipped = (s, e, said) => e < s && !!said && Number(e.slice(0, 2)) * 60 + Number(e.slice(3)) + 12 * 60 > Number(s.slice(0, 2)) * 60 + Number(s.slice(3)) && !MORNING_SAID_RE.test(said);

// ---- Is a number said in words really a clock time? (25 Dec 2026, brief 1640) ----
// THE SAME BLOCK IS IN index.html AND api/ai-structure.js: change both together.
// A wrong time is worse than a missed one, so it counts only when the words can't be anything else: "at quarter to six" always; "at ten to
// nine" and "at four thirty" only when nothing but a day, a place, a person or the end comes next ("at ten to twelve people" isn't one); never
// after "about" or "around" with two numbers; and never when the time is someone else's ("the shop that opens at half past eight").
const CLK_NUM = '(?:\\d+|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety|hundred|thousand|half|quarter)\\b';
const CLK_DAY = '(?:sun|mon|tues|wednes|thurs|fri|satur)days?\\b', CLK_MON = '(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\\b';
const CLK_ENDS = new RegExp('^\\s*(?:$|[,.;:!?](?!\\d)|[ap]\\s*\\.?\\s*m\\b|sharp\\b|o[\'\u2019]?\\s*clock\\b|(?:and|then|but)\\b(?!\\s+(?:a\\s+(?:half|quarter)|' + CLK_NUM + '))|today\\b|tonight\\b|tomorrow\\b|(?:on\\s+)?(?:(?:next|this|every|each)\\s+)?' + CLK_DAY
  + '|on\\s+(?:the\\s+\\d|the\\s+\\w+(?:st|nd|rd|th)\\b|' + CLK_MON + ')|(?:on|to|onto)\\s+(?:my|our|the)\\s+(?:[\\w\'\u2019]+\\s+){0,3}(?:calendar|schedule|diary)\\b|(?:this|every|each|in\\s+the)\\s+(?:morning|afternoon|evening|day|weekday|week\\s+day)\\b|at\\s+night\\b|every\\s+week\\b|next\\s+week\\b'
  + '|for\\s+(?:' + CLK_NUM + '|an?\\b)[^,.;]{0,24}?\\b(?:minutes?|mins?|hours?|hrs?)\\b|with\\b)', 'i');
const CLK_MORE = new RegExp('^\\s+(?:(?:at|in|near|by|outside)\\s+(?!' + CLK_NUM + ')[a-z]|to\\s+(?!' + CLK_NUM + '|the\\b|an?\\b|my\\b|our\\b)[a-z])', 'i');
const CLK_RANGE = new RegExp('^\\s*(?:to|until|till|through|[-\u2013])\\s*(?:half\\s+past\\s+\\w+|(?:a\\s+)?quarter\\s+(?:to|past|after|till)\\s+\\w+|noon\\b|midday\\b|midnight\\b|\\d{1,2}:\\d{2}(?:\\s*[ap]\\.?m\\b)?|' + CLK_NUM + '(?:[\\s-]+(?:fifteen|thirty|forty[\\s-]five|twenty|ten)\\b)?(?:\\s*[ap]\\.?m\\b)?)', 'i');
const clkEnds = (after, more) => { const r = after.match(CLK_RANGE); if (r && r[0].trim()) return clkEnds(after.slice(r[0].length), more); return CLK_ENDS.test(after) || (!!more && CLK_MORE.test(after)); };
const CLK_LEAD = /^\s*(?:(?:please|also|then|and|add|(?:set\s+)?(?:an?\s+)?reminder(?:\s+(?:to|for))?|remind me to|remember to|don['\u2019]?t forget to|(?:i\s+)?(?:need|have|want|ought) to|(?:i\s+)?(?:must|should))\s+)+/i;
const CLK_TELL = /^(?:tell|ask|remind|let|text|message|e-?mail|send|write|reply|respond|invite|post|check|find|order|buy|set|change)\b/i;
const CLK_LEVEL = /\b(?:set|keep|hold|stay|turn(?!\s+(?:on|off))|dial|sell|price[ds]?|cap|rate|score[ds]?|value[ds]?|bid|offer|multipl\w+|divid\w+|rais\w+|lower\w*|reduc\w+|increas\w+|decreas\w+|cut|grow|shrink|chang\w+|count|convert|scale|narrow|expand|trim|average)\b/i;
const CLK_AMOUNT = /^(?:cut|reduce|raise|increase|decrease|lower|drop|change|go|grow|switch|count|read|print|pack|convert|scale|narrow|expand|trim|fly|score|range|turn|move)\b/i;
// The words just before the time say it belongs to something else: "the gate that locks at", "before they close at", "while the game at",
// "tickets for the show at", "tell Dana the party is at".
function clkOthers(before) {
  const b = clkSetUp(before).replace(/\s+$/, ''), c = b.slice(Math.max(b.lastIndexOf(','), b.lastIndexOf(';')) + 1), own = b.replace(CLK_LEAD, '');
  if (/\b(?:that|which|who|where)\b.*\b(?:\w+(?:s|ed)|open|close|shut|lock|start|end|finish|begin|leave|arrive|meet|live)$/i.test(c)) return true;
  if (/\b(?:while|when|whenever|because|if|unless|once|until|till)\s+\S/i.test(c)) return true;
  if (/\b(?:before|after|as\s+soon\s+as)\s+.*\b(?:open|close|shut|lock|start|end|finish|begin|leave|arrive|land|get|go|come)(?:s|es|ed)?(?:\s+(?:in|home|there|back|up))?$/i.test(c)) return true;
  if (/\b(?:tickets?|seats?)\s+(?:for|to)\s+\S/i.test(c)) return true;
  return CLK_TELL.test(own) && !/^\S+(?:\s+(?:(?:the|my|our)\s+)?\S+)?$/i.test(own.replace(/\s+(?:today|tomorrow|tonight|(?:on\s+|next\s+|this\s+)?\w+day)\s*$/i, '').trim());
}
// kind: 'sure' (half past two, quarter to six, ten past five, noon, 5:45), 'soft' (ten to nine, four thirty) or 'bare' (at four).
// prep: the word in front of it, or ''. before, after: the rest of the sentence.
function clkIsTime(kind, prep, before, after) {
  const p = String(prep || '').trim().split(/\s+/)[0].toLowerCase(), b = before.replace(/\s+$/, '');
  if (clkOthers(before)) return false;
  if (/^(?:to|until|till)$/.test(p)) return kind !== 'bare' && (/^(?:move|reschedule|push|bump|shift)\b/i.test(b.replace(CLK_LEAD, '')) || /\b(?:from|at)\s|half\s+past|quarter\s+\w+\s|\d:\d\d|\d\s*[ap]\.?m\b/i.test(b)) && (kind === 'sure' || clkEnds(after, true));
  if (/^(?:before|after)$/.test(p) || /\b(?:before|after|until|till|than|since)$/i.test(b)) return false;
  if (/^(?:by|from)$/.test(p) && CLK_LEVEL.test(b)) return false;
  if (/^(?:about|around)$/.test(p) || !p) return kind === 'sure' && clkEnds(after, true) && !/\b(?:is|are|was|were|equals|code|number|pin|give|pay|lend|owe|tip|hand)(?:\s+(?:me|him|her|them|us|\w+))?$/i.test(b);
  if (kind === 'sure') return true;
  if (kind === 'soft') return clkEnds(after, true) && !/\b(?:sell|price[ds]?|bid|offer)\b/i.test(b);
  return kind === 'bare' && p === 'at' && !CLK_RANGE.test(after) && clkEnds(after, false) && !CLK_LEVEL.test(b);   // "at 5 to 12" could be five to twelve, or two numbers
}
// ---- Morning or evening, when they didn't say (25 Dec 2026, brief 1734) ----
// THE SAME BLOCK IS IN index.html AND api/ai-structure.js: change both together.
// "Dinner Saturday at 7" is 7pm, "Breakfast Saturday at 6" is 6am. The first list is the evening from 4 to 11, the second from 4 to 9 ("Movie at
// 10" could be either, so it stays as it was). Only when the word is what's happening: not "Party planning at 9" or "Buy wine for dinner at 9".
const CLK_NIGHTS = "(?:(?:over)?night|graveyard)[\\s-]*shifts?";   // brief 2024: from 6 to 11 with no am or pm, the evening
const CLK_EVE = CLK_NIGHTS + "|evenings?|dinners?|supper|drinks|cocktails|nightcap|happy\\s+hour|bedtime|(?:go|get|going|(?:kids|girls|boys|them|him|her|baby))\\s+to\\s+bed|after\\s+work|(?!(?:last|one|two|three|four|per|a|an|the|all|first|that|another|good)\\s)[a-z'\u2019]+\\s+night(?![\\s-]*shifts?\\b)|night\\s+(?:out|market)";
const CLK_CLUB = "clubs?|choirs?|rehearsals?|practices?|poker|bowling|trivia|pta(?:\\s+meetings?)?";
const CLK_EVE9 = CLK_CLUB + "|movies?|concerts?|gigs?|part(?:y|ies)|opera|theat(?:er|re)|karaoke|gala|prom|fireworks|bonfire|sunset|after\\s+school|(?:the|a|comedy|magic|variety|talent|school|broadway|drag|light)\\s+show";
const CLK_MORN = 'mornings?|(?:early|opening)\\s+shifts?|breakfasts?|(?:at|before)\\s+(?:sunrise|dawn)|sunrise\\s+(?:yoga|hike|walk|run|swim|service|paddle|shoot)';
const CLK_HALF = new RegExp('\\b(?:(' + CLK_MORN + ')|(' + CLK_EVE + ')|(' + CLK_EVE9 + '))(?![a-z])', 'gi');
// words that make it something done in the day: "party supplies", "concert rehearsal", "movie tickets"
const CLK_DAYJOB = /^(?:\s+(?!(?:at|with|on|in|for|and|the|to|from|by)\b)[\w'\u2019]+){0,2}?\s+(?:prep|preparations?|planning|planner|plans?|shopping|supplies|stuff|things|tickets?|rehearsals?|practice|lessons?|class(?:es)?|camps?|workshops?|training|audition|auditions|set-?up|setting|clean-?up|decorations?|decorating|cakes?|food|ingredients|groceries|committee|invitations?|invites?|favors|stores?|shop|city|rentals?|dishes|leftovers|menu|cater(?:ing|er)|interview|call|tour|mess|bus|hall|home|house)\b/i;
const CLK_JOB = /^(?:buy|shop|shopping|grocer(?:y|ies)|order|pick\s+up|collect|bake|decorate|prep|prepare|wrap|defrost|thaw|marinate|clean|tidy|call|phone|ring|e-?mail|text|message|ask|tell|grab|get(?!\s+(?:ready|together|dressed|home|to))|set\s+up|chop|iron|wash|plan|organi[sz]e|rsvp|pay)\b/i;
// Going to it, so the time is its own: "Leave for the concert at 7". Anything else "for the party" or "before the party" is a job done in the day.
const CLK_GOING = /^(?:leave|head|go|going|come|arrive|drive|ride|uber|cab|taxi|doors|out|over|ready|get\s+(?:ready|dressed|to|there)|be\s+(?:ready|there)|meet|meeting\s+(?!for\b|with\b|about\b)|table|reservations?|babysitter|sitter)\b/i;
const CLK_ABOUT = /\b(?:about|regarding|re|concerning|discuss(?:ing)?|plan(?:ning)?|organi[sz](?:e|ing)|review(?:ing)?|go(?:ing)?\s+over|talk(?:ing)?\s+through)\s+(?:[\w'\u2019]+\s+){0,3}$/i;   // a meeting about the party isn't the party
const CLK_BOOKING = /^(?:make|book|get|set\s+up|call|phone|confirm|cancel|change|move|check|arrange)\b/i;   // making a dinner reservation is done in the day; the reservation is the dinner
// "Finish night shift Friday at 7", "Home from night shift at 8", "Night shift ends at 7": the end of it, so the morning. "Night shift meeting at 10" is neither.
const CLK_NS = new RegExp('^' + CLK_NIGHTS + '$', 'i'), CLK_NS_SAID = new RegExp('\\b' + CLK_NIGHTS + '\\b', 'i');
const CLK_NS_OVER = /\b(?:finish(?:es|ed|ing)?|end(?:s|ed|ing)?(?:\s+of)?|off|home|back|from|after|leave|leaving)\s+(?:(?:the|a|my|our|his|her|their|[\w]+['\u2019]s)\s+)?$/i, CLK_NS_ENDS = /^\s+(?:ends?|finish(?:es)?|is\s+over|over|done)\b/i;
const CLK_NS_THING = /^\s+(?:\w+\s+)?(?:meetings?|briefing|hand-?over|roster|rota|schedule|manager|supervisor|pay|reports?|forms?|uniform|nurses?|crew|team|staff|workers?)\b/i;
const clkNoEndMorning = (s) => s.replace(/(?:\b(?:to|until|till|through)|[-\u2013])\s*(?:[\w:.]+\s+){0,3}?(?:in\s+the\s+|the\s+next\s+|next\s+)?mornings?\b/gi, ' ');   // "10 to 6 in the morning": that's the end
// brief 2146: "Morning run at 6" is 6am, "Early shift at 5" 5am, "Evening class at 7" 7pm. Not when it only belongs to a thing ("Evening gown fitting"), a job
// done for it ("Buy muffins for the morning meeting", "Book the evening class") or the end of it ("Home from early shift at 4").
const CLK_TITLE = /^(?:mornings?|evenings?|(?:early|opening)\s+shifts?)$/i, CLK_PHRASE = new RegExp('\\b(?:in\\s+the|this|tomorrow|(?:next\\s+)?' + CLK_DAY.replace('days?\\b', 'day') + ')\\s+mornings?\\b', 'i');
const CLK_TITLE_JOB = /^(?:book|reserve|sign\s+up|register|enroll?|cancel|confirm|check|arrange|schedule|apply|look\s+(?:up|into)|find|research)\b/i;
const CLK_TITLE_THING = /^\s+(?:sickness|star|glory|after|dew|gowns?|dress(?:es)?|wear|bags?|clutch|suits?|shoes|attire|primrose)\b|^(?:\s+[\w'\u2019]+){1,2}?\s+(?:prep|preparations?|planning|plans?|shopping|supplies|stuff|tickets?|registration|enrol?lment|sign-?ups?|invitations?|invites?|payment|fees?|set-?up|rehearsals?)\b/i;
// brief 2307: "Book club Thursday 7 to 9" is the evening: a club, choir, rehearsal or practice, bowling and a PTA meeting, from 5 to 9 on a weekday; poker and
// trivia on any day. CLK_DAYS is set by the caller: today, and the day the line goes on when it doesn't say one. No date at all counts as a weekday.
const CLK_DAYS = { today: '', page: '', rem: false };   // rem: a reminder, where setting it up is the job
const CLK_MONS = '(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sept?(?:ember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\\.?', CLK_MON3 = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
function clkWeekend(s) {
  const at = (key, plus) => (key ? (new Date(key + 'T12:00:00Z').getUTCDay() + plus) % 7 : 1), t = CLK_DAYS.today, out = (d) => d === 0 || d === 6;
  if (/\b(?:weekdays?|week\s+days?|every\s+day|daily)\b/i.test(s)) return false;
  const w = s.match(/\b(sun|mon|tues|wednes|thurs|fri|satur)days?\b/i); if (w) return /^(?:sun|satur)/i.test(w[1]);
  if (/\bweekends?\b/i.test(s)) return true; if (/\btomorrow\b/i.test(s)) return out(at(t, 1)); if (/\b(?:today|tonight)\b/i.test(s)) return out(at(t, 0));
  const a = s.match(new RegExp('\\b(' + CLK_MONS + ')\\s+(\\d{1,2})(?:st|nd|rd|th)?\\b(?!:)', 'i')), b = !a && s.match(new RegExp('\\b(\\d{1,2})(?:st|nd|rd|th)?\\s+(?:of\\s+)?(' + CLK_MONS + ')(?![a-z])', 'i')), n = !a && !b && s.match(/\bthe\s+(\d{1,2})(?:st|nd|rd|th)\b/i);
  if (t && (a || b || n)) {
    const y = +t.slice(0, 4), day = +(a ? a[2] : b ? b[1] : n[1]), key = (yy, m) => new Date(Date.UTC(yy, m, day)).toISOString().slice(0, 10);
    if (n) { const m = +t.slice(5, 7) - 1, k = key(y, m); return out(at(k >= t ? k : key(y, m + 1), 0)); }
    const m = CLK_MON3.indexOf((a ? a[1] : b[2]).slice(0, 3).toLowerCase()), k = key(y, m); return out(at(k >= t ? k : key(y + 1, m), 0));
  }
  return out(at(CLK_DAYS.page || t, 0));
}
const CLK_IS_CLUB = new RegExp('^(?:' + CLK_CLUB + ')$', 'i');
const CLK_CLUB_THING = /^\s+(?:[\w'\u2019]+\s+){0,1}?(?:shoes?|balls?|chips?|cards?|tests?|exams?|runs?|sheets?|questions?|books?|snacks?|supplies|sandwich(?:es)?|dues|fees?|tickets?|pick-?\s?up|registration|enrol?lment|sign-?ups?|sale|fundraiser|forms?|e-?mail|newsletter|schedule|roster|flyers?|uniforms?|equipment|music|director|president|treasurer|shopping|prep|planning|payment|call|space|rooms?|hall|venue|set-?up|clean-?up|website|alley|soda)\b/i;
// brief 0009: from 5 to 8 (poker, bowling and trivia to 9). A place ("Meet Joe at the club") or a club for children isn't one.
const CLK_KIDS_CLUB = /\b(?:kids?|child|children|toddlers?|bab(?:y|ies)|after[\s-]+school|before[\s-]+school|school|junior|boys?|girls?)(?:['\u2019]?s?['\u2019]?)\s+(?:(?!to\b|at\b|from\b)[\w'\u2019]+\s+)?$|\b(?:homework|holiday|summer)\s+$/i;
const CLK_CLUB_PLACE = /\b(?:the|our|my|at)\s+$|\bat\s+(?:the|our|my)\s+(?!(?:book|reading|writing|chess|bridge|supper|film|movie|drama|debate|photo|photography|camera|sewing|knitting|garden|gardening|language)\b)[\w'\u2019]+\s+$/i;
function clkClub(word, lead, rest, own, job, h, all) {
  const made = /^(?:book|schedule|set\s+up)\s+(?:an?\s+)?(?:(?!the\b|for\b)[\w'\u2019]+\s+)?$/i.test(lead);   // "Schedule book club" puts it in the calendar
  if (h < 5 || h > (/^(?:poker|bowling|trivia)$/i.test(word) ? 9 : 8) || CLK_ABOUT.test(lead) || CLK_CLUB_THING.test(rest) || (CLK_TITLE_JOB.test(own) && !/^book\s+clubs?\b/i.test(own) && !made) || /\b(?:mornings?|breakfasts?|brunch|lunch|sunrise|dawn|early)\b/i.test(own)) return '';
  if (/^practice/i.test(word) && (/\b(?:dental|medical|law|legal|doctor['\u2019]?s?|private|family|vet|general)\s+$/i.test(lead) || (!lead.trim() && !new RegExp('^\\s*(?:$|[,.;]|(?:at|on|from|this|next|every)\\b|' + CLK_ON_DAY + ')', 'i').test(rest)))) return '';   // "Practice piano" is something to do
  if (/^club/i.test(word) && (CLK_KIDS_CLUB.test(lead) || CLK_CLUB_PLACE.test(lead))) return '';
  if (/^club/i.test(word) && /\b(?:sam['\u2019]?s|golf|health|fitness|country|athletic|racquet)\s+$/i.test(lead)) return '';
  const there = /^(?:pick\s+up|drop(?:\s+off)?|drive|take|bring|collect|get)\b/i.test(own) && /\b(?:from|to|at)\s+(?:[\w'\u2019]+\s+){0,2}$/i.test(lead);   // "Pick up Sam from basketball practice"
  if (!there && !made && (job || /\bbefore\s+(?:[\w'\u2019]+\s+){0,2}$/i.test(lead) || (/\bfor\s+(?:[\w'\u2019]+\s+){0,3}$/i.test(lead) && !CLK_GOING.test(own)))) return '';
  return /^(?:poker|trivia)$/i.test(word) || !clkWeekend(all) ? 'pm' : '';
}
const CLK_NS_TITLE = new RegExp("^\\s*(?:(?:on|the|a|an|my|our|work(?:ing)?|cover(?:ing)?|start|i\\s+have|i['\u2019]m|[\\w]+['\u2019]s|next|this|every|tonight|tomorrow|(?:sun|mon|tues|wednes|thurs|fri|satur)days?)\\s+){0,4}" + CLK_NIGHTS + '\\b', 'i');
function clkTitle(word, lead, rest, own, job, h) {
  const am = !/^evening/i.test(word); if (am && h < 5 && !/shift/i.test(word + rest)) return '';
  if (CLK_ABOUT.test(lead) || CLK_TITLE_THING.test(rest) || CLK_TITLE_JOB.test(own) || (am ? /\bevenings?\b/i : /\bmornings?\b/i).test(own) || /\bbefore\s+(?:(?:the|a|an|my|our|his|her|their|[\w]+['\u2019]s)\s+)?$/i.test(lead)) return '';
  if (/^\s+shifts?\b|shifts?$/i.test(word + rest) && CLK_NS_THING.test(rest.replace(/^\s+shifts?\b/i, ''))) return '';
  if (am && (CLK_NS_OVER.test(lead) || CLK_NS_ENDS.test(rest.replace(/^\s+shifts?\b/i, '')))) return '';
  if (/\bfor\s+(?:the|our|my|his|her|their|[\w]+['\u2019]s)\s+$/i.test(lead) && !CLK_GOING.test(own)) return '';
  if (job && (/\b(?:for|about|after)\s+(?:[\w'\u2019]+\s+){0,2}$/i.test(lead) || !/^get\b/i.test(own))) return '';
  return am ? 'am' : 'pm';
}
// before, after: the words on each side of the time. hour: 1 to 12. Returns 'am', 'pm', 'night' (a night shift at 12: midnight that night) or '' (nothing said, so the usual rule).
// brief 0009: "Set up dinner with Ann Thursday at 7" is 7pm, as "Schedule dinner" is. Not getting a thing or a room ready ("Set up the party", "Set up drinks table", "Set up for dinner").
let CLK_SET_UP; const clkSetUp = (s) => (!CLK_DAYS.rem && /^\s*(?:please\s+)?set\s+up\s/i.test(s) ? s.replace(CLK_SET_UP = CLK_SET_UP || new RegExp('^(\\s*(?:please\\s+)?)set\\s+up\\s+(?=(?:an?\\s+)?(?:(?!(?:the|my|our|his|her|their|for)\\b)[a-z]+\\s+)?(?:(?!mornings?\\b|evenings?\\b|part(?:y|ies)\\b)(?:' + CLK_MORN + '|' + CLK_EVE + '|' + CLK_EVE9 + ')(?:\\s+(?:party|date))?)(?:\\s*$|\\s*[,.;]|\\s+(?:with|at|on|from|this|next|every|and|the\\s+\\d+(?:st|nd|rd|th)|for(?!\\s+(?:the|my|our|his|her|their)\\b))\\b|\\s+' + CLK_ON_DAY + ')|an?\\s+(?:[a-z]+\\s+)?party(?:\\s*$|\\s+(?:with|at|on|for(?!\\s+(?:the|my|our|his|her|their)\\b))\\b|\\s+' + CLK_ON_DAY + '))', 'i'), '$1schedule ') : s);
function clkHalf(before, after, hour) {
  before = clkSetUp(before);
  const h = +hour, ns = CLK_NS_SAID.test(before + ' ' + after);
  if (h === 12) return ns && (CLK_NS_TITLE.test(before.replace(CLK_LEAD, '')) || CLK_NS_TITLE.test(after)) && clkHalf(before, after, 11) === 'pm' ? 'night' : '';
  if (!(h >= 4 && h <= 11) || CLK_PHRASE.test(ns ? before + ' ' + clkNoEndMorning(after) : before + ' ' + after)) return '';
  const own = before.replace(CLK_LEAD, '').replace(/\b(?:third|3rd|search|working)[\s-]+party\b/gi, ' '), job = CLK_JOB.test(own);
  const pick = (m) => (m[1] ? 'am' : CLK_NS.test(m[0]) && h < 6 ? '' : m[2] || h <= 9 ? 'pm' : ''); let over = false;
  for (const m of [...own.matchAll(CLK_HALF)].reverse()) {
    const lead = own.slice(0, m.index), rest = own.slice(m.index + m[0].length);
    if (CLK_TITLE.test(m[0])) { const x = clkTitle(m[0], lead, rest, own, job, h); if (x) return x; continue; }
    if (CLK_IS_CLUB.test(m[0])) { const x = clkClub(m[0], lead, rest, own, job, h, before + ' ' + after); if (x) return x; continue; }
    if (CLK_NS.test(m[0])) {
      if (CLK_NS_OVER.test(lead) || CLK_NS_ENDS.test(rest)) { over = true; continue; }
      if (CLK_NS_THING.test(rest) || (/^remind\s+me\b/i.test(own) && /^\s+(?:is|starts?|begins?)\b/i.test(rest))) continue;
    }
    if (CLK_DAYJOB.test(rest) || CLK_ABOUT.test(lead)) continue;
    if (CLK_BOOKING.test(own) && (/^\s+(?:reservations?|bookings?)\b/i.test(rest) || /\b(?:reservations?|bookings?)\s+(?:for|at)\s+(?:[\w'\u2019]+\s+){0,2}$/i.test(lead))) continue;
    if (/\bafter\s+$/i.test(lead) && /^(?:dinner|supper|drinks)/i.test(m[0])) return pick(m);   // "Call Mom after dinner at 8"
    if (/\b(?:for|before)\s+(?:the|our|my|his|her|their|[\w]+['\u2019]s)\s+(?:[\w'\u2019]+\s+){0,2}$/i.test(lead) && !CLK_GOING.test(own)) continue;
    if (job && !/^after\b|\bbed$/i.test(m[0]) && (/\b(?:for|about|before|after)\s+(?:[\w'\u2019]+\s+){0,3}$/i.test(lead) || (/^(?:buy|shop|grocer|pick|collect|grab|prep\b|plan|organi|rsvp|bake|wrap|defrost|thaw|marinate|clean|set|pay)/i.test(own) && !/^\s+with\b/i.test(rest)))) continue;
    return pick(m);
  }
  if (over) return 'am';
  // after it: "at 7 for dinner", "7 o'clock movie", "at 8 with Ann for drinks"
  if (job) return '';
  const go = after.match(/^\s*to\s+(?:start|make|cook|serve|eat|have|order|go|get|put|leave|head)\s+(?:(?:for|to|out|the|a|an|my|our|some)\s+){0,3}/i);   // "at 7 to start dinner"
  if (go) { CLK_HALF.lastIndex = go[0].length; const m = CLK_HALF.exec(after); CLK_HALF.lastIndex = 0; if (m && m.index === go[0].length && (CLK_IS_CLUB.test(m[0]) ? clkClub(m[0], after.slice(0, m.index), after.slice(m.index + m[0].length), after, false, h, before + ' ' + after) : CLK_TITLE.test(m[0]) ? clkTitle(m[0], '', after.slice(m.index + m[0].length), '', false, h) : !CLK_DAYJOB.test(after.slice(m.index + m[0].length)))) return pick(m); }
  const a = after.replace(new RegExp("^\\s*(?:o['\u2019]?\\s*clock\\b)?\\s*(?:(?:(?:on|this|next)\\s+)?(?:" + CLK_DAY + '|today|tonight|tomorrow)\\s*)?(?:with\\s+[\\w\'\u2019]+(?:\\s+and\\s+[\\w\'\u2019]+)?\\s+)?', 'i'), ''), x = a.match(/^(?:for\s+(?!the\b)(?:an?\s+|some\s+)?|the\s+|an?\s+)?(?:(?!to\b|for\b|and\b|then\b|before\b|after\b|until\b|till\b|at\b|on\b|in\b|about\b|re\b|regarding\b|concerning\b)[\w'\u2019]+\s+)?/i);
  for (const from of [0, x ? x[0].length : 0]) { CLK_HALF.lastIndex = from; const m = CLK_HALF.exec(a); CLK_HALF.lastIndex = 0; if (m && m.index <= (x ? x[0].length : 0) && !/^for\s+the\b/i.test(a) && (CLK_IS_CLUB.test(m[0]) || CLK_TITLE.test(m[0]))) { const y = CLK_IS_CLUB.test(m[0]) ? clkClub(m[0], a.slice(0, m.index).replace(/^for\s+/i, ''), a.slice(m.index + m[0].length), a, false, h, before + ' ' + after) : clkTitle(m[0], '', a.slice(m.index + m[0].length), a, false, h); if (y) return y; continue; } if (m && m.index <= (x ? x[0].length : 0) && !/^for\s+the\b/i.test(a) && (clkEnds(a.slice(m.index + m[0].length), true) || /^\s+(?:for|and|at)\b/i.test(a.slice(m.index + m[0].length)))) return pick(m); }
  return '';
}
// Two times for a night shift, brief 2024: "from 10 to 6" is 10pm to 6am, "7 to 7" 7pm to 7am, "7 to 7:30" 7pm to 7:30am. s, e: minutes; the end is
// the first one after the start that's more than an hour away. A part of the day said with a time ("from 10 at night to 6 in the morning") counts for any item.
const clkNightEnd = (s, e) => { const d = (((e - s) % 720) + 720) % 720; return s + (d <= 60 ? d + 720 : d); };
const CLK_HNAMES = ['one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten', 'eleven', 'twelve'];
const CLK_SPAN = new RegExp('(\\bfrom\\s+|^|[^\\d:.$\\w-]\\s*)(\\d{1,2}|' + CLK_HNAMES.join('|') + ')(?:[:.](\\d{2}))?(\\s*[ap]\\.?m\\b\\.?|\\s+(?:at\\s+night|in\\s+the\\s+(?:morning|afternoon|evening)))?\\s*(?:to|until|till|through|[-\\u2013])\\s*(\\d{1,2}|'
  + CLK_HNAMES.join('|') + ')(?:[:.](\\d{2}))?(?![\\d:.]*\\d|(?!\\s*[ap]\\.?m\\b)[a-z])(\\s*[ap]\\.?m\\b\\.?|\\s+(?:at\\s+night|in\\s+the\\s+(?:morning|afternoon|evening)|(?:the\\s+)?next\\s+morning))?', 'i');
// brief 2307: "June 5 to 9", "June 5 to June 9" and "5 to 9 June" are dates: { i, text, mon, day (the first), one: "June 5" } or null. "Dinner 7 to 9 June 5" isn't.
const CLK_NTH = '(\\d{1,2})(?:st|nd|rd|th)?', CLK_TILL = '\\s*(?:to|through|thru|until|till|[-\\u2013])\\s*(?:the\\s+)?', CLK_NOT_MORE = '(?![\\d:.]*\\d|\\s*[ap]\\s*\\.?\\s*m\\b|[a-z])';
const CLK_DATES = new RegExp('\\b(' + CLK_MONS + ')\\s+' + CLK_NTH + CLK_TILL + '(?:(' + CLK_MONS + ')\\s+)?' + CLK_NTH + CLK_NOT_MORE + '|\\b' + CLK_NTH + CLK_TILL + CLK_NTH + '\\s+(?:of\\s+)?(' + CLK_MONS + ')(?![a-z]|\\s+\\d)', 'i');
function clkDates(s) {
  const m = s.match(CLK_DATES); if (!m || (m[1] && /\b\d{1,2}(?:st|nd|rd|th)?\s+(?:of\s+)?$/i.test(s.slice(0, m.index)))) return null;   // "Dinner 5 June 7 to 9": the date's the 5th
  const mon = (x) => CLK_MON3.indexOf(x.slice(0, 3).toLowerCase()), a = +(m[1] ? m[2] : m[5]), b = +(m[1] ? m[4] : m[6]), first = mon(m[1] || m[7]);
  if (a < 1 || a > 31 || b < 1 || b > 31 || ((!m[3] || mon(m[3]) === first) && b <= a && !(!m[5] && a > 20 && b < 10))) return null;   // "Dec 28 to 3" runs into January
  return { i: m.index, text: m[0], mon: first, day: a, one: (m[1] || m[7]) + ' ' + a };
}
// question 3: "Soccer Wednesday six thirty to eight" is "6:30 to 8", when at least one of the two has its minutes. Not "ten to six", and not after spent or paid.
const CLK_MIN_A = { 'oh five': 5, fifteen: 15, thirty: 30, 'thirty five': 35, forty: 40, 'forty five': 45, fifty: 50, 'fifty five': 55 }, CLK_MIN_B = { ...CLK_MIN_A, ten: 10, twenty: 20, 'twenty five': 25 };
const CLK_WORDS2 = new RegExp('(^|[\\s,])(' + CLK_HNAMES.join('|') + ')(?:[\\s-]+(' + Object.keys(CLK_MIN_A).sort((a, b) => b.length - a.length).join('|').replace(/ /g, '[\\s-]+') + '))?\\s+(to|until|till)\\s+(' + CLK_HNAMES.join('|') + ')(?:[\\s-]+(' + Object.keys(CLK_MIN_B).sort((a, b) => b.length - a.length).join('|').replace(/ /g, '[\\s-]+') + '))?(?![a-z-])', 'i');
function clkWordTimes(s) {
  const m = s.match(CLK_WORDS2); if (!m || !(m[3] || m[6]) || CLK_SPENT.test(s) || /^\s*(?:remind\s+me|(?:set\s+)?(?:an?\s+)?reminder)\b/i.test(s)) return s;
  const before = s.slice(0, m.index) + m[1], after = s.slice(m.index + m[0].length), hour = (x) => CLK_HNAMES.indexOf(x.toLowerCase()) + 1, min = (o, x) => (x ? ':' + String(o[x.toLowerCase().replace(/[\s-]+/g, ' ')]).padStart(2, '0') : '');
  if (/\b(?:at|by|for|of|from|around|about|half|quarter|past|after|to|or|minus|plus)\s+$/i.test(before) || CLK_LABEL.test(before) || clkOthers(before) || !(clkEnds(after, true) || /^\s+(?:for|because)\b/i.test(after))) return s;
  return before + (new RegExp('\\b' + CLK_MONS + '\\s*$', 'i').test(before) ? 'from ' : '') + hour(m[2]) + min(CLK_MIN_A, m[3]) + ' ' + m[4] + ' ' + hour(m[5]) + min(CLK_MIN_B, m[6]) + after;
}
// brief 2146: what "3 to 5" is. 'count': a number of something ("3 to 5 miles", "chapters 3 to 5"), or not the time because another one is said. 'time':
// two times with no "from" ("Dinner Friday 7 to 9"), when a day is said and nothing they count comes after. null: left to the other rules.
const CLK_COUNT_ONE = /^(?:people|children|men|women|percent|feet|miles?|kms?|mins?|hrs?|hours?|secs?|lbs?|kgs?|kilos?|oz|mls?|reps?|dozen|fish|sheep|deer|inch|foot|degrees?|times?|grams?|staff|folks|guys)$/i;
const CLK_LABEL = /\b(?:pages?|chapters?|verses?|episodes?|lines?|rows?|levels?|sizes?|grades?|ages?|aged|numbers?|steps?|rooms?|sets?|questions?|problems?|slides?|units?|lessons?|sections?|items?|exercises?|modules?|volumes?|books?|parts?|seasons?|weeks|days|years|gates?|seats?|aisles?|lanes?|routes?|candidates?|tables?|floors?|tracks?|psalms?|scenes?|phases?|stages?|kids|children|boys|girls|teens|toddlers|temperatures?|odds|scored?|ratio)\s+(?:(?:is|are|was|were|from)\s+)?$/i;
const CLK_SCORE = /\b(?:won|lost|beat|score[ds]?|scoring|tied|losing|winning|odds|ratio)\b/i;
const CLK_ON_DAY = '(?:' + CLK_DAY + "|today\\b|tonight\\b|tomorrow\\b|" + CLK_MON + '\\s+\\d{1,2}(?:st|nd|rd|th)?\\b|\\b\\d{1,2}(?:st|nd|rd|th)\\b|\\d{1,2}\\s+' + CLK_MON + ')';
const CLK_SOON = /\b(?:at|by)\s+(?:half|quarter|noon|midnight|midday|\d{1,2}:\d{2}|\d{1,2}\s*[ap]\.?m\b)|\b\d{1,2}:\d{2}\b|\d\s*[ap]\.?m\b|\b(?:noon|midday|midnight)\b/i;
const CLK_AT = new RegExp('\\b(?:at|by|from)\\s+(?:\\d{1,2}(?:\\.\\d{2})?(?![\\d:.]*\\d)|(?:' + CLK_HNAMES.join('|') + ')\\b)', 'gi');
const clkTimeSaid = (s) => CLK_SOON.test(s) || [...s.matchAll(CLK_AT)].some((m) => clkEnds(s.slice(m.index + m[0].length), true));
const CLK_NOT_EVENT = /^(?:buy|get|order|grab|pick\s+up|collect|add|bring|bake|cook|make|invite|take|give|send|reply|respond|write|read|print|pack|wash|drink|eat|feed|plant|water|lift|study|watch|review|finish|complete|do|learn|practice|sort|fold|paint|clean|call|text|email|e-mail|interview|use|try|need|mix|dilute|invoice|ship|sell|serve|hire|run|walk|jog|bike|swim)\b/i;
function clkPairs(s) {
  const out = [];
  for (const m of s.matchAll(new RegExp(CLK_SPAN.source, 'gi'))) {
    const [all, p, a, am, ap, b, bm, bp] = m, from = /^from/i.test(p), before = s.slice(0, m.index) + (from ? '' : p), after = s.slice(m.index + all.length), num = (x) => CLK_HNAMES.indexOf(x.toLowerCase()) + 1 || +x;
    const x = { i: m.index + (from ? 0 : p.length), text: all.slice(from ? 0 : p.length), from, a: num(a), b: num(b), am: +(am || 0), bm: +(bm || 0), kind: null }; out.push(x);
    const w = after.match(/^\s+([a-z'\u2019-]+)(?:\s+([a-z'\u2019-]+))?/i), many = (y) => !!y && !CLK_SMALL.test(y) && !new RegExp('^' + CLK_DAY + '$', 'i').test(y) && (CLK_COUNT_ONE.test(y) || (/^[a-z-]{3,}s$/i.test(y) && !CLK_NOTHINGS.test(y)));
    if (!ap && !bp && !x.am && !x.bm && ((w && !CLK_SMALL.test(w[1]) && !new RegExp('^' + CLK_DAY + '$', 'i').test(w[1]) && (many(w[1]) || many(w[2]))) || (!from && CLK_LABEL.test(before)))) { x.kind = 'count'; continue; }
    if (from || ap || bp || /\b(?:quarter|half|five|ten|twenty|minutes|\d{1,2})\s+(?:to|past|after|till?|before|of)\s+$|\b(?:at|by|around|about|until|till|before|after|between)\s+$/i.test(before) || new RegExp('\\b' + CLK_MON + '\\s*$', 'i').test(before) || new RegExp('^\\s*(?:of\\s+)?' + CLK_MON, 'i').test(after)) continue;   // "June 5 to 9" is days
    const words = !/\d/.test(a), rest = before + ' # ' + after, apart = rest.split(/[,;]|\b(?:and|then)\b/i).some((y) => !y.includes('#') && new RegExp('\\d|\\b(?:' + CLK_HNAMES.join('|') + '|noon|midnight)\\b', 'i').test(y));   // "9 to 10 and gym at 5" is two things
    if (words && (/^(?:five|ten)$/i.test(a) || /\d/.test(b))) continue;                // "ten to six" is 5:50
    if (clkTimeSaid(rest)) { if (!apart) x.kind = 'count'; continue; }
    const own = clkSetUp(before).replace(CLK_LEAD, ''), onDay = new RegExp(CLK_ON_DAY + '\\s*$', 'i').test(before), only = new RegExp('^\\s*(?:on\\s+|next\\s+|this\\s+)?' + CLK_ON_DAY + '\\s*$', 'i').test(own);
    if (x.a < 1 || x.a > 12 || x.b < 1 || x.b > 12 || (x.a === 1 && x.b === 1) || apart || !new RegExp(CLK_ON_DAY + '|\\b(?:every|each)\\s+(?:week)?day\\b', 'i').test(rest) || !own.trim()) continue;
    if (/\b(?:through|thru)\b/i.test(rest) || (rest.match(new RegExp(CLK_DAY, 'gi')) || []).length > 1 || [...s.matchAll(new RegExp(CLK_SPAN.source, 'gi'))].length > 1) continue;   // "Monday through Friday 9 to 5" is five days
    if (/^\s*(?:remind\s+me|(?:set\s+)?(?:an?\s+)?reminder)\b/i.test(before) || CLK_SCORE.test(own) || /^(?:sleep|bed)\b/i.test(own) || /\b(?:for|of|with)\s+$/i.test(before) || ((x.b - x.a + 24) % 12 >= 10 || x.a === x.b) && !/\b(?:shift|work|hours|duty|open|on\s+call)\b/i.test(own) || /^(?:move|change|reschedule|push|switch|bump|swap)\b/i.test(own) || CLK_TELL.test(own) || clkOthers(before) || clkOthersFig(before)) continue;
    if (!onDay && (CLK_NOT_EVENT.test(own) || CLK_AMOUNT.test(own) || CLK_LEVEL.test(own))) continue;
    if (only && !/[a-z]/i.test(after)) continue;                                        // "Friday 9 to 11" and nothing else
    if (clkEnds(after, true) || /^\s+(?:for|about|because|before|after|every|each)\b/i.test(after) || (only && /^\s+[a-z]/i.test(after))) { x.kind = 'time'; x.only = only; }
  }
  return out;
}
// "Friday 7 to 9 dinner with Ann" is read as "Friday dinner with Ann from 7 to 9"
const clkFrom = (s) => { const x = clkPairs(s).find((y) => y.kind === 'time' && !y.am && !y.bm); return x && x.only && /^\s+[a-z]/i.test(s.slice(x.i + x.text.length)) ? s.slice(0, x.i) + s.slice(x.i + x.text.length).trim() + ' from ' + x.a + ' to ' + x.b : x ? s.slice(0, x.i) + 'from ' + x.a + ' to ' + x.b + s.slice(x.i + x.text.length) : s; };
// put(all of it): what goes in place of each number of something
const clkHide = (s, put) => { for (const x of clkPairs(s).filter((y) => y.kind === 'count').reverse()) s = s.slice(0, x.i) + put(x.text) + s.slice(x.i + x.text.length); return s; };
function clkSpan(s) {
  const skip = clkPairs(s).filter((x) => x.kind === 'count'), m = [...s.matchAll(new RegExp(CLK_SPAN.source, 'gi'))].find((y) => !skip.some((x) => x.i >= y.index && x.i < y.index + y[0].length)); if (!m) return s;
  const [all, p, a, am, ap, b, bm, bp] = m, before = s.slice(0, m.index) + (/^from/i.test(p) ? '' : p), num = (x) => CLK_HNAMES.indexOf(x.toLowerCase()) + 1 || +x, h = num(a), e = num(b);
  if (!/^from/i.test(p) && new RegExp('\\b' + CLK_MONS + '\\s*$', 'i').test(before)) return s;   // "Dinner June 5 to 9pm": the 5 is the day
  let after = s.slice(m.index + all.length);
  if (!bp && new RegExp('\\b(?:' + CLK_DAY + '|today\\b|tonight\\b|tomorrow\\b)', 'i').test(before)) after = after.replace(new RegExp('^\\s+(?:on\\s+)?(?:tomorrow|' + CLK_DAY + ')\\s+morning\\b', 'i'), '');   // "Friday from 10 to 6 Saturday morning": the end's day
  if (h < 1 || h > 12 || e < 1 || e > 12 || +(am || 0) > 59 || +(bm || 0) > 59 || (!/^from/i.test(p) && !/\d/.test(a)) || /^\s*(?:remind\s+me|(?:set\s+)?(?:an?\s+)?reminder)\b/i.test(before) || !(clkEnds(after, true) || CLK_NS_SAID.test(after))) return s;
  // which half: 0 morning, 1 afternoon or evening, null not said
  const half = (x, hour) => (!x ? null : /night/i.test(x) ? (hour >= 5 && hour < 12 ? 1 : 0) : /^\s*p|afternoon|evening/i.test(x) ? 1 : 0), words = (x) => /night|the|morning/i.test(x || '');
  let s1 = half(ap, h), e1 = half(bp, e); const night = CLK_NS_SAID.test(before + ' ' + after);
  if (s1 === null) { if (night && h === 12 && clkHalf(before, after, 12) === 'night') s1 = 0; else if (night && h >= 6 && h <= 11 && !/\b(?:morning|afternoon)\b/i.test(before + after) && clkHalf(before, after, h) === 'pm') s1 = 1; else { const x = bp && (clkHalf(before, after, h) || (h === 9 && clkHalf(before, after, 8))); if (!x || x === 'night') return s; s1 = e1 !== null && e % 12 !== h % 12 ? (e % 12 > h % 12 ? e1 : 1 - e1) : x === 'am' ? 0 : 1; } }   // "Morning run 7 to 9pm", "Book club 9 to 11am": what's said wins
  else if (!night && !(words(ap) && (bp || !/\b(?:morning|afternoon|evening|night)\b/i.test(after)))) return s;
  const min = (x, y, z) => (x % 12) * 60 + +(y || 0) + z * 720, start = min(h, am, s1); let end = e1 === null ? (night && (start >= 1080 || (!ap && h === 12)) ? clkNightEnd(start, min(e, bm, 0)) : null) : min(e, bm, e1);
  const say = (t) => { const x = ((t % 1440) + 1440) % 1440, y = Math.floor(x / 60); return (y % 12 || 12) + (x % 60 ? ':' + String(x % 60).padStart(2, '0') : '') + (y < 12 ? 'am' : 'pm'); };
  return s.slice(0, m.index) + (/^from/i.test(p) ? p : p + 'from ') + say(start) + (night && !ap && h === 12 ? '\u0001' : '') + ' to ' + (end === null ? b + (bm ? ':' + bm : '') : say(end)) + after;
}
// A time in figures that belongs to something else: "the shop that opens at 8:30", "before they close at 4:45", "tell Dana the party is at 2:30".
// Tighter than clkOthers, because a time in figures is nearly always the member's own: "Pick up Sam when school finishes at 3:15", "Ask Rob about the car at 3".
function clkOthersFig(before) {
  before = clkSetUp(before);
  const b = before.replace(/\s+$/, '').replace(/\s+(?:at|by|from|around|about)$/i, ''), c = b.slice(Math.max(b.lastIndexOf(','), b.lastIndexOf(';')) + 1), own = b.replace(CLK_LEAD, '');
  if (/\b(?:that|which|who|before\s+(?:it|they|the)|after\s+(?:it|they|the))\b.*\b(?:open|close|shut|lock|end|finish)(?:s|es|d|ed)?(?:\s+up)?$/i.test(c)) return true;
  if (/^(?:call|phone|ring|fix|find|look|get|buy|order|pick)\b.*\b(?:that|which|who)\b.*\b(?:start|begin|leave|arrive|live)(?:s|d|ed)?$/i.test(own)) return true;
  if (/^(?:get|buy|order|pick\s+up|find|book|check|collect)\b.*\b(?:tickets?|seats?)\s+(?:for|to)\s+\S/i.test(own)) return true;
  return CLK_TELL.test(own) && /\b(?:is|are|was|starts?|begins?|opens?|closes?|ends?|finishes|leaves|arrives|lands|locks?|shuts?|gets\s+in)$/i.test(own);
}
// A number of things right after "at" or "from": "at two gas stations", "from 3 roofers", "from two bed to three bed". In figures after "at" it needs
// a word such as "look" or "stop" as well, because "at 6 legs and core" is a time. A time at the start of the line ("At 3 dentist") always is.
const CLK_NOTHINGS = /^(?:(?:sun|mon|tues|wednes|thurs|fri|satur)days|weekdays|weekends|mornings|afternoons|evenings|nights|always|perhaps|sometimes|does|was|has|is|its|this|us|as|yes|plus|thus|james|thomas|lucas|nicholas|charles|agnes|miles|wes|gus|marcus|frances|iris|doris|carlos|jesus|luis|dennis|chris|alexis|phyllis)$|(?:ss|['\u2019]s)$/i;
const CLK_SMALL = /^(?:to|for|on|in|with|and|or|at|by|then|but|so|if|when|while|until|till|through|before|after|about|because|since|from|near|outside|today|tonight|tomorrow|sharp|the|a|an|my|our|his|her|their|every|each|next|this|o['\u2019]?clock|am|pm|a\.?m|p\.?m)$/i;
function clkCounted(prep, fig, before, after) {
  const w = after.match(/^\s+([a-z'\u2019-]+)(?:\s+([a-z'\u2019-]+))?/i); if (!w || CLK_SMALL.test(w[1])) return false;
  const lead = before.replace(CLK_LEAD, '').replace(new RegExp('^\\s*(?:remind\\s+me\\s*|on\\s+|(?:next|this)\\s+|' + CLK_DAY + '|today|tomorrow|tonight|and\\s+|[,\\s])+', 'i'), '').trim();
  if (!lead) return false;
  const many = x => !!x && /^[a-z-]{3,}s$/i.test(x) && !CLK_NOTHINGS.test(x), stop = x => clkEnds(x, true) || /^\s+(?:for|about|before|after|with|on|in|and|or|to|so|if|because|when|while)\b/i.test(x);
  const one = many(w[1]) && stop(after.slice(after.indexOf(w[1]) + w[1].length)), two = !!w[2] && !CLK_SMALL.test(w[2]) && many(w[2]) && stop(after.slice(w[0].length));
  if (/^from$/i.test(prep)) return one || two || (!many(w[1]) && !CLK_NOTHINGS.test(w[1]) && !new RegExp('^\\s+' + CLK_DAY, 'i').test(after) && new RegExp('^\\s+to\\s+' + CLK_NUM, 'i').test(after.slice(after.indexOf(w[1]) + w[1].length)));
  if (/\b(?:look(?:ing|ed)?|stop(?:ping|ped)?|star(?:e|ing)|peek|glance|aim|shop|eat|stay|bid|volunteer|perform)(?:\s+(?:in|by|over|again|only|just))?$/i.test(lead)) return one || two;
  return !fig && (one || two);
}
const CLK_HW = '(?:one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve)(?![a-z])';
// put(all of it, "at" or "from"): what goes in its place. "from ten to fifteen pounds" too: there's no fifteen o'clock.
const clkCounts = (s, put) => s.replace(new RegExp('\\b(from)\\s+' + CLK_HW + '\\s+to\\s+(?:thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety)\\b(?!\\s+(?:minutes?\\s+)?(?:past|after|to|till?|before)\\b)', 'gi'), put)
  .replace(new RegExp('\\b(at|from)\\s+(' + CLK_HW + '|\\d{1,2}(?![\\d:.]|\\s*[ap]\\s*\\.?\\s*m\\b))', 'gi'), (...a) => clkCounted(a[1], /\d/.test(a[2]), a[a.length - 1].slice(0, a[a.length - 2]), a[a.length - 1].slice(a[a.length - 2] + a[0].length)) ? put(a[0], a[1]) : a[0]);
// "Spent 12.50 on lunch", "Paid 9.30 for parking", "Lunch cost 11.45": with a spending word, a figure with a dot and no "at" or "by" in front is
// money. With a colon it's money only straight after the word ("Spent 12:50 on lunch", as dictation can write it). "Pay the sitter at 9.30" is a
// time, and so are two figures with "to" between them ("Spend 10.30 to 11.30 on emails"). put(n): what goes in its place.
const CLK_SPENT = /\b(?:spent|spend|paid|pay|bought|cost|costs)\b/i;
const CLK_TO_FIG = /^\s*(?:to|until|till|through|[-\u2013])\s*(?:\d|noon\b|midday\b|midnight\b|(?:one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve)\b(?!\s+of\b))/i, CLK_FIG_TO = /\d\s*(?:to|until|till|through|[-\u2013])\s*$|\bbetween\s+[\d.:]+\s+and\s*$/i;
function clkMoney(s, put, any) {
  if (!any && !CLK_SPENT.test(s)) return s;
  const span = (str, from, to) => CLK_TO_FIG.test(str.slice(to)) || CLK_FIG_TO.test(str.slice(0, from));
  return String(s).replace(/(\b(?:at|by|from|until|till|before|after|between)\s+(?:about\s+|around\s+)?|^|[^\d.:$])(\d{1,2}\.\d{2})(?![\d.:]|\s*[ap]\s*\.?\s*m\b)/gi, (m, p, n, off, str) => /^[a-z]/i.test(p) || span(str, off + p.length, off + m.length) ? m : p + put(n))
    .replace(/\b((?:spent|paid|cost|costs)\s+(?:(?:me|us|him|her|them|about|around|only|just|over|nearly|almost)\s+){0,2})(\d{1,2}):(\d{2})(?![\d.:]|\s*[ap]\s*\.?\s*m\b)/gi, (m, p, a, b, off, str) => span(str, off + p.length, off + m.length) ? m : p + put(a + '.' + b));
}

// ---- A clock time said in words (25 Dec 2026, after the real test of 'more') ----
// "Pick up the kids at quarter to six" came back from the new model as a task with no day and no time. The model reads the words; when it
// misses a time that was said, the server reads it here, as it does the days (resolveDayRef). It never overrides a time that agrees with the words.
const HOURS = { one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, eleven: 11, twelve: 12 };
const MINUTES = { five: 5, ten: 10, fifteen: 15, twenty: 20, 'twenty five': 25, thirty: 30, 'thirty five': 35, forty: 40, 'forty five': 45, fifty: 50, 'fifty five': 55 };
const H12 = '(1[0-2]|[1-9]|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve)(?![\\w:.]*\\d|\\w)';
const HALF_OF_DAY = "(?:\\s*(a\\.?\\s?m\\b\\.?|p\\.?\\s?m\\b\\.?|o['\u2019]?\\s?clock|in the morning|in the afternoon|in the evening|at night))?";
const TO_PAST = "(past|after|to|till?|['\u2019]til|before|of)";
const SPOKEN = [   // each: the words, and [hour, minutes] from them. kind: how sure the words are (clkIsTime)
  { kind: 'sure', re: `half past ${H12}`, t: (m) => [m[1], 30] },
  { kind: 'sure', re: `(?:a )?quarter ${TO_PAST} ${H12}`, t: (m) => [m[2], /^(?:past|after)$/i.test(m[1]) ? 15 : -15] },
  { kind: 'sure', re: `(five|ten|twenty[\\s-]five|twenty|5|10|20|25)(?: minutes?)? (past) ${H12}`, t: (m) => [m[3], MINUTES[m[1].toLowerCase().replace(/[\s-]+/, ' ')] || +m[1]] },
  // "10 to 12" in figures is far more often two numbers, so only the words count, and 20 or 25 to
  { kind: 'soft', re: `(five|ten|twenty[\\s-]five|twenty|20|25)(?: minutes?)? ${TO_PAST} ${H12}`, t: (m) => { const n = MINUTES[m[1].toLowerCase().replace(/[\s-]+/, ' ')] || +m[1]; return [m[3], /^(?:past|after)$/i.test(m[2]) ? n : -n]; } },
  { kind: 'sure', re: '(noon|midday|midnight)\\b', t: (m) => (/midnight/i.test(m[1]) ? [24, 0] : [12, 0, true]) },
  { kind: 'sure', need: true, re: '([01]?\\d|2[0-3])(?::([0-5]\\d)(?!\\d)|\\.([0-5]\\d)(?=\\s*[ap]\\.?\\s?m\\b))', t: (m) => [m[1], +(m[2] || m[3]), +m[1] > 12 || m[1][0] === '0'] },
  { kind: 'soft', re: `${H12}[\\s-](fifteen|twenty[\\s-]five|twenty|thirty[\\s-]five|thirty|forty[\\s-]five|forty|fifty[\\s-]five|fifty|ten)\\b`, t: (m) => [m[1], MINUTES[m[2].toLowerCase().replace(/[\s-]+/, ' ')]] },
  { kind: 'sure', need: true, re: `(1[0-2]|[1-9]|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve)(?=\\s*(?:a\\.?\\s?m\\b|p\\.?\\s?m\\b|o['\u2019]?\\s?clock|in the (?:morning|afternoon|evening)|at night))`, t: (m) => [m[1], 0] },
  { kind: 'bare', re: `${H12}`, t: (m) => [m[1], 0] },
].map((x) => ({ ...x, re: new RegExp(`(^|[\\s,(])((?:at|around|about|from)\\s+(?:(?:about|around|exactly)\\s+)?)?${x.re}${HALF_OF_DAY}`.replace(/ /g, '\\s+'), 'gi') }));
const NOT_A_START_RE = /\b(?:by|before|after|until|till?|to|through|from\s+\S+\s+to|than|since|(?:by|before|until|till?)\s+(?:\w+day|today|tomorrow|tonight)(?:\s+at)?)(?:\s+(?:about|around|the|a))?\s*$|[-\u2013]\s*$/i;
// brief 2146: "in the evening" is a part of the day; "Evening class" is a title, and clkHalf reads it
const EVE_PHRASE = new RegExp(`\\bafternoon\\b|\\b(?:in the|this|tomorrow|${CLK_DAY.replace('days?\\b', 'day')})\\s+evening\\b`, 'i');
// The first time said in these words that something starts at: { at: 'HH:MM', from, to: where its words are, exact: "at" and a time in words } or null.
// loose: also one with no "at" in front ("soccer Wednesday quarter to six"), for what is already an appointment.
export function spokenTime(words, loose) {
  let best = null;
  for (const [rank, x] of SPOKEN.entries()) for (const m of String(words || '').matchAll(x.re)) {
    const at = m[2], from = m.index + m[1].length;
    const kind = x.kind === 'soft' && !/^(?:at|around|about)/i.test(at || '') ? 'none' : x.kind;   // "from ten to five" is two times
    if (kind === 'none' || (!at && !(loose && kind === 'sure' && !x.need)) || (/^from/i.test(at || '') && kind !== 'sure')) continue;
    if (!clkIsTime(kind, at || '', words.slice(0, from), words.slice(m.index + m[0].length))) continue;
    if (NOT_A_START_RE.test(words.slice(0, from))) continue;
    if (best && (from > best.from || (from === best.from && rank > best.rank))) continue;
    const part = m[m.length - 1] || '', got = x.t(m.slice(2)), exact = got[2] || got[0] === 24;
    let h = HOURS[String(got[0]).toLowerCase()] || +got[0], min = h * 60 + got[1];
    if (!exact) {
      if (min < 60) min += 720;                        // "ten to one" is 12:50
      const am = /^a/i.test(part) && !/^at/i.test(part) || /morning/i.test(part), pm = /^p/i.test(part) || /afternoon|evening/i.test(part), night = /night/i.test(part);
      const ctx = am ? 'am' : pm ? 'pm' : night ? 'night' : CLK_PHRASE.test(words) ? 'am' : clkHalf(words.slice(0, from), words.slice(m.index + m[0].length), Math.floor(min / 60) % 12 || 12) || (EVE_PHRASE.test(words) ? 'pm' : /\b(?:tonight|night)\b/i.test(words) ? 'night' : '');
      h = Math.floor(min / 60) % 12;                   // 0 is twelve
      const late = ctx === 'pm' || (ctx === 'night' && h >= 5) || (!ctx && h <= 6);   // nothing said: the app's own rule, 1 to 6 is the afternoon, 7 to 11 the morning, 12 is noon
      min = h * 60 + (min % 60) + (late ? 720 : 0);
      if (h === 0 && ctx === 'am') min = min % 60;
    }
    min = ((min % 1440) + 1440) % 1440;
    best = { at: `${String(Math.floor(min / 60)).padStart(2, '0')}:${String(min % 60).padStart(2, '0')}`, exact: !!at && !x.need && kind !== 'bare', rank, from, to: m.index + m[0].length };
  }
  return best;
}
// "Tell Dana the party's at half past two", "Book a table for ... at noon": the time belongs to something else, so the model's answer stands.
const TELLING_RE = /^(?:tell|ask|remind|let|text|message|e-?mail|send|write|reply|respond|invite|post|check|find|order|buy|set|change)\b/i;
const BOOKING_RE = /^(?:book|reserve|confirm|move|cancel|reschedule|schedule|arrange|rsvp)\b/i;
const LEAD_RE = /^(?:(?:please|also|then|and|remind me to|remember to|don['\u2019]?t forget to|(?:i\s+)?(?:need|have|want|ought) to|(?:i\s+)?(?:must|should))\s+)+/i;
const itsOwn = (words) => { const before = words.trim().replace(LEAD_RE, ''); return !BOOKING_RE.test(before) && (!TELLING_RE.test(before) || /^\S+(?:\s+(?:(?:the|my|our)\s+)?\S+)?$/i.test(before.replace(/\s+(?:today|tomorrow|tonight|(?:on\s+|next\s+|this\s+)?\w+day)\s*$/i, '').trim())); };
// The time said for one item: in its own words, or in what they said when it's the only item, or straight after its words in what they said.
function heardTime(text, said, alone, loose) {
  const first = (w) => spokenTime(w) || (loose ? spokenTime(w, true) : null);   // one with "at" comes first
  const own = first(text); if (own) return itsOwn(text.slice(0, own.from)) ? { ...own, own: true } : null;
  if (alone) { const s = first(said); return s && itsOwn(said.slice(0, s.from)) && itsOwn(text) ? s : null; }
  const low = said.toLowerCase(), i = low.indexOf(text.toLowerCase()); if (i < 0) return null;
  const rest = said.slice(i + text.length).replace(/^\s*,/, ' ').split(/[,;\n](?!\d)|\s(?:and|then)\s/i)[0], s = first(rest);   // brief 2307: up to the next item
  return s && /^\s*,?\s*(?:(?:on\s+|next\s+|this\s+)?(?:today|tomorrow|tonight|\w+day)(?:\s+(?:morning|afternoon|evening|night))?)?\s*,?\s*$/i.test(rest.slice(0, s.from)) && itsOwn(text) ? s : null;
}

// Midnight on a day they named is that night, so it goes on the next day: "Saturday at midnight" is 12:00 AM on Sunday (25 Dec 2026,
// Management 15:44; the microphone has the same rule, vaNextDay in index.html). "12am Saturday" and "Saturday morning at midnight" stay as said, and a
// midnight that ends something ("8pm to midnight") isn't a start. Today's midnight has gone, so it's always the coming one.
// ref: the day's own words from the model, when the server worked the date out from them. sure: a night shift at 12 (brief 2146).
function startNight(date, today, said, ref, sure) {
  if (date === today) return addDays(date, 1);
  const starts = [...said.matchAll(/\bmidnight\b/gi)].some((m) => !/(?:\b(?:to|until|till?|through|by|before)|[-\u2013])\s*$/i.test(said.slice(0, m.index)));
  if (!(starts || sure) || /\b12(?::00)?\s*a\.?\s?m\b|\b00:00\b/i.test(said) || /\bmorning\b[^,.;]{0,12}\bmidnight\b|\bmidnight\b[^,.;]{0,12}\bmorning\b/i.test(said)) return date;
  // Only when the date is the day they said; a model that already moved it on is left alone.
  const low = said.toLowerCase(), onDay = low.includes(WEEKDAYS[new Date(date + 'T12:00:00Z').getUTCDay()]);
  return (ref && low.includes(ref.toLowerCase())) || onDay || /\b(?:jan|feb|mar|apr|may|june?|july?|aug|sept?|oct|nov|dec)[a-z]*\.?\s+\d|\b\d{1,2}(?:st|nd|rd|th)\b/i.test(said) ? addDays(date, 1) : date;
}

// brief 1734: "Dinner Saturday at 7" answered as 07:00 is 7pm, and (2146) "Morning run at 6" answered as 18:00 is 6am, by the same rule as the microphone
// (clkHalf). Looks at the part of what they said that has the item's word and its hour in it. An am, a pm or a part of the day that's said is left alone.
// Returns 'am', 'pm', 'night' (a night shift at 12) or ''.
const HOUR_NAMES = Object.keys(HOURS);
const SAID_AM = /\d\s*a\.?\s?m\b|\ba\.m\b/i, SAID_PM = new RegExp(`\\d\\s*p\\.?\\s?m\\b|\\bp\\.m\\b|\\bnoon\\b|\\b(?:in the|this|tomorrow|${CLK_DAY.replace('days?\\b', 'day')})\\s+(?:afternoon|evening|night)\\b(?![\\s-]*shift)|\\bat night\\b|\\btonight\\b`, 'i');
// brief 2307: the item's own part of a sentence, so "Morning run tomorrow at 6 and dinner at 6" gives each its own half of the day. The smallest part with its
// word in it; when that has no time ("Dinner with Ann and Rob at 7") it goes on to the next one, unless that belongs to another item. others: their titles.
const PIECES = /[,.;\n](?!\d)|\s(?:and\s+then|followed\s+by|and|then|plus|also|before|after)\s|\s&\s/gi, SOFT = /[a-z&]/i;
function itsPieces(word, title, said, hour, others) {
  const cuts = [...said.matchAll(PIECES)].map((m) => ({ s: m.index, e: m.index + m[0].length, soft: SOFT.test(m[0]) })), parts = [{ s: 0 }]; for (const c of cuts) { parts[parts.length - 1].e = c.s; parts[parts.length - 1].soft = c.soft; parts.push({ s: c.e }); } parts[parts.length - 1].e = said.length;
  const mine = title.toLowerCase(), theirs = (others || []).flatMap((o) => o.toLowerCase().match(/[a-z']{3,}/g) || []).filter((w) => !mine.includes(w) && !/^(?:the|and|for|with|from|mon|tues|wednes|thurs|fri|satur|sun)(?:day)?$|^to(?:day|night|morrow)$/.test(w)), out = [];
  // brief 0128: "Kids club tomorrow at 8 then Book club at 8" both have "club", so an item's own part is the one with most of its title in it, and not one another item fits better
  const words = (t) => [...new Set((t.toLowerCase().match(/[a-z0-9'\u2019]+/g) || []).map((w) => w.replace(/['\u2019]s?$/, '')).filter((w) => !/^(?:the|a|an|for|and|with|at|to|of|on|in|my|our)$/.test(w)))], fits = (t, x) => { const y = words(x), z = x.toLowerCase().replace(/\s+/g, ''); return words(t).filter((w) => y.includes(w) || (w.length > 4 && z.includes(w))).length; }, w0 = word.toLowerCase();
  const longer = (others || []).map((o) => o.toLowerCase()).filter((o) => o !== mine && o.includes(mine));   // "Dinner" beside "Buy wine for dinner"
  const spot = (x) => { const low = longer.reduce((y, o) => y.split(o).join('#'.repeat(o.length)), x.toLowerCase()), i = low.indexOf(mine); return i >= 0 ? i + mine.indexOf(w0) : x.toLowerCase().indexOf(w0); };
  const text = parts.map((p) => said.slice(p.s, p.e)), fit = text.map((x) => (x.toLowerCase().includes(w0) ? fits(mine, x) : -1)), most = Math.max(...fit); let own = fit.map((x) => x >= 0 && x === most);
  if (own.filter(Boolean).length > 1) { const left = own.map((x, n) => x && !(others || []).some((o) => fits(o, text[n]) > most)); if (left.some(Boolean)) own = left; }
  parts.forEach((p, n) => {
    const at = spot(text[n]); if (!own[n]) return;
    let k = n; while (!hour.test(said.slice(p.s, parts[k].e)) && parts[k].soft && k < n + 6 && k + 1 < parts.length && !theirs.some((w) => said.slice(parts[k + 1].s, parts[k + 1].e).toLowerCase().includes(w))) k++;
    let c = said.slice(p.s, parts[k].e); if (!hour.test(c)) return;
    if (hour.test(c.slice(at))) { const gone = [...c.slice(0, at).matchAll(/\b(?:at|by|to|until|till)\s+(?:\d{1,2}(?:[:.]\d{2})?|half\s+past\s+\w+|\w+)(?:\s*[ap]\.?m\b)?/gi)].filter((m) => TIME_SAID_RE.test(m[0])).pop(); if (gone) c = c.slice(gone.index + gone[0].length); }   // "Morning run at 6 dinner at 6"
    const from = spot(c), head = from - mine.indexOf(w0), past = head >= 0 && c.toLowerCase().startsWith(mine, head) ? head + mine.length : from + word.length, next = Math.min(...[...theirs, ...(others || []).map((o) => o.toLowerCase()).filter((o) => o && o !== mine)].map((w) => c.toLowerCase().indexOf(w, past)).filter((i) => i > 0 && hour.test(c.slice(from, i)))); if (next < Infinity) c = c.slice(0, next);
    out.push(c.trim());   // "…, Buy wine for dinner at 7": a space in front hid the job
  });
  return out;
}
function wantHalf(title, said, alone, start, others) {
  const h = +start.slice(0, 2) % 12 || 12; if (h < 4) return '';
  const word = (title.match(CLK_HALF) || [])[0]; if (!word && !alone) return '';
  const hour = new RegExp(`(^|[^\\d:.])(?:${h}|0${h}|${HOUR_NAMES[h - 1]}|${HOUR_NAMES[h % 12]})(?![\\d])(?!\\w)`, 'i');
  // brief 0128: when more than one part fits it as well and they don't agree, the words don't decide, so the model's own answer stands
  const got = (alone ? [said] : itsPieces(word, title, said, hour, others)).map((c) => pieceHalf(c, h, hour, word));
  return got.every((v) => v === got[0]) ? got[0] || '' : '';
}
function pieceHalf(c, h, hour, word) {
  // brief 2024: "Night shift from 10 to 6am", "Morning shift from 6 to 2pm": that's the end of it
  // brief 2307: "9 to 11am", "7 to 9pm": the end that's said settles the start
  const r = !CLK_NS_SAID.test(c) && c.match(new RegExp(`(?:^|[^\\d:.])0?${h}(?:[:.]\\d{2})?\\s*(?:to|until|till|[-\u2013])\\s*(\\d{1,2})(?:[:.]\\d{2})?\\s*([ap])\\.?\\s?m\\b`, 'i')); if (r && +r[1] % 12 !== h % 12) return (/a/i.test(r[2]) === +r[1] % 12 > h % 12) ? 'am' : 'pm';
  if (CLK_NS_SAID.test(c)) c = clkNoEndMorning(c);
  if (CLK_NS_SAID.test(c) || CLK_TITLE.test(word || '')) c = c.replace(/((?:\b(?:to|until|till|through)|[-\u2013])\s*[\w:.]*\w)\s*[ap]\.?\s?m\b\.?/gi, '$1');
  c = clkHide(c, () => '#');
  const at = c.match(hour); if (!at) return '';
  const s = spokenTime(c), v = !s ? clkHalf(c.slice(0, at.index + at[1].length).replace(/\b(?:at|around|about|by|from)\s*$/i, ''), c.slice(at.index + at[0].length), h) : (+s.at.slice(0, 2) % 12 || 12) === h ? clkHalf(c.slice(0, s.from), c.slice(s.to), h) : '';
  if (!v || (v !== 'am' && (SAID_AM.test(c) || CLK_PHRASE.test(c) || /\b(?:breakfast|brunch)\b/i.test(c))) || (v !== 'pm' && SAID_PM.test(c) && !(v === 'night' && !/\d\s*p\.?\s?m\b|\bnoon\b/i.test(c)))) return '';
  return v;
}
const mins = (v) => +v.slice(0, 2) * 60 + +v.slice(3), clock = (n) => { const x = ((n % 1440) + 1440) % 1440; return `${String(Math.floor(x / 60)).padStart(2, '0')}:${String(x % 60).padStart(2, '0')}`; };
// The first time after the start that reads the same on a clock face: "6 to 2" answered as 06:00 to 02:00 is 2pm. An end with its own am or pm is left alone.
const nearEnd = (start, end, said) => { const len = (mins(end) - mins(start) + 1440) % 1440; return len <= 720 || /(?:\b(?:to|until|till|through)|[-\u2013])\s*(?:[\w:.]+\s*)?[ap]\.?\s?m\b/i.test(said) ? end : clock(mins(start) + len - 720); };
// brief 2146: the part of what they said that this item came from
// ref: the day the model gave it, for two things with the same name ("Meeting Friday 2 to 3, meeting Monday at 5"). No single best part: ''.
function ownWords(title, said, alone, ref) {
  if (alone) return said;
  const w = title.toLowerCase().match(/[a-z']{3,}/g) || []; let best = [], n = 1;
  for (const c of said.split(PIECES)) { const k = w.filter((x) => c.toLowerCase().includes(x)).length; if (k > n) { best = [c]; n = k; } else if (k === n) best.push(c); }
  if (best.length > 1 && ref) best = best.filter((c) => c.toLowerCase().includes(ref.toLowerCase()));
  return best.length === 1 && n * 2 >= w.length ? best[0].trim() : '';
}
// "Run miles" back to "Run 3 to 5 miles"; "Dinner 7 to 9" to "Dinner".
function withCount(title, words) {
  for (const x of clkPairs(words)) if (x.kind === 'count' && !title.includes(x.text)) {
    const cut = (words.slice(0, x.i) + words.slice(x.i + x.text.length)).replace(/\s{2,}/g, ' '), i = cut.toLowerCase().indexOf(title.toLowerCase());
    if (i >= 0 && i < x.i && i + title.length > x.i) return clean(title.slice(0, x.i - i) + x.text + ' ' + title.slice(x.i - i).trim(), MAX_TEXT);
  }
  return title;
}
const noPair = (title, x) => clean(title.replace(x.text, ' ').replace(/\s{2,}/g, ' ').replace(/\b(?:from|at|on)\s*$/i, '').replace(/^[\s,.;]+|[\s,;]+$/g, ''), MAX_TEXT) || title;
// "Dinner Friday 7 to 9": both times. had: the model's start; its own am or pm stands when the words don't decide, but not before 6am, nor an overnight
// shift nobody said. The rest is the microphone's rule: 1 to 6 is the afternoon, 7 to 11 the morning.
function pairTimes(words, x, had) {
  const sm = x.am, em = x.bm;
  const v = clkHalf(words.slice(0, x.i), words.slice(x.i + x.text.length), x.a), h = x.a % 12, base = /\btonight\b/i.test(words) || EVE_PHRASE.test(words) ? 12 : CLK_PHRASE.test(words) ? 0 : v === 'am' || v === 'night' ? 0 : v === 'pm' ? 12 : null;
  let s = (h + (base !== null ? base : h <= 6 ? 12 : 0)) * 60 + sm;
  if (base === null && had && mins(had) % 720 === h * 60 + sm && mins(had) >= 360 && !(mins(had) >= 1080 && /\b(?:shift|work)\b/i.test(words) && !/\b(?:late|closing|overnight|night)\b/i.test(words))) s = mins(had);
  return [clock(s), clock(CLK_NS_SAID.test(words) ? clkNightEnd(s, h2(x.b) + em) : s + ((((h2(x.b) + em - s) % 720) + 720) % 720 || 720))];
}
const h2 = (n) => (n % 12) * 60;
// brief 2024: a night shift ends the first time after it starts that's more than an hour away ("10 to 6" answered as 22:00 to 18:00 is 6am). An end said
// with its own pm, and one that fits, are left alone.
function nightEnd(title, said, start, end) {
  const m = (v) => +v.slice(0, 2) * 60 + +v.slice(3), s = m(start), len = (m(end) - s + 1440) % 1440;
  if (s < 1080 || clkHalf(title, '', Math.floor(s / 60) - 12) !== 'pm' || !CLK_NS_SAID.test(title) || (len > 60 && len <= 780) || /(?:\b(?:to|until|till|through)|[-\u2013])\s*(?:[\w:.]+\s*)?p\.?\s?m\b/i.test(said)) return end;
  const e = clkNightEnd(s, m(end)) % 1440;
  return `${String(Math.floor(e / 60)).padStart(2, '0')}:${String(e % 60).padStart(2, '0')}`;
}
// "Spent 12.50 on lunch", "Look at three houses" and "Call the shop that opens at 8:30" have a figure, but no time of the member's own.
function noOwnTime(said) {
  let s = said;
  s = clkMoney(s, () => '#');
  s = s.replace(/\b(at|from|by)\s+\d{1,2}(?:\s*[:.]\s*\d{2})?(?!\d)(?:\s*[ap]\s*\.?\s*m\b)?/gi, (...a) => (clkOthersFig(a[a.length - 1].slice(0, a[a.length - 2])) ? '#' : a[0]));
  s = clkCounts(s, () => '#').replace(new RegExp(`#(\\s+\\S+)?\\s+to\\s+${CLK_NUM}`, 'gi'), '#');   // "look at three houses", "from two bed to three bed"
  return s !== said && !TIME_SAID_RE.test(s) && !PART_OF_DAY_RE.test(s.replace(/\b(?:breakfast|brunch|lunch|dinner|supper)\b/gi, ''));
}

// Exported for the test harness. Returns { tasks, appointments } or null when
// the payload is unusable. Individually broken items are dropped, not "fixed".
// said: the member's own words. onMoved: told how many items the server moved: appointments that became tasks or all-day, tasks with a time that became appointments (for the log).
export function validateProposal(raw, today, said = '', onMoved) {
  if (!raw || typeof raw !== 'object') return null;
  if (!Array.isArray(raw.tasks) || !Array.isArray(raw.appointments)) return null;

  CLK_DAYS.today = today; const names = [...raw.tasks.map((t) => (t && t.text) || ''), ...raw.appointments.map((a) => (a && a.title) || '')].map((x) => clean(x, MAX_TEXT)), but = (x) => { const i = names.indexOf(x); return names.filter((_, n) => n !== i); };   // brief 2307: the other items
  const tasks = [], timed = [];   // timed: given as a task, but a clock time was said for it, so it's an appointment (as when it's spoken)
  const alone = raw.tasks.length + raw.appointments.length === 1;
  for (const t of raw.tasks.slice(0, MAX_ITEMS)) {
    if (!t || typeof t !== 'object') continue;
    const text = clean(t.text, MAX_TEXT);
    if (!text) continue;
    const p = ['A', 'B', 'C'].includes(t.p) ? t.p : 'B';
    let date = (typeof t.date === 'string' && DATE_RE.test(t.date)) ? t.date : null;
    const snapped = resolveDayRef(t.dayRef, today);
    if (snapped) date = snapped;   // deterministic arithmetic beats the model's
    const ref = clean(t.dayRef, MAX_FIELD), heard = /^by\s/i.test(ref) || (ref && !date) ? null : heardTime(text, said, alone);
    if (!heard) {
      const words = clkWordTimes(ownWords(text, said, alone, ref)), here = /^by\s/i.test(ref) ? '' : clkPairs(words).some((x) => x.kind === 'time') ? words : ref && date ? clkWordTimes(`${text} ${ref}`) : '', x = clkPairs(here).find((y) => y.kind === 'time'); CLK_DAYS.page = date || today;
      if (x) { const [timeStart, timeEnd] = pairTimes(here, x, ''), night = clkHalf(here.slice(0, x.i), here.slice(x.i + x.text.length), x.a) === 'night'; timed.push({ title: noPair(clkWordTimes(text), x), date: night ? startNight(date || today, today, said, snapped ? ref : '', true) : date || today, timeStart, timeEnd, with: '', location: '', notes: '', allDay: false }); continue; }
      tasks.push({ text: withCount(text, words), p, date }); continue;
    }
    CLK_DAYS.page = date || today; { const v = wantHalf(text, said, alone, heard.at, but(text)); if ((v === 'am' && heard.at >= '12:00') || (v === 'pm' && heard.at < '12:00')) heard.at = clock((mins(heard.at) + 720) % 1440); }
    const title = heard.own ? clean((text.slice(0, heard.from) + ' ' + text.slice(heard.to)).replace(/\s+([,.;])/g, '$1').replace(/^[\s,.;]+|[\s,;]+$/g, ''), MAX_TEXT) : text;
    timed.push({ title: title || text, date: heard.at === '00:00' ? startNight(date || today, today, said, snapped ? ref : '', wantHalf(text, said, alone, heard.at, but(text)) === 'night') : date || today, timeStart: heard.at, timeEnd: '', with: '', location: '', notes: '', allDay: false });
  }

  const appointments = [];
  let moved = 0;
  for (const a of raw.appointments.slice(0, MAX_ITEMS)) {
    if (!a || typeof a !== 'object') continue;
    let title = clean(a.title, MAX_TEXT);
    if (!title) continue;
    let date = (typeof a.date === 'string' && DATE_RE.test(a.date)) ? a.date : today;
    const snapped = resolveDayRef(a.dayRef, today);
    if (snapped) date = snapped;
    let allDay = a.allDay === true;
    let timeStart = (typeof a.timeStart === 'string' && TIME_RE.test(a.timeStart)) ? a.timeStart : '';
    const end = a.timeEnd === '24:00' ? '00:00' : a.timeEnd;            // midnight, the other way to write it
    let timeEnd   = (typeof end === 'string' && TIME_RE.test(end)) ? end : '';
    if (allDay) { timeStart = ''; timeEnd = ''; }
    if (!allDay && !timeStart && timeEnd) { timeStart = timeEnd; timeEnd = ''; }
    // No time from the model, or not the one said ("quarter to six" as 18:15): the words decide. 5:45 and 17:45 both agree with them.
    const heard = ALL_DAY_RE.test(title + ' ' + said) ? null : heardTime(title, said, alone, true);
    const twelve = (v) => (Number(v.slice(0, 2)) % 12) * 60 + Number(v.slice(3));
    if (heard && (!timeStart || (alone && heard.exact && twelve(heard.at) !== twelve(timeStart)))) { timeStart = heard.at; allDay = false; }
    // brief 2146: "Run 3 to 5 miles at 6:30": the 3 and the 5 aren't times. "Dinner Friday 7 to 9": both are.
    CLK_DAYS.page = date;
    const mine = title, words = clkWordTimes(ownWords(title, said, alone, clean(a.dayRef, MAX_FIELD))), pairs = ALL_DAY_RE.test(title + ' ' + words) ? [] : clkPairs(words), counts = pairs.filter((x) => x.kind === 'count'), two = pairs.find((x) => x.kind === 'time');
    if (counts.length) {
      const rest = clkHide(words, () => '#'), hit = (v) => counts.some((x) => twelve(v) === h2(x.a) || twelve(v) === h2(x.b));
      title = withCount(title, words);
      if (timeStart && hit(timeStart) && !TIME_SAID_RE.test(rest) && !PART_OF_DAY_RE.test(rest)) { tasks.push({ text: title, p: ['A', 'B', 'C'].includes(a.p) ? a.p : 'B', date: snapped || (a.dayRef ? date : null) }); moved++; continue; }
      const real = spokenTime(rest);
      if (real && timeStart && hit(timeStart) && twelve(real.at) !== twelve(timeStart)) timeStart = real.at;
      if (timeEnd && hit(timeEnd) && !clkPairs(rest).length) timeEnd = '';
    }
    if (two) { [timeStart, timeEnd] = pairTimes(words, two, timeStart); allDay = false; title = noPair(clkWordTimes(title), two); }
    // "Vacation June 5 to 9" is dates, so a 5 or a 9 isn't a time
    const days = clkDates(words); if (days && timeStart && !TIME_SAID_RE.test(words.slice(0, days.i) + words.slice(days.i + days.text.length))) { timeStart = ''; timeEnd = ''; allDay = true; }
    // The only figure said is money or someone else's time, so it's something to do, with the words as they said them.
    if (timeStart && alone && !allDay && noOwnTime(said)) { tasks.push({ text: clean(said, MAX_TEXT), p: ['A', 'B', 'C'].includes(a.p) ? a.p : 'B', date: snapped }); moved++; continue; }
    const half = timeStart && !allDay ? wantHalf(title, said, alone, timeStart, but(mine)) : '', from = timeStart;
    if (half === 'pm' && timeStart < '12:00') { if (timeEnd > timeStart && timeEnd < '12:00') timeEnd = clock(mins(timeEnd) + 720); timeStart = clock(mins(timeStart) + 720); }
    if (half === 'am' && timeStart >= '12:00') { if (timeEnd) timeEnd = clock(mins(timeEnd) + 720); timeStart = clock(mins(timeStart) - 720); }
    if (half === 'night') { timeStart = clock(mins(timeStart) % 720); if (timeEnd) timeEnd = clock(clkNightEnd(mins(timeStart), mins(timeEnd))); }
    if (half && half !== 'night' && timeEnd && (from !== timeStart || (title.match(CLK_HALF) || []).some((x) => CLK_TITLE.test(x)))) timeEnd = nearEnd(timeStart, timeEnd, words || said);
    if (from !== timeStart && half !== 'night') { const r = (words || said).match(new RegExp(`(?:^|[^\\d:.])0?${+from.slice(0, 2) % 12 || 12}(?:[:.]\\d{2})?\\s*(?:to|until|till|[-\u2013])\\s*(\\d{1,2})(?:[:.](\\d{2}))?\\s*([ap])\\.?\\s?m\\b`, 'i')); if (r) timeEnd = clock((+r[1] % 12 + (/p/i.test(r[3]) ? 12 : 0)) * 60 + +(r[2] || 0)); }   // the end as they said it
    if (timeStart && timeEnd) timeEnd = nightEnd(title, said, timeStart, timeEnd);
    if (timeStart < '01:00' && timeStart && (timeStart === '00:00' || half === 'night')) date = startNight(date, today, said, snapped ? clean(a.dayRef, MAX_FIELD) : '', half === 'night');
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
  for (const x of timed) if (!appointments.some((a) => a.date === x.date && a.timeStart === x.timeStart && (a.title.toLowerCase().includes(x.title.toLowerCase()) || x.title.toLowerCase().includes(a.title.toLowerCase())))) { appointments.push(x); moved++; }   // unless the model gave it both ways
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
