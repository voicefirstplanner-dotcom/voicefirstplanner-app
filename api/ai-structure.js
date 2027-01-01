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
const MAX_ITEMS = 100;         // per list. 30 Dec 2026 (brief 1357): it was 20, and the rest went without a word. An answer can't be long enough to reach this (maxTokensNew)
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
  if (/\b(?:tickets?|seats?)\s+(?:for|to)\s+\S/i.test(c)) return !clkSeatIn(c.replace(CLK_SEAT_LATE, ''), '');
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
const CLK_EVE = CLK_NIGHTS + "|evenings?|dinners?|supper|drinks|cocktails|nightcap|happy\\s+hour|bedtime|(?:go|get|going|(?:kids|girls|boys|them|him|her|baby))\\s+to\\s+bed|put(?:ting)?\\s+(?:[\\w'\u2019]+\\s+){1,3}?(?:to|in)\\s+bed|before\\s+bed(?!\\s*(?:and\\s+breakfast|room|bath|frame|deliver))|^bed(?=\\s*(?:$|at\\b|by\\b|(?:on\\s+|this\\s+|next\\s+)?(?:" + CLK_DAY.slice(0, -2) + "|tomorrow|tonight|today|every|each)(?![a-z\u2019])|\\s*(?:on\\s+)?(?:the\\s+)?(?:" + CLK_MON + "\\s+)?\\d{1,2}(?:st|nd|rd|th)?\\s*(?:$|at\\b|by\\b)))|(?:be|kids|girls|boys|them|him|her|baby)\\s+in\\s+bed|after\\s+work|(?!(?:last|one|two|three|four|per|a|an|the|all|first|that|another|good)\\s)[a-z'\u2019]+\\s+night(?![\\s-]*shifts?\\b)|night\\s+(?:out|market)";
const CLK_CLUB = "clubs?|book\\s+groups?|choirs?|rehearsals?|practices?|poker|bowling|trivia|pta(?:\\s+meetings?)?";
const CLK_COVERS = "(?:book(?:ed)?\\s+(?:a|the|our|my)\\s+table(?!\\s+tennis)|(?:tables?|reservations?)\\s+for\\s+(?:\\d{1,2}|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve)(?!\\s*(?:hours?|hrs?|minutes?|mins?|days?|nights?|weeks?|[:.]\\d))|reservations?\\s+(?:at|with)\\s+(?!(?:the\\s+)?(?:\\d|noon|midnight|front|desk))[a-z][\\w'\u2019&-]*(?:\\s+(?!(?:at|for|on|from|by|to|tonight|today|tomorrow)\\b)[a-z][\\w'\u2019&-]*){0,3})";   // brief 1327: "Table for 4 at 7"
const CLK_COVERED = new RegExp("^" + CLK_COVERS + "$", "i"), CLK_COVERS_NOT = /\b(?:breakfast|brunch|lunch|mornings?|coffee|hotel|motel|room|car|rental|campsite|camping|flight|train|spa|call|phone|ring|make|confirm|cancel|change|move|check|set|buy|build|assemble|deliver(?:y|ed)?)\b/i;
const CLK_EVE9 = CLK_CLUB + "|" + CLK_COVERS + "|movies?|concerts?|gigs?|part(?:y|ies)|opera|theat(?:er|re)|karaoke|gala|prom|fireworks|bonfire|sunset|after\\s+school|(?:the|a|comedy|magic|variety|talent|school|broadway|drag|light|" + CLK_DAY.slice(0, -2) + "(?:['\u2019]s)?|(?:tomorrow|tonight)['\u2019]s|[q-z]\u0002)\\s+show|the\\s+play(?!\\s*(?:dates?|groups?|areas?|grounds?|dough|rooms?|pens?|school|time|therapy|test|by)\\b)|(?:school|(?:kids|children|girls|boys)['\u2019]s?|(?:kid|child|children|girl|boy)['\u2019]s|(?:the|our|my)\\s+kids)\\s+play(?!\\s*(?:dates?|groups?|areas?|grounds?|dough|rooms?|pens?|time|therapy|test|by|structure|set|with|together|outside|inside|(?:at|in|on)\\s+(?!(?:the\\s+\\d|" + CLK_DAY.slice(0, -2) + "|" + CLK_MON + "\\s+\\d))\\w+)\\b)";   // brief 1355: "the play", and any day's show; brief 1527: the school play and the kids' play
// brief 1701: "Wake up at 6", "Get up at 5 tomorrow" and "Alarm at 5:30" are the morning. "Wake Dad up", "Wake up from my nap" and "Alarm company" aren't settled, so they're as they were
const CLK_WAKE_NEXT = '(?=[\\s,.]*(?:$|(?:at|by|around|before|earl(?:y|ier)(?=\\s*(?:$|[,.]|(?:at|by|around|before|tomorrow|today|every|each|daily|weekdays?|weekends?|next|this|on|and|to|for|enough|in|' + CLK_DAY.slice(0, -2) + ')(?![a-z])))|tomorrow|today|every|each|daily|weekdays?|weekends?|next|this|call|alarm|' + CLK_DAY.slice(0, -2) + '|on\\s+(?:the\\s+\\d|' + CLK_DAY.slice(0, -2) + '|' + CLK_MON + '\\s+\\d|week)|for\\s+(?:work|school|class|church|practice|(?:the|my|our)\\s+(?:gym|airport|flight|plane|bus|train|shift|run|race))|for\\s*(?:$|\\d)|(?:and|to)\\s+(?:go|run|walk|work\\s*out|pray|meditate|exercise|get\\s+ready|shower))(?![a-z])))';
const CLK_WAKE = '(?:wake|waking|get|getting)[\\s-]+up' + CLK_WAKE_NEXT + '|^\\s*alarm' + CLK_WAKE_NEXT;
// brief 1841: "Wake up the kids at 6", "Get Sam up at 6", "Wake me up at 6". Not from a nap, and not "get the lights up"
const CLK_KIN = '(?:(?:the|my|our|his|her|their)\\s+)?(?:little\\s+|older\\s+|younger\\s+)?(?:kids?|children|boys?|girls?|baby|babies|toddlers?|twins|teens?|teenagers?|sons?|daughters?|brothers?|sisters?|husband|wife|partner|mom|mum|dad|mother|father|parents|grand(?:ma|pa|mother|father|kids|son|daughter)|roommates?|guests?)|me|him|her|them|us|everyone|everybody';
const CLK_ROUSE = new RegExp('^\\s*(?:(?:tomorrow|(?:on\\s+)?' + CLK_DAY.slice(0, -2) + ')\\s+)?(?:(?:wake|get)\\s+(?:' + CLK_KIN + ')\\s+up|wake\\s+(?!up\\b)(?:[a-z\'\u2019]+\\s+){1,2}up|get\\s+(?!(?:it|that|this|all|back|right|set|things?|stuff|caught|laundry|food|breakfast|lunch|dinner|trash|mail|everything|something|one|more|some|gas|work|the|an?|my|our)\\b|[a-z]+(?:ed|s)\\b)[a-z]+\\s+up|wake\\s+up\\s+(?:' + CLK_KIN + '|(?!(?:calls?|alarms?|talks?|shows?|class(?:es)?|sessions?|meetings?|services?|part(?:y|ies)|sermons?|workshops?|seminars?|webinars?|tours?|concerts?|events?|times?|lights?|routines?|songs?|videos?|podcasts?|yoga|breakfast|brunch|coffee|early|earlier|from|the|an?|my|our|his|her|their|your|and|or|to|at|by|for|in|on|before|around|with|today|tomorrow|this|next|every|each)\\b)[a-z]+)|wake\\s+(?:' + CLK_KIN + '))' + CLK_WAKE_NEXT, 'i');
const clkRouse = (s) => { s = String(s).replace(CLK_LEAD, '').replace(/^\s*at\s+\d\S*\s+(?:[ap]m\s+)?/i, ''); return CLK_ROUSE.test(s) && !/\bnaps?\b/i.test(s); };
const clkWake = (s) => clkRouse(s) || new RegExp('\\b(?:' + CLK_WAKE.replace('^\\s*alarm', '^\\s*(?:(?:add|put|schedule)\\s+)?alarm') + ')', 'i').test(s);
const CLK_MORN = CLK_WAKE + '|mornings?|(?:early|opening)\\s+shifts?|breakfasts?|(?:at|before)\\s+(?:sunrise|dawn)|sunrise\\s+(?:yoga|hike|walk|run|swim|service|paddle|shoot)';
const CLK_HALF = new RegExp('\\b(?:(' + CLK_MORN + ')|(' + CLK_EVE + ')|(' + CLK_EVE9 + '))(?![a-z])', 'gi');
// words that make it something done in the day: "party supplies", "concert rehearsal", "movie tickets"
const CLK_DAYJOB = /^(?:\s+(?!(?:at|with|on|in|for|and|the|to|from|by)\b)[\w'\u2019]+){0,2}?\s+(?:prep|preparations?|planning|planner|plans?|shopping|supplies|stuff|things|tickets?|rehearsals?|practice|lessons?|class(?:es)?|camps?|workshops?|training|audition|auditions|set-?up|setting|clean-?up|decorations?|decorating|cakes?|food|ingredients|groceries|committee|invitations?|invites?|favors|stores?|shop|city|rentals?|dishes|leftovers|menu|cater(?:ing|er)|interview|call|tour|mess|bus|hall|home|house)\b/i;
const CLK_JOB = /^(?:buy|shop|shopping|grocer(?:y|ies)|order|pick\s+up|collect|bake|decorate|prep|prepare|wrap|defrost|thaw|marinate|clean|tidy|call|phone|ring|e-?mail|text|message|ask|tell|grab|get(?!\s+(?:ready|together|dressed|home|to))|set\s+up|chop|iron|wash|plan|organi[sz]e|rsvp|pay)\b/i;
// Going to it, so the time is its own: "Leave for the concert at 7". Anything else "for the party" or "before the party" is a job done in the day.
const CLK_GOING = /^(?:leave|head|go|going|come|arrive|drive|ride|uber|cab|taxi|doors|out|over|ready|get\s+(?:ready|dressed|to|there)|be\s+(?:ready|there)|meet|meeting\s+(?!for\b|with\b|about\b)|table|reservations?|babysitter|sitter)\b/i;
const CLK_ABOUT = /(?:^|[^\w'\u2019])(?:about|regarding|re|concerning|discuss(?:ing)?|plan(?:ning)?|organi[sz](?:e|ing)|review(?:ing)?|go(?:ing)?\s+over|talk(?:ing)?\s+through)\s+(?:[\w'\u2019]+\s+){0,3}$/i;   // a meeting about the party isn't the party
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
const CLK_DAYS = { today: '', page: '', rem: false, years: {} };   // rem: a reminder, where setting it up is the job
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
  if (h < 5 || h > (/^(?:poker|bowling|trivia)$/i.test(word) ? 9 : 8) || CLK_ABOUT.test(lead) || CLK_CLUB_THING.test(rest) || (CLK_TITLE_JOB.test(own) && !/^book\s+(?:clubs?|groups?)\b/i.test(own) && !made) || /\b(?:mornings?|breakfasts?|brunch|lunch|sunrise|dawn|early)\b/i.test(own)) return '';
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
let CLK_SET_UP; const clkSetUp = (s) => (!CLK_DAYS.rem && /^\s*(?:please\s+)?set\s+up\s/i.test(s) ? s.replace(CLK_SET_UP = CLK_SET_UP || new RegExp('^(\\s*(?:please\\s+)?)set\\s+up\\s+(?=(?:an?\\s+)?(?:(?!(?:the|my|our|his|her|their|for)\\b)[a-z]+\\s+)?(?:(?!mornings?\\b|evenings?\\b|part(?:y|ies)\\b)(?:' + CLK_MORN + '|' + CLK_EVE + '|' + CLK_EVE9 + '|(?:[a-z]+\\s+)?game)(?:\\s+(?:party|date))?)(?:\\s*$|\\s*[,.;]|\\s+(?:with|at|on|from|this|next|every|and|the\\s+\\d+(?:st|nd|rd|th)|for(?!\\s+(?:the|my|our|his|her|their)\\b))\\b|\\s+' + CLK_ON_DAY + ')|an?\\s+(?:[a-z]+\\s+)?party(?:\\s*$|\\s+(?:with|at|on|for(?!\\s+(?:the|my|our|his|her|their)\\b))\\b|\\s+' + CLK_ON_DAY + '))', 'i'), '$1schedule ') : s);
// waking somebody, 5 to 9, when nothing else in the line says which half it is
// 2 Jan 2027, Management's night run: a reservation, a table, and tickets to a show or a game, 5 to 9, are the evening, unless the line says breakfast, brunch or
// morning. Asked last, so anything that already has its half keeps it. What isn't a restaurant's (a hotel, a flight, a court, the gym) stays as it was, and so does a job
// about one ("Call Rosa's about the reservation", "Buy tickets", "Set the table").
const CLK_SEAT_AM = /\b(?:breakfasts?|brunch|lunch|mornings?|sunrise|dawn|early|earlybird)\b/i, CLK_SEAT_DAY = '(?:' + CLK_DAY.slice(0, -2) + '|today|tonight|tomorrow|this|next|every|each|the\\s+\\d|' + CLK_MON + '\\s+\\d)';
const CLK_SEAT_OTHER = /\b(?:hotels?|motel|hostel|airbnb|rooms?|cars?|van|truck|rentals?|camp\w*|rv|flights?|planes?|air(?:line|port|fare)|trains?|amtrak|bus|ferry|shuttle|cruise|boat|spa|salon|hair\w*|massage|nails?|gym|fitness|pool|swim\w*|lanes?|class(?:es)?|lessons?|yoga|spin|courts?|tennis|pickleball|golf|tee|shelter|pavilion|picnic|library|hike|trail|kayaks?|canoes?|paddle\w*|bikes?|ski|museum|zoo|aquarium|dmv|vet|daycare|vaccines?)\b/i;
const CLK_SEAT_EAT = /\b(?:hotel|pool|boat|spa|garden|golf|museum|airport)(?:['\u2019]s)?\s+(?:restaurant|bar|grill|bistro|cafe|caf\u00e9|steakhouse|lounge)\b|\b(?:escape|dining|private|party|karaoke)\s+rooms?\b/gi;
const CLK_SEAT_JOB = /^(?:(?:go(?:ing)?|try(?:ing)?|got|have|need|want)\s+(?:to|and)\s+)?(?:buy|order|pick\s+up|collect|call|phone|ring|e-?mail|text|message|ask|tell|grab|pay|print|send|forward|show(?!\s+tickets?\b)|bring|find|look|see\s+(?:if|about)|check|confirm|cancel|change|move|update|review|discuss|talk|work|sell|scan|download|upload|mail|post|return|refund|close|answer|reply|respond|follow|triage|handle|go\s+over|drop|deliver|build|assemble|fix|repair|sand|paint|stain|refinish|clean|clear|wipe|wax|polish|set(?!\s+up\s+an?\b)|measure|plan|arrange|give|exchange|swap|trade|wait|stand|renew|use|write|start|finish|compare|research|request|split|share|figure|register|sign|file|open|put\s+(?:up|out|away|together|back)|take)\b/i;
const CLK_SEAT_MAKE = /^(?:make|book|reserve|get|set\s+up|schedule|try\s+for)\b/i;
const CLK_SEAT_TABLE = new RegExp('(?:^(?:(?:the|a|an|our|my)\\s+)?|\\b(?:have|has|[\'\u2019]ve|[\'\u2019]s|got|gotten|get|book(?:ed|ing)?|reserv(?:e|ed|ing)|grab(?:bed)?|snag(?:ged)?|saved?|hold(?:ing)?)\\s+(?:(?:got|us|me)\\s+)?(?:an?|our|my)\\s+(?:(?:big|small|corner|window|outside|outdoor|patio|good|great|nice)\\s+)?|\\b(?:have|has|[\'\u2019]ve|book(?:ed)?|reserv(?:e|ed)|hold(?:ing)?)\\s+the\\s+)table(?=\\s*(?:$|[,.;])|\\s+(?:at|for|with|by|on|in|outside|downstairs|upstairs|' + CLK_SEAT_DAY + ')(?![a-z]))(?!\\s+(?:at|for|in|on)\\s+(?:[\\w\'\u2019]+\\s+){0,4}?(?:fairs?|markets?|sale|expo|conference|bazaar|show|swap|convention|event|festival|booth|living|dining|kitchen|deck|office|garage|yard|party|store|auction|craigslist|facebook|display)\\b)', 'i');
const CLK_SEAT_TIX = /\btickets?\b(?!\s+(?:offices?|sales?|booth|holders?|stubs?|queue|line|prices?|agents?|machine|counter|window|master|refunds?|hearing|drive|review|meeting|drop|giveaway|renewals?|exchange|pick-?\s?up|order|(?:go(?:es)?|going|are|is|come)\s+on\s+sale|on\s+sale|open|release|due|expires?|arrive))/i;
const CLK_SEAT_TIX_NOT = /\b(?:speeding|parking|traffic|lottery|lotto|raffle|drawing|scratch|support|jira|service|trouble|help\s?desk|it|bug|meal|drink|dog|library)\s+tickets?\b|\bon\s+sale\b|\b(?:flights?|planes?|air(?:line|port|fare)|trains?|amtrak|bus|ferry|shuttle|cruise|boat|ski|lift|museum|zoo|aquarium|exhibit\w*|(?:guided|walking|stadium|museum|factory|winery|city|boat|bus|food|studio)\s+tours?|disney\w*|legoland|six\s+flags|universal|sea\s?world|(?:car|auto|boat|rv|air|dog|cat|horse|trade|home|garden|flower|craft|quilt|art|gun|farm|gem|bridal|toy|train)\s+shows?|(?:theme|amusement|water|national|state)\s+park|fair|camp)\b/i;
const CLK_SEAT_SHOW = /\b(?:shows?|games?|match(?:es)?|concerts?|plays?|musicals?|movies?|films?|operas?|ballet|symphony|orchestra|philharmonic|theat(?:er|re)|comedy|comedian|stand-?up|gigs?|recitals?|circus|wrestling|fights?|boxing|ufc|hockey|baseball|basketball|football|soccer|volleyball|lacrosse|rodeo|playoffs?|semi-?finals?|finals|premiere|bands?|broadway|nutcracker|cirque|improv|magician|versus|vs|heat|jazz|thunder|sox|kraken|nba|nfl|nhl|mlb|wnba|mls)\b|\bto\s+(?:go\s+)?(?:see|watch|hear)\s/i;
const CLK_SEAT_LATE = new RegExp('[\\s,]+(?:(?:for|on|this|next|every|each)\\s+)*(?:' + CLK_DAY.slice(0, -2) + '|today|tonight|tomorrow|' + CLK_MON + '\\s+\\d{1,2}(?:st|nd|rd|th)?|(?:the\\s+)?\\d{1,2}(?:st|nd|rd|th))\\s*$', 'i');   // "I got tickets for Friday": the day isn't what they're for
function clkSeatIn(s, tail) {   // s: what the time belongs to, with no day at its start; tail: the rest of the line
  const own = s.replace(CLK_LEAD, '').trim(), all = own + ' ' + tail; if (!own || CLK_SEAT_JOB.test(own) || CLK_SEAT_MAKE.test(own) && CLK_DAYS.rem) return false;
  if (new RegExp('\\sand\\s+(?:then\\s+)?' + CLK_SEAT_JOB.source.slice(1), 'i').test(own)) return false;   // "Make a reservation and call Ann"
  const not = (i) => CLK_ABOUT.test(own.slice(0, i)) || /\bbefore\s+(?:[\w'\u2019]+\s+){0,3}$/i.test(own.slice(0, i)) || /\b(?:to|and|will)\s+(?:buy|order|pick\s+up|call|ask|pay|print|send|check|confirm|cancel|change|sell|collect|make|book|get|find|set)\s+(?:[\w'\u2019]+\s+){0,4}$/i.test(own.slice(0, i));
  let m = own.match(/\breservations?\b(?!\s+(?:desk|system|line|number|form|fee|deposit|policy|app|team|staff|meeting|call|opens?|due|confirmation|about))/i); if (m && !not(m.index) && !CLK_SEAT_OTHER.test(all.replace(CLK_SEAT_EAT, ' '))) return true;
  m = own.match(CLK_SEAT_TABLE); if (m && !not(m.index) && !CLK_SEAT_OTHER.test(all.replace(/\b(?:hotel|pool|boat|spa)\b/gi, ' '))) return true;
  m = own.match(CLK_SEAT_TIX); if (!m || not(m.index) || CLK_SEAT_TIX_NOT.test(all) || CLK_SEAT_MAKE.test(own)) return false;
  const rest = own.slice(m.index + m[0].length); if (CLK_SEAT_SHOW.test(own)) return true;
  // with nothing said about what for, it's a night out; "for Hamilton" and "to the Lakers" are a show and a game, "to Denver" may be a trip
  return !/\b(?:to|for|from|at|in|on)\s+\S/i.test(rest) || /^\s+for\s+(?!(?:the|an?|my|our|his|her|their|your|this|that|these|those|all|some|kids|school|work|\d+)\b)[a-z]/i.test(rest) || /^\s+(?:to|for)\s+(?:the\s+)(?:[\w'\u2019]+\s+)?(?!(?:gardens?|caves|caverns|islands?|mountains|falls|springs|museums|towers?|studios|ruins|kids|girls|boys|guests|parents)\b)[a-z]{3,}s(?=\s|$)/i.test(rest);
}
const CLK_SEAT_WHEN = new RegExp('^\\s*(?:[,.]?\\s*(?:on\\s+|at\\s+)?(?:(?:this|next|every)\\s+)?(?:' + CLK_DAY.slice(0, -2) + '|today|tonight|tomorrow)(?![a-z])|[,.]?\\s*(?:at|on|from|around|about|by)(?=\\s|$))+', 'i'), clkSeatBare = (s) => String(s).replace(CLK_SEAT_WHEN, ' ').replace(/^[\s,]+/, '').replace(/[\s,]*(?:\b(?:at|from|by|around|for|on)\s*)+$/i, ''), clkSeatLate = (s) => s.replace(CLK_SEAT_LATE, '').replace(/[\s,]*(?:\b(?:at|from|by|around|for|on)\s*)+$/i, '');
function clkSeat(before, after, hour) {
  const h = +hour; if (!(h >= 5 && h <= 9) || !/\b(?:reservations?|tables?|tickets?)\b/i.test(before + ' ' + after) || CLK_SEAT_AM.test(before + ' ' + after)) return '';
  const bare = clkSeatBare, late = clkSeatLate, b = late(bare(before)), a = bare(after.replace(/^\s*(?:o['\u2019]?\s?clock\b)?/i, ''));
  if (h >= 8 && /^(?:make|get|set\s+up)\s+(?:an?\s+|the\s+|our\s+|my\s+)?reservations?$/i.test(b.replace(CLK_LEAD, '').trim()) && !a && !new RegExp(CLK_SEAT_DAY, 'i').test(before + ' ' + after)) return '';   // "Make a reservation at 9", with no day and no place: that's when to make it (brief 1547)
  return clkSeatIn(b, after) || !b && clkSeatIn(a, '') ? 'pm' : '';
}
// 2 Jan 2027, Management's yes to 0300's question: a game by itself, with no tickets, from 5 to 8 on a weekday is the evening. Saturday and Sunday stay as they were. Asked after
// everything else, so a word that already settles it (breakfast, night, dinner) still does. A job about one ("Buy a game", "Pack for the game", "Call Bob about the game") isn't the game.
const CLK_GAME = /\bgames?\b|\bmatch(?:es)?\b/gi, CLK_GAME_REST = new RegExp('^(?:\\s*(?:$|[,.;!)])|\\s+(?:at|on|in|with|against|vs|versus|v|for|from|is|are|starts?|begins?|time|this|next|every|each|today|tonight|tomorrow|and|then|after|before|near|by|over|down|out|up|to|of\\s+(?:chess|cards|pool|darts|checkers|catch|poker|bridge|scrabble|monopoly|soccer|basketball|football|softball|baseball|hockey|tennis|pickleball|volleyball)|' + CLK_DAY.slice(0, -2) + '|' + CLK_MON + '\\s+\\d|the\\s+\\d)(?![a-z]))', 'i');
const CLK_GAME_NOT = /\b(?:golf|math|maths|word|reading|learning|phonics|spelling|vocabulary|number|brain|memory|mind|matching|counting|classroom|preschool|toddler|hunger|hunting|squid|end|war|party|carnival|icebreaker|the\s+(?:long|waiting|blame))\s+$/i;   // golf is played in the morning, and the rest aren't a game to be at
const CLK_GAME_MATCH = /(?:^|\b(?:the|an?|our|my|his|her|their|big|home|away|first|next|last|league|cup|championship|final|playoff|doubles|singles|soccer|football|tennis|hockey|volleyball|rugby|cricket|wrestling|boxing|chess|pickleball|badminton|squash|ping[\s-]?pong|lacrosse|basketball|polo|darts|pool|billiards|snooker|[\w]+['\u2019]s?))\s*$/i;   // "Match the socks" and "Match donations" are something to do
const CLK_GAME_JOB = /^(?:install|test|code|program|design|develop|study|beat|make(?!\s+it\b)|borrow|rent|wrap|pack|practice|edit|research|feed|wash|charge|load|unload|prep\w*|bake|cook|skip|miss|missed|won|lost)\b/i;
const CLK_GAME_VS = /^(?:(?:watch|see|go\s+(?:to|see)|stream|catch)\s+)?(?:the\s+)?[\w.'\u2019]+(?:\s+[\w.'\u2019]+){0,2}\s+(?:vs\.?|versus)\s+(?:the\s+)?[\w.'\u2019]+(?:\s+[\w.'\u2019]+){0,2}$/i, CLK_GAME_VSNOT = /\b(?:meeting|debate|review|report|class|test|call|comparison|compare|budget|analysis|presentation|talk|webinar|lecture|essay|pros|plan)\b/i;
function clkGameIn(s) {   // s: what the time belongs to, with no day at its start
  const own = s.replace(CLK_LEAD, '').replace(/^work\s+(?!on\b)/i, '').trim(); if (!own) return false; const going = CLK_GOING.test(own);
  const made = /^(?:book|schedule|set\s+up|host)\s+(?:an?\s+)?(?:(?!the\b|for\b|about\b)[\w'\u2019]+\s+){0,2}$/i, job = CLK_SEAT_JOB.test(own) || CLK_GAME_JOB.test(own) || CLK_TITLE_JOB.test(own) || CLK_JOB.test(own) || new RegExp('\\sand\\s+(?:then\\s+)?' + CLK_SEAT_JOB.source.slice(1), 'i').test(own);
  for (const m of own.matchAll(CLK_GAME)) {
    const lead = own.slice(0, m.index), rest = own.slice(m.index + m[0].length); if (/-$/.test(lead) || !CLK_GAME_REST.test(rest) || CLK_GAME_NOT.test(lead) || /^m/i.test(m[0]) && !CLK_GAME_MATCH.test(lead) || CLK_ABOUT.test(lead) || /\bbefore\s+(?:[\w'\u2019]+\s+){0,3}$/i.test(lead)) continue;
    if (/\bfor\s+(?:[\w'\u2019]+\s+){0,3}$/i.test(lead) && !going) continue;
    const there = /\b(?:from|to|at)\s+(?:[\w'\u2019]+\s+){0,4}$/i.test(lead) && /^(?:pick\s+up|drop(?:\s+off)?|drive|take|bring|collect|get|walk)\b/i.test(own);   // "Pick up Leo from the game": that's when it is
    if (!job || there || made.test(lead) && !CLK_DAYS.rem) return true;
  }
  return !job && CLK_GAME_VS.test(own) && !CLK_GAME_VSNOT.test(own);
}
function clkGame(before, after, hour) {
  const h = +hour, all = before + ' ' + after; if (!(h >= 5 && h <= 8) || !/\b(?:games?|match(?:es)?|vs|versus)\b/i.test(all) || CLK_SEAT_AM.test(all)) return '';
  const day = new RegExp('\\b(?:' + CLK_DAY.slice(0, -2) + '|today|tonight|tomorrow|week\\s?(?:days?|ends?)|daily|every\\s+day|' + CLK_MON + '\\s+\\d|\\d{1,2}(?:st|nd|rd|th))(?![a-z])', 'i'); if (clkWeekend(day.test(all) ? all : all + ' ' + (CLK_DAYS.line || ''))) return '';
  const b = clkSeatLate(clkSeatBare(before)), a = clkSeatLate(clkSeatBare(after.replace(/^\s*(?:o['\u2019]?\s?clock\b)?/i, '')));
  return clkGameIn(b) || !b && clkGameIn(a.replace(/^for\s+/i, '')) || b && CLK_GOING.test(b.replace(CLK_LEAD, '').trim()) && /^for\s+/i.test(a) && clkGameIn(a.replace(/^for\s+/i, '')) ? 'pm' : '';
}
function clkHalf(before, after, hour) { return clkHalfOf(before, after, hour) || clkSeat(before, after, hour) || clkGame(before, after, hour) || (+hour >= 5 && +hour <= 9 && !new RegExp('\\bnaps?\\b|\\b(?:' + CLK_EVE + ')\\b', 'i').test(before + ' ' + after) && (clkRouse(before) || (!before.replace(CLK_LEAD, '').trim() && clkRouse(after))) ? 'am' : ''); }
function clkHalfOf(before, after, hour) {
  before = clkSetUp(before);
  { const c = after.match(/^\s*for\s+\d{1,2}(?=\s*(?:$|[,.]|(?:people|at|on|and|tomorrow|today|tonight)\b))/i), b = c && before.match(/^(.*\b(?:tables?|reservations?))\s*(?:\bat\s*)?$/i); if (b) before = b[1] + ' ' + c[0].trim() + ' '; }   // "Table at 7 for 4"
  const h = +hour, ns = CLK_NS_SAID.test(before + ' ' + after);
  if (h === 12) return ns && (CLK_NS_TITLE.test(before.replace(CLK_LEAD, '')) || CLK_NS_TITLE.test(after)) && clkHalf(before, after, 11) === 'pm' ? 'night' : '';
  if (!(h >= 4 && h <= 11) || CLK_PHRASE.test(ns ? before + ' ' + clkNoEndMorning(after) : before + ' ' + after)) return '';
  const own = before.replace(CLK_LEAD, '').replace(/\b(?:third|3rd|search|working)[\s-]+party\b/gi, ' '), job = CLK_JOB.test(own);
  const pick = (m) => (m[1] ? 'am' : CLK_NS.test(m[0]) && h < 6 ? '' : m[2] || h <= 9 ? 'pm' : ''); let over = false;
  for (const m of [...own.matchAll(CLK_HALF)].reverse()) {
    const lead = own.slice(0, m.index), rest = own.slice(m.index + m[0].length);
    if (CLK_TITLE.test(m[0])) { const x = clkTitle(m[0], lead, rest, own, job, h); if (x) return x; continue; }
    if (CLK_COVERED.test(m[0])) { if (h > 9 || /^reservations?\s+(?:at|with)\s+(?:the|a|an|our|my)\s+/i.test(m[0]) && CLK_SEAT_OTHER.test(m[0].replace(CLK_SEAT_EAT, ' ')) || CLK_COVERS_NOT.test(before.replace(CLK_LEAD, '').replace(/^\s*make\s+(?=(?:an?|the|our|my)\s+(?:[a-z]+\s+)?reservations?\b)/i, '') + ' ' + after)) continue; return 'pm'; }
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
// brief 0508: two ways a day was missed. "the 21st" on its own, and a day in front of its month with a time after it.
// "Dinner 5 June 7 to 9pm" is read as "Dinner June 5 7 to 9pm": the 7 was taken for the day. Not "at 3 March 10 to 11" or "Week 3 March 10 to 11".
const CLK_DAY_MON = new RegExp('(^|[\\s,;(])((?:on\\s+)?(?:the\\s+)?)(\\d{1,2})(st|nd|rd|th)?\\s+(?:of\\s+)?(' + CLK_MONS + '),?\\s+(?=(?:from\\s+)?(\\d{1,2})(?!\\d)([:.]\\d{2}(?!\\d)|\\s*[ap]\\.?\\s?m\\b)?(\\s*(?:to|until|till|through|[-\\u2013])\\s*(?:(\\d{1,2})(?:[:.]\\d{2})?(?!\\d)|noon\\b|midday\\b|midnight\\b))?)', 'gi');
const CLK_YEAR = new RegExp('\\b(?:(\\d{1,2})(?:st|nd|rd|th)?\\s+(?:of\\s+)?(' + CLK_MONS + ')|(' + CLK_MONS + ')\\s+(\\d{1,2})(?:st|nd|rd|th)?),?\\s+(20\\d{2})\\b(?!\\s*[:.]\\d)', 'gi');
// "5 June 7 people": a day in front of its month, then how many are coming
const CLK_DAY_WHO = new RegExp('(^|[\\s,;(])((?:on\\s+)?(?:the\\s+)?)(\\d{1,2})(?:st|nd|rd|th)?\\s+(?:of\\s+)?(' + CLK_MONS + '),?\\s+(?=\\d{1,3}\\s+(?:people|persons?|guests?|kids|children|adults|friends|players|students|guys|men|women)\\b)', 'gi');
function clkMonthFirst(s) {
  s = String(s).replace(new RegExp('\\b(' + CLK_MONS + ')\\s+the\\s+(?=\\d{1,2}(?:st|nd|rd|th)\\b)', 'gi'), '$1 ');   // "May the 4th"
  // the year comes out of the words, and clkYear puts it on the day: "Dinner 5 June 2028" went on June 20. A year that's gone stays in them.
  s = s.replace(CLK_YEAR, (m, d1, m1, m2, d2, y) => {
    const t = CLK_DAYS.today, mon = m1 || m2, k = CLK_MON3.indexOf(mon.slice(0, 3).toLowerCase()), day = +(d1 || d2), md = String(k + 1).padStart(2, '0') + '-' + String(day).padStart(2, '0'); if (!t || day < 1 || day > 31) return m;
    if (y + '-' + md < t || +y > +t.slice(0, 4) + 20) return mon + ' ' + day + ' ' + y;
    CLK_DAYS.years[md] = +y; return mon + ' ' + day;
  });
  s = s.replace(CLK_DAY_WHO, (m, a, on, d, mon) => (+d >= 1 && +d <= 31 ? a + (/^on/i.test(on) ? 'on ' : '') + mon + ' ' + d + ' ' : m));
  return s.replace(CLK_DAY_MON, (m, a, on, d, nth, mon, h, own, range, e, i) => {
    const before = s.slice(0, i) + a;
    if ((!own && !range) || +d < 1 || +d > 31 || +h < 1 || +h > 12 || (e && (+e < 1 || +e > 12)) || /\b(?:to|until|till|through|and|or)\s*$|[-\u2013]\s*$/i.test(before) || (!nth && +d <= 12 && !on && !own && (CLK_LABEL.test(before) || /\b(?:at|by|from|around|about|before|after|between|past|week|day|part|round|heat|race|game|match|session|class|unit|flight|bus|gate|no\.?|#)\s*$/i.test(before)))) return m;
    return a + (/^on/i.test(on) ? 'on ' : '') + mon + ' ' + d + ' ';
  });
}
// The day of the month with no month: { i, text, key: '2027-02-05', one: 'February 5', keep } or null. It's the next one to come, today included, and skips a month
// without it. keep: a second day is said with it ("the 1st and the 15th"), so the words stay. o.rem: a reminder, or the Reminders box, where "the 21st" can open the line.
// Not a day: "the 5th person", "read the 3rd", "by the 5th", "for the 21st", "Henry the 8th". "On the 21st" in a task or an appointment was right already.
const CLK_NTHS = ['first', 'second', 'third', 'fourth', 'fifth', 'sixth', 'seventh', 'eighth', 'ninth', 'tenth', 'eleventh', 'twelfth', 'thirteenth', 'fourteenth', 'fifteenth', 'sixteenth', 'seventeenth', 'eighteenth', 'nineteenth', 'twentieth'];
const clkNthOf = (w) => { const x = w.toLowerCase().split(/[\s-]+/); return parseInt(w, 10) || (x[1] ? (x[0] === 'thirty' ? 30 : 20) + CLK_NTHS.indexOf(x[1]) + 1 : x[0] === 'thirtieth' ? 30 : CLK_NTHS.indexOf(x[0]) + 1); };
const CLK_THE_NTH = new RegExp("(^|[\\s,;:])((?:on\\s+)?(?:(?:" + CLK_DAY.replace('days?\\b', 'day') + "),?\\s+)?(?:on\\s+)?the\\s+(\\d{1,2}(?:st|nd|rd|th)|(?:twenty|thirty)[\\s-]+(?:" + CLK_NTHS.slice(0, 9).join('|') + ')|' + CLK_NTHS.join('|') + '|thirtieth)(?![a-z\\d-])(?:\\s+of\\s+(?:the|this|next|every|each)\\s+month\\b|\\s+next\\s+month\\b)?)', 'gi');
const CLK_NTH_MORE = /^\s*(?:,\s*)?(?:and|or|to|through|thru|until|till|&|[-\u2013])\s*(?:the\s+)?\d{1,2}(?:st|nd|rd|th)\b/i;
const CLK_NTH_ENDS = new RegExp('^\\s*(?:$|[,.;:!?)]|\\u0002)|^\\s+(?:at|from|between|until|till|with|for|to|on|as|about|that|and|then|but|before|after|because|so|if|when|while|please|by|around|every|each|noon|midday|midnight|\\d|(?:in\\s+the\\s+|this\\s+)?(?:morning|afternoon|evening|night)\\b)', 'i');
const CLK_NTH_NOT = /(?:^|\s)(?:on|of|by|to|from|for|until|till|before|after|through|thru|and|or|since|about|is|are|was|were|be|been|than|as|at|in|with|within|past|over|under|between|not|except|either|both|versus|vs|which|that|this|like|via|per|starting|starts?|beginning|begins?|ending|ends?|effective|the|a|an|my|our|his|her|their|(?:who|what|it|that|he|she)['\u2019]s)$/i;
const CLK_NTH_DO = /^(?:choose|compare|combine|swap|trade|join|enter|label|delete|remove|discuss|solve|answer|repeat|attend|skip|keep|miss|open|close|move|change|cancel|confirm|check|see|plan|book|mark|save|hold|celebrate|visit|find|win|lose|beat|pass|fix|start|be|become|remember|forget|select|draw|return|share|pay|post|file|set|schedule|reserve|pick|get\s+off|sign|enjoy|replace|open|rent|stream|borrow|install|download)\b/i;
const CLK_NAMED_NTH = /\b(?:king|queen|pope|emperor|empress|prince|tsar|czar)\s+[\w'\u2019-]+$|^(?:read|watch|see|study|write|finish|buy|book|review|research|rent|stream|learn)\b.*\b(?:henry|louis|richard|edward|george|charles|james|william|john|philip|elizabeth|catherine|alexander|peter|paul|friday)$/i;
// With two days in the line ("RSVP tonight for the wedding on the 5th"), it's only the one the line is for (clkWhen).
function clkNth(s, o) {
  o = o || {}; s = String(s); if (!o.rem && /\b(?:tomorrow|next\s+week|in\s+\w+\s+(?:days?|weeks?))\b/i.test(s)) return null;
  const all = clkNths(s, o); if (!all.length) return null;
  const w = clkWhen(s, o); return !w ? all[0] : (w.win && all.find((x) => x.i >= w.win.i && x.i < w.win.to)) || null;
}
const CLK_SEEN = new Map();   // the same words are read several times over
function clkNths(s, o) {
  const id = [CLK_DAYS.today, !!o.rem, !!o.on, !!o.both, !!o.later, s].join('|'), seen = CLK_SEEN.get(id); if (seen) return seen;
  const all = []; if (CLK_SEEN.size > 60) CLK_SEEN.clear(); CLK_SEEN.set(id, all);
  for (const m of s.matchAll(CLK_THE_NTH)) {
    const n = clkNthOf(m[3]), i = m.index + m[1].length, before = s.slice(0, i), after = s.slice(i + m[2].length), word = !/\d/.test(m[3]), on = /^on\b|\bon\s+the/i.test(m[2]), next = /next\s+month$/i.test(m[2]), much = next || /month$/i.test(m[2]);
    const more = after.match(CLK_NTH_MORE); if (!(n >= 1 && n <= 31) || new RegExp('\\b' + CLK_MONS + '\\s*$', 'i').test(before) || (on && !o.rem && !o.on && !much && !(more && o.both) && !new RegExp('^on\\s+' + CLK_DAY.replace('days?\\b', 'day'), 'i').test(m[2]))) continue;
    const own = before.replace(/^\s*(?:please\s+)?(?:remind\s+me|(?:set\s+)?(?:an?\s+)?reminder)\b(?:\s+(?:to|that|about)\b)?[\s:,]*/i, '').replace(CLK_LEAD, '').replace(/[\s,]+$/, ''), lead = o.rem && /^\s*(?:(?:please\s+)?(?:remind\s+me|(?:set\s+)?(?:an?\s+)?reminder(?:\s+for)?)\b[\s:,]*)?$/i.test(before);
    if (more && !o.rem && !o.both) continue;
    const verb = /^\s+(?!(?:is|was|falls)\b)[a-z]/i.test(after) && (CLK_NOT_EVENT.test(after.trim()) || CLK_TELL.test(after.trim()) || CLK_JOB.test(after.trim()) || CLK_NTH_DO.test(after.trim()));
    if (!more && !CLK_NTH_ENDS.test(after) && !((lead || !own) && verb && !word)) continue;
    if (clkOthersFig(own) || (!own && /\babout\s*$/i.test(before)) || (/\bdue$/i.test(own) && CLK_TELL.test(own)) || /^due$/i.test(own)) continue;   // "tell Dana the party is on the 21st", "about the 21st"
    if (!on && word && n <= 3 && !lead && !/^\s*(?:$|[,.;!?]|(?:at|from)\s|\d)/i.test(after)) continue;   // "be the first to call", "the second that it rings"
    if (!lead && !on) {
      if (!own ? !/^\s*(?:[,:]|at\s)/i.test(after) && !verb && !(o.rem && !after.trim()) : CLK_NTH_NOT.test(before.trim()) || /\d(?:st|nd|rd|th),?$/i.test(own) || (/,\s*$/.test(before) && word)) continue;
      const verbs = own.replace(CLK_NOT_EVENT, '').replace(CLK_NTH_DO, '').trim(); if (own && verbs !== own && (!verbs || /^[a-z]+ing$/i.test(verbs))) continue;   // "Read the 3rd", "Finish reading the 3rd"
    }
    if (CLK_NAMED_NTH.test(own) || (/friday\s+the\s+(?:13th|thirteenth)$/i.test(m[2]) && /^(?:read|watch|see|rent|stream|buy|find|download)\b/i.test(own))) continue;
    const day = (x, skip) => { const t = CLK_DAYS.today; for (let k = skip ? 1 : 0; t && k < 14; k++) { const d = new Date(Date.UTC(+t.slice(0, 4), +t.slice(5, 7) - 1 + k, x, 12)), key = d.toISOString().slice(0, 10); if (d.getUTCDate() === x && key >= t) return key; } return null; };
    let key = day(n, next || o.later); if (!key) continue;
    if (more && /^\s*(?:,\s*)?(?:and|or|&)/i.test(more[0])) { const other = day(parseInt(more[0].match(/\d+/)[0], 10), o.later); if (other && other < key) key = other; }   // "the 1st and the 15th": the next one to come
    const every = !lead && m[2].match(/(?:every|each)\s+month$/i), one = new Date(key + 'T12:00:00Z').toLocaleDateString('en-US', { month: 'long', day: 'numeric', timeZone: 'UTC' });
    all.push({ i, text: m[2], key, one: one + (every ? ' ' + every[0] : ''), keep: !!more });
  }
  return all;
}
const clkNthDay = (s, o) => {
  const x = clkNth(s, o); if (!x) return s;
  const rest = s.slice(x.i + x.text.length), day = +x.key.slice(8), m = rest.match(/^,?\s*(?:(until|till?|til)|to|[-\u2013])\s*(\d{1,2})(?!\d)([:.]\d{2}|\s*[ap]\.?\s?m\b)?|^,?\s*(?:until|till?|to)\s+(?:noon|midday|midnight)\b/i);
  // "Dinner the 21st until 9": "January 21 until 9" would read as days, so it goes in as "on the 21st"
  const nth = m && !/month/i.test(x.text) && (!m[2] || m[1] || m[3] || +m[2] <= day);
  return s.slice(0, x.i) + (nth ? 'on the ' + day + (day % 10 === 1 && day !== 11 ? 'st' : day % 10 === 2 && day !== 12 ? 'nd' : day % 10 === 3 && day !== 13 ? 'rd' : 'th') : x.one) + rest;
};

// brief 0803: two days in one line. "Remind me tonight to RSVP for the wedding on the 5th" is for tonight; the 5th is the wedding's, and stays in the words.
// The line's own day comes straight after "remind me", or opens the line, or is said before "for", "about", "that", "to plan" and the like; the other comes after.
// Null when only one day is said. { win: null } when it can't tell, and then the line lands as it did before "the 21st" was read. win, lose: { i, to, text }.
const CLK_PART = '(?:morning|afternoon|evening|night)', CLK_AMT = '(?:an?|half\\s+an?|a\\s+(?:few|couple(?:\\s+of)?)|\\d+|' + CLK_NUM.slice(0, -2).replace('(?:\\d+|', '(?:') + ')';
const CLK_WHENS = new RegExp('\\b(?:' + [
  '(?:(?:on|this|next|every(?:\\s+other)?|each)\\s+)*(' + CLK_DAY.slice(0, -2) + ')\\b(?:\\s+' + CLK_PART + '\\b)?', '(?:the\\s+day\\s+after\\s+)?(today|tonight|tomorrow)\\b(?:\\s+' + CLK_PART + '\\b)?',
  '(this\\s+' + CLK_PART + '|(?:every|each)\\s+(?:single\\s+)?(?:morning|afternoon|evening|night|day|weekday|week|month|weekend)|(?:this|next)\\s+(?:week|weekend|month))\\b', '(in\\s+' + CLK_AMT + '\\s+(?:and\\s+a\\s+half\\s+)?(?:minutes?|mins?|hours?|hrs?|days?|weeks?|months?))\\b',
  '((?:on\\s+)?(?:the\\s+)?(?:' + CLK_MONS + '\\s+\\d{1,2}(?:st|nd|rd|th)?|\\d{1,2}(?:st|nd|rd|th)?\\s+(?:of\\s+)?' + CLK_MONS + '))(?![\\w:])', '(in\\s+the\\s+' + CLK_PART + ')\\b',
  '((?:at|by)\\s+(?:\\d{1,2}(?:[:.]\\d{2})?(?:\\s*[ap]\\.?\\s?m\\b)?|(?:one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve)(?![a-z])|noon\\b|midday\\b|midnight\\b)(?!\\s*(?:%|percent|degrees|mph)))', '((?:from\\s+)?\\d{1,2}(?:[:.]\\d{2})?\\s*(?:[ap]\\.?\\s?m\\b|(?:[ap]\\.?\\s?m\\b)?\\s*(?:to|until|till|[-\\u2013])\\s*(?:\\d{1,2}(?:[:.]\\d{2})?(?:\\s*[ap]\\.?\\s?m\\b)?|noon\\b|midday\\b|midnight\\b)))'].join('|') + ')(?![\'\\u2019]s\\b)', 'gi');
const CLK_LINKS = /\b(?:for|about|that|to|before|after|because|since|so|when|if|whether|regarding|until|till|of)\b/i;
// brief 1031: days that belong to something else in the line. "tomorrow's meeting": it's the line's day only when no other is said. "Ask Rob if Friday works" and "Tell Ann the
// party moved to Saturday" aren't for that day at all, unless a time comes with it.
const CLK_ANYDAY = '(?:(?:sun|mon|tues|wednes|thurs|fri|satur)day|today|tonight|tomorrow)';
const CLK_POSS = new RegExp('\\b((?:(?:next|this)\\s+)?(?:' + CLK_ANYDAY + '|week|weekend))[\'\\u2019]s(?=\\s+(?!(?:busy|free|good|fine|ok|okay|off|out|better|best|not|when|the|a|an|my|our|at)\\b)[a-z])', 'gi');
const clkPoss = (s) => [...String(s).matchAll(CLK_POSS)].map((m) => ({ i: m.index, to: m.index + m[0].length, text: m[0] }));
const CLK_IFDAY = new RegExp('(\\b(?:if|whether)\\s+)((?:on\\s+)?' + CLK_ANYDAY + '(?:\\s+' + CLK_PART + ')?(?:\\s+(?:or|and)\\s+' + CLK_ANYDAY + ')*)(?=\\s+(?:is|was|works?|suits?|would|will|can|could|might|may|sounds?|looks?|seems?|still|isn|doesn)\\b)', 'gi');
const CLK_TOLD = /(?:\b(?:moved|changed|pushed|switched|rescheduled|postponed|shifted|bumped)(?:\s+back)?\s+to|\b(?:is|are|was|were|starts?|begins?|ends?|opens?|closes?|leaves|arrives|lands)|\bit['\u2019]s)\s+$/i;
function clkFacts(s) {
  s = String(s); const out = [...s.matchAll(CLK_IFDAY)].map((m) => ({ i: m.index + m[1].length, to: m.index + m[0].length, text: m[2] }));
  if (/^(?:tell|let|text|message|e-?mail|ask|call|phone|write|remind)\b/i.test(s.replace(/^\s*(?:please\s+)?(?:remind\s+me|(?:set\s+)?(?:an?\s+)?reminder)\b(?:\s+(?:to|for))?\s*/i, '').replace(CLK_LEAD, ''))) for (const m of s.matchAll(new RegExp('\\b(?:on\\s+)?' + CLK_ANYDAY + '\\b(?:\\s+' + CLK_PART + '\\b)?(?![\'\\u2019]s)', 'gi')))
    if (CLK_TOLD.test(s.slice(0, m.index)) && !/\d|\b(?:noon|midday|midnight)\b/i.test(s.slice(m.index + m[0].length)) && !out.some((x) => m.index < x.to && m.index + m[0].length > x.i)) out.push({ i: m.index, to: m.index + m[0].length, text: m[0] });
  return out;
}
function clkWhen(s, o) {
  o = o || {}; s = String(s); const nths = clkNths(s, { ...o, on: true, both: true }), poss = clkPoss(s), facts = clkFacts(s);
  const k = [...s.matchAll(CLK_WHENS)].map((m) => ({ i: m.index, to: m.index + m[0].length, wd: m[1], rel: m[2], off: !!(m[3] && !/^(?:this\s+(?:morning|afternoon|evening|night)|next\s+week)$/i.test(m[3]) && !(o.rem && /^(?:this|next)\s+weekend$/i.test(m[3]))) || (!!m[4] && /week|month/i.test(m[4]) && /month/i.test(m[4]) && !o.rem) || /^(?:every|each)\b/i.test(m[0]) && !m[1], kind: m[6] ? 'part' : m[7] ? 'at' : m[8] ? 'span' : 'day' })).filter((x) => !nths.some((n) => x.i < n.i + n.text.length && x.to > n.i) && !facts.some((n) => x.i < n.to && x.to > n.i));
  const all = [...k, ...nths.map((n) => ({ i: n.i, to: n.i + n.text.length, key: n.key, kind: 'day' }))].sort((a, b) => a.i - b.i); if (all.filter((x) => x.kind === 'day').length + (o.rem || poss.length || all.some((x) => x.kind === 'part') ? 1 : 0) < 2) return null;
  // words side by side are one time: "Friday the 29th at 9", "the 21st in the evening", "the 1st and the 15th". Not "the 21st tonight".
  const g = []; const far = (a, b) => { const r = a.rel ? a : b, n = a.rel ? b : a; return r.rel && n.key && n.key !== clkKeyPlus(CLK_DAYS.today, /tomorrow/i.test(r.rel) ? 1 : 0); };
  for (const x of all) { const p = g[g.length - 1], gap = p && s.slice(p.to, x.i); if (p && /^[\s,]*(?:(?:and|or|to|through|thru|until|till|&|[-\u2013])\s*)?(?:on\s+|at\s+|from\s+|the\s+)?$/i.test(gap) && !p.of.some((y) => y.kind === 'day' && x.kind === 'day' && far(y, x))) { p.to = x.to; p.of.push(x); } else g.push({ i: x.i, to: x.to, of: [x] }); }
  const head = (x) => s.slice(0, x.i).replace(/\bon\s*$/i, ''), told = (x) => /^\s*(?:please\s+)?(?:remind\s+me|(?:set\s+)?(?:an?\s+)?reminder(?:\s+for)?)\b[\s:,]*$/i.test(head(x));
  const next = (x) => s.slice(x.to).replace(/^[\s,]+/, ''), opens = (x) => !head(x).trim() && (/^\s*,/.test(s.slice(x.to)) || CLK_NOT_EVENT.test(next(x)) || CLK_TELL.test(next(x)) || CLK_JOB.test(next(x)) || CLK_NTH_DO.test(next(x)));
  // a time, or "in the morning", counts as another day only when it's the reminder's own: "at 3 to move the appointment on the 21st"
  const real = g.filter((x, n) => x.of.some((y) => y.kind === 'day') || (g[n + 1] && (told(x) || opens(x) || CLK_LINKS.test(s.slice(x.to, g[n + 1].i))) && x.of.some((y) => y.kind === 'part' || (y.kind === 'at' && o.rem))));
  // "in 20 minutes to stir the soup tonight" is one day said twice
  const now = (x) => x.of.filter((y) => y.kind === 'day').every((y) => /^(?:today|tonight|this\s|in\s.*(?:min|hour|hr))/i.test(s.slice(y.i, y.to))) && x.of.some((y) => y.kind === 'day');
  while (real.length > 1 && now(real[0]) && now(real[1]) && !/\b(?:for|about|before|after|until|till|by|that)\s*$/i.test(s.slice(0, real[1].i))) real.splice(1, 1);
  // "Prepare tonight for tomorrow's meeting", "Buy ice today for Saturday's party": the other day is somebody's, so there's no doubt
  const cutP = (x) => ({ i: x.i, to: x.to, text: s.slice(x.i, x.to) });
  if (real.length === 1 && poss.length) { const a = real[0]; return !a.of.some((y) => y.kind === 'day') || a.of.some((y) => y.off) ? null : { win: { ...cutP(a), first: s.slice(a.of[0].i, a.of[0].to) }, lose: poss }; }
  if (real.length < 2) return null;
  const own = (x) => head(x).replace(/^\s*(?:please\s+)?(?:remind\s+me|(?:set\s+)?(?:an?\s+)?reminder)\b(?:\s+(?:to|that|about))?\s*/i, '').replace(CLK_LEAD, ''), a = real[0];
  // "in a week", "this weekend", "every morning": the app doesn't read those as a day here. And only a time or "in the morning" in front ("at 3 to call Rob on Friday"): the day after it may well be the reminder's, so it lands as it did
  const win = !a.of.some((y) => y.kind === 'day') || a.of.some((y) => y.off) ? null : told(a) || opens(a) || (!/\b(?:for|about|that|before|after|because|when|if)\b/i.test(own(a)) && CLK_LINKS.test(s.slice(a.to, real[1].i))) ? a : null;
  // in a task or an appointment, a time said once is still its time: "Prep the slides Tuesday for the meeting Wednesday at 10"
  const bare = !o.rem && win && !win.of.some((y) => y.kind !== 'day'), cut = (x) => { const d = bare && x !== win ? x.of.filter((y) => y.kind === 'day') : [], i = d.length ? d[0].i : x.i, to = d.length ? d[d.length - 1].to : x.to; return { i, to, text: s.slice(i, to) }; }; return { win: win && { ...cut(win), first: s.slice(win.of[0].i, win.of[0].to) }, lose: win ? [...real.slice(1).map(cut), ...poss].sort((x, y) => x.i - y.i) : [] };
}
const clkKeyPlus = (key, n) => { const d = new Date(key + 'T12:00:00Z'); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
// The other day goes aside as \u0002q\u0002, so nothing reads it, and vaPutBack puts it back in the words.
const clkHoldDays = (s, held, o) => { const w = clkWhen(s, o), out = [...(w && w.win ? w.lose : []), ...clkFacts(s)].sort((x, y) => x.i - y.i); if (held.length + out.length > 10) return s; for (const x of out.reverse()) { held.push(x.text); s = s.slice(0, x.i) + '\u0002' + 'qrstuvwxyz'[held.length - 1] + '\u0002' + s.slice(x.to); } return s; };
const clkYear = (d) => { const y = CLK_DAYS.years[String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0')]; if (y) d.setFullYear(y); return d; };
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
// brief 1527: "Yoga Tuesdays at 7am" repeats. "Cancel Mondays at 6", "Dinner at Fridays at 7" and "Watch Sundays game at 1" only mention a day, so they're left as they were: twelve wrong entries are
// worse than one. A line repeats only when what's straight before the day is the thing itself, a time, a "with" or nothing is straight after it, and nothing in the line changes, asks about or ends it.
const CLK_PD = '(?:sun|mon|tues|wednes|thurs|fri|satur)days', CLK_PDS = '(?:' + CLK_PD + '\\s*(?:to|through|thru|until|till|[-\u2013])\\s*' + CLK_PD + '|' + CLK_PD + '(?:(?:\\s*,\\s*(?:and\\s+)?|\\s+and\\s+|\\s*&\\s*|\\s+)(?:on\\s+)?' + CLK_PD.slice(0, -1) + 's?\\b)*|weekdays|weekends)\\b(?![\'\u2019])';
const CLK_PD_NOT = new RegExp('\\b(?:no|not|never|only|just|cannot|can|could|would|should|may|might|(?:ca|do|does|did|wo|is|are)nt|if|whether|that|because|unless|except|instead|or|versus|vs|than|when|while|why|which|how|what|who|about|re|regarding|until|till|til|starting|beginning|ending|ends|during|this|next|last|past|today|tonight|tomorrow' +
  '|cancel\\w*|skip\\w*|stop(?!\\s+(?:by|at|in)\\b)\\w*|quit\\w*|drop\\w*|chang(?:e(?!\\s+(?:the|my|our)\\s+(?:sheets|bed|bedding|towels|oil|filters?|litter|water|bandage|diapers?)\\b)|es|ed|ing)|switch\\w*|re-?schedul\\w*|swap\\w*|shut\\w*|mov(?:es?|ed|ing)|postpon\\w*|delay\\w*|shift(?:ed|ing)|replac\\w*|remov\\w*|delet\\w*|paus\\w*|miss(?:ed|es|ing)?|avoid\\w*|trad(?:e|es|ed|ing)|resum\\w*|end(?:ed|ing)|(?:give|gave|giving|given)\\s+up|cut(?:ting)?\\s+(?:back|down|out)|rather|prefer\\w*|instead' +
  '|tell\\w*|told|ask\\w*|let(?:ting)?|lets|knows?|knew|explain\\w*|inform\\w*|mention\\w*|see\\s+if|find\\s+out|figure\\s+out|make\\s+sure|sign(?:ed|ing)?[\\s-]+up|regist\\w*|enrol\\w*|apply|applied|think\\w*|thought|decid\\w*|vote|remember|forget|cover(?:s|ed|ing)?|said|says|suggest\\w*|recommend\\w*|request\\w*|negotiat\\w*' +
  '|closed|open(?!\\s+(?:the|my|our|up)\\b)|opens|closes|was|were|been|hates?|loves?|likes?|busy|free|off|away|available|unavailable|full|works|does|openings?|suits?|better|best|easier|worse|he|she|they|it|you|(?:he|she|it|they|that|there|here|what|who|you)[\'\u2019]\\w+|\\w+[\'\u2019]s\\s+(?:out|home|here|gone|back|around))\\b|\\b\\w+n[\'\u2019]t\\b|\\?' +
  '|\\bfor\\s+(?:(?:the\\s+(?:next\\s+)?)?(?:\\d+|an?|one|two|three|four|five|six|seven|eight|ten|twelve|few|couple\\s+of|a\\s+(?:few|couple\\s+of))\\s+)(?:more\\s+)?(?:weeks?|months?|days|years?|while)\\b|\\bin\\s+(?:the\\s+)?(?:spring|summer|fall|autumn|winter|new\\s+year)\\b|\\b(?:in|from|through|thru|to|by|after|before|of|end(?:s|ing)?|start(?:s|ing)?|and)\\s+' + CLK_MONS + '(?![a-z])|\\b' + CLK_MONS + '\\s+\\d|\\b\\d{1,2}(?:st|nd|rd|th)\\b|\\b(?:sun|mon|tues|wednes|thurs|fri|satur)day\\b|\\bweekend\\b', 'i');
// straight before the day: a small word, a name it belongs to ("Black Fridays"), or a verb that takes the day itself ("discuss Fridays")
const CLK_PD_PREV = /(?:^|[\s,])(?:at|for|to|about|of|with|from|by|than|as|like|into|onto|before|after|until|till|between|through|over|the|a|an|my|our|your|his|her|their|these|those|some|any|all|most|both|first|second|third|fourth|last|other|alternate|extra|more|fewer|less|few|several|two|three|four|five|many|half|and|&|plus|happy|blue|tgif?|ruby|black|cyber|good|holy|ash|super|manic|stormy|easter|lazy|crazy|freaky|sunny|rainy|gloomy|long|quiet|do|doing|does|did|discuss(?:ing|es)?|plan(?:s|ned|ning)?|pick(?:ing)?|choos(?:e|ing)|consider(?:ing)?|tak(?:e|es|ing)|try(?:ing)?|want(?:s|ing)?|needs?|keep(?:s|ing)?|get(?:s|ting)?|have|has|having|had|mak(?:e|es|ing)|add(?:s|ing)?|confirm(?:s|ing)?|check(?:ing)?|review(?:ing)?|fill(?:ing)?|offer(?:s|ing)?|close|closing|cut|cutting|block(?:ing)?|book(?:ing)?|use|using|shar(?:e|ing)|split(?:ting)?|claim(?:ing)?|reserv(?:e|ing)|own|enjoy(?:s|ing)?|dread(?:s|ing)?|say|saying|start|end|ends|announc(?:e|ing)|always|usually|mostly|even|\S+\s+working|interview(?:ing)?|watch(?:ing)?|called|named|summer|late)$/i;
const CLK_PD_ON = /\b(?:agree[ds]?|settle[ds]?|focus(?:ed|ing)?|insist(?:s|ing)?|depend(?:s|ing)?|rely(?:ing)?|count(?:ing)?|bank(?:ing)?|pass|based|hold|talk(?:ing)?|notes?|info|information|details?|feedback|thoughts|input|update|updates|double\s+up|catch\s+up)$/i;
const CLK_PD_TIME = '(?:(?:at|from|around|by)\\s+)?(?:\\d{1,2}(?:[:.]\\d{2})?(?:\\s*[ap]\\.?\\s?m\\b\\.?\u0001?|\\s*o[\'\u2019]?\\s?clock)?(?![\\d:])|noon\\b|midday\\b|midnight\\b|half\\s+past\\s+\\w+|(?:a\\s+)?quarter\\s+(?:past|to|after|of)\\s+\\w+|' + CLK_HW + '\\b(?:[\\s-]+(?:thirty|fifteen|forty[\\s-]five)\\b)?)';
const CLK_PD_NEXT = new RegExp('^\\s*(?:[.!]*\\s*$|,?\\s*(?:at|from|around|by)\\s+(?=\\d|noon|midday|midnight|half\\s|(?:a\\s+)?quarter\\s|' + CLK_HW + '\\b)|\\d{1,2}(?:[:.]\\d{2}|\\s*[ap]\\.?\\s?m\\b|\\s*(?:to|until|till|[-\u2013])\\s*\\d|\\s*o[\'\u2019]?\\s?clock|\\s*[.!]*\\s*$)|(?:in\\s+the\\s+)?(?:mornings?|afternoons?|evenings?|nights?)\\b(?=\\s*(?:$|at\\b|from\\b|with\\b))|with\\s+(?!morrie\\b)|for\\s+(?:an?\\s+hour|half\\s+an\\s+hour|\\d+\\s*(?:min|h)|(?:one|two|three)\\s+hours?|(?:ten|fifteen|twenty|thirty|forty|ninety)\\S*\\s+min)|(?:before|after)\\s+(?:work|school|class|church|breakfast|lunch|dinner|supper|practice)\\b|on\\s+(?:zoom|the)\\b|(?:at|in)\\s+(?:the|my|our|room)\\b)', 'i');
const CLK_SPAN_AMT = '(?:(?:the|an?|one)\\s+(?:day|morning|night|evening|week|month)|(?:half\\s+an?|an?|\\d{1,3}|one|two|three|four|five|six|seven|eight|nine|ten|fifteen|twenty|thirty|forty(?:[\\s-]five)?|a\\s+couple\\s+of)\\s+(?:minutes?|mins?|hours?|hrs?|days?|nights?|weeks?|months?)(?:\\s+and\\s+a\\s+half)?)';
const CLK_AT_LAST = '(?:(?:(?:on|next|this)\\s+)?(?:' + CLK_DAY.slice(0, -2) + '|today|tonight|tomorrow|(?:the\\s+)?\\d{1,2}(?:st|nd|rd|th)|' + CLK_MONS + '\\s+\\d{1,2}(?:st|nd|rd|th)?)|(?:at|from)\\s+(?:noon|midday|midnight|\\d{1,2}(?:[:.]\\d{2})?(?:\\s*[ap]\\.?\\s?m\\b\\.?|\\s*o[\'\u2019]?\\s?clock)?))(?![\\w:])(?![\'\u2019]s)';
const CLK_TURN = new RegExp('^\\s*(' + CLK_SPAN_AMT + '\\s+(?:before|after)\\s+(?!tomorrow\\b)(?:\\S+\\s+){0,8}?' + CLK_AT_LAST + '(?:\\s+' + CLK_AT_LAST + ')*)(?:\\s*,)?\\s+(?:to\\s+)?(?!(?:to|for|with|at|on|in|from|and|or|is|are|was|before|after|until|till|every|each|we|i|he|she|they|there|the|my|our|a|an)\\b)([a-z][\\w\'\u2019-]*\\s+\\S.*)$', 'i');
// brief 1527: "Two weeks before the wedding on March 6 call the florist" is "Call the florist two weeks before the wedding on March 6"
const CLK_HOL = '(?:(?:the\\s+)?(?:christmas(?:\\s+(?:day|eve))?|new\\s+year[\'\u2019]?s?(?:\\s+(?:day|eve))?|valentine[\'\u2019]?s?(?:\\s+day)?|halloween|thanksgiving(?:\\s+day)?|independence\\s+day|(?:fourth|4th)\\s+of\\s+july))(?![\'\u2019\\w])', CLK_MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
// brief 1701: a holiday with a sure date in the US, as the next one to come: "December 25". null for a day that isn't known
function clkHoliday(name, key) {
  const t = CLK_DAYS.today, n = name.toLowerCase(); if (!t) return null; const y = +t.slice(0, 4), two = (x) => String(x).padStart(2, '0');
  const thu = (yr) => '11-' + two(1 + (4 - new Date(Date.UTC(yr, 10, 1)).getUTCDay() + 7) % 7 + 21), md = /christmas\s+eve/.test(n) ? '12-24' : /christmas/.test(n) ? '12-25' : /new\s+year.*eve/.test(n) ? '12-31' : /new\s+year/.test(n) ? '01-01' : /valentine/.test(n) ? '02-14' : /halloween/.test(n) ? '10-31' : /july|independence/.test(n) ? '07-04' : y + '-' + thu(y) >= t ? thu(y) : thu(y + 1);
  return key ? (y + '-' + md >= t ? y : y + 1) + '-' + md : CLK_MONTHS[+md.slice(0, 2) - 1] + ' ' + +md.slice(3);
}
// "a week before Christmas": the holiday as its date, for the sum, and its name to put back in the words. Not "before Christmas break", which has no sure day
function clkHolBefore(s) {
  const m = String(s).match(new RegExp('\\b(before|after)\\s+(' + CLK_HOL + ')(?!\\s+(?:part(?:y|ies)|break|vacation|holidays?|concert|play|show|cards?|presents?|gifts?|tree|shopping|parade|pageant|sales?|trip|program|costumes?|candy|weekend|week|season|eve|market|lights|cookies|music|movie|dinner|lunch|breakfast|brunch|morning|night|service|mass|traffic)\\b)', 'i')), md = m && clkHoliday(m[2]);
  if (!md || /\b(?:read|watch|see|play|sing)\b.*\bthe\s+night\s+before\s+christmas\b/i.test(s) || new RegExp('\\b(?:' + CLK_DAY + '|(?:today|tonight|tomorrow)\\b|' + CLK_MONS + '\\s+\\d)', 'i').test(s.slice(0, m.index) + s.slice(m.index + m[0].length))) return null;   // "Read The Night Before Christmas on Friday"
  if (/^after$/i.test(m[1])) {   // "a week after Thanksgiving", said that weekend: this year's, which the date can't say, so it's left as it was
    const q = s.slice(0, m.index).match(new RegExp('(' + CLK_SPAN_AMT + ')\\s*$', 'i')), w = q && q[1].toLowerCase(), k = clkHoliday(m[2], true), N = ['', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten'], f = w && w.split(/\s+/)[0], n = !w ? 0 : /^a\s+couple/.test(w) ? 2 : +f || Math.max(1, N.indexOf(f)), last = new Date(k + 'T12:00:00Z'); last.setUTCFullYear(last.getUTCFullYear() - 1); last.setUTCDate(last.getUTCDate() + 6 * /thanks/i.test(m[2]) + n * (/week/.test(w) ? 7 : /month/.test(w) ? 31 : 1));
    if (last.toISOString().slice(0, 10) >= CLK_DAYS.today) return null;
  }
  let out = s.slice(0, m.index) + m[1] + ' ' + md + s.slice(m.index + m[0].length);
  // "Buy ham the day before Christmas at 5": Christmas has no time, so the 5 is for the ham
  const tm = out.match(new RegExp('^(.*\\S)\\s+(' + CLK_SPAN_AMT + '\\s+(?:before|after)\\s+' + md + ')\\s+(at\\s+' + CLK_PD_TIME + ')(?=\\s|$)(.*)$', 'i')); if (tm && !/^\S+\s+(?:min|h)/i.test(tm[2])) out = tm[1] + ' ' + tm[3] + ' ' + tm[2] + tm[4];
  else { const op = out.match(new RegExp('^(\\s*' + CLK_SPAN_AMT + '\\s+(?:before|after)\\s+' + md + ')\\s+(at\\s+' + CLK_PD_TIME + ')[\\s,]+(.*\\S)\\s*$', 'i')); if (op) out = op[1] + ' ' + op[3] + ' ' + op[2]; }
  return md ? { s: out, md, name: m[2], back: (x) => x.replace(md, m[2]) } : null;
}
// "the first Monday of the month", "the last Friday of June" and "on Christmas": { i, len, md: 'February 1', key }, on the next one to come, or null. o.gone: today's has passed
function clkNamedDay(s, o = {}) {
  s = String(s); const t = CLK_DAYS.today; if (!t) return null; let at = null, len = 0, md = null, key = null;
  const ORD = new RegExp('(?:\\b(?:on|every|each)\\s+)?(?:\\bthe\\s+|\\bevery\\s+)?\\b(first|1st|second|2nd|third|3rd|fourth|4th|last)\\s+(' + CLK_DAY.slice(0, -2) + ')\\s+(?:of|in)\\s+(?:(the|this|next|each|every)\\s+month|(' + CLK_MONS + '))(?![a-z\'\u2019])', 'i'), m = s.match(ORD);
  if (m && /^\s*,?\s*(?:is|are|was|were|will|isn['\u2019]t|falls|works|or|and)\b/i.test(s.slice(m.index + m[0].length))) return null;   // "The last Friday of the month is payday"
  const before = (i) => !/\b(?:before|after|until|till|by|about|since|from|for|discuss|and|or|plan|between)\s*$/i.test(s.slice(0, i));
  if (m && before(m.index)) {
    const k = ['fi', '1s', 'se', '2n', 'th', '3r', 'fo', '4t'].indexOf(m[1].slice(0, 2).toLowerCase()) >> 1, d = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'].indexOf(m[2].slice(0, 3).toLowerCase()), two = (x) => String(x).padStart(2, '0'), y0 = +t.slice(0, 4), m0 = +t.slice(5, 7) - 1;
    const on = (y, mo) => { const u = new Date(Date.UTC(y, mo, 1)), n = new Date(Date.UTC(y, mo + 1, 0)); if (/last/i.test(m[1])) n.setUTCDate(n.getUTCDate() - (n.getUTCDay() - d + 7) % 7); else { n.setTime(u.getTime()); n.setUTCDate(1 + (d - u.getUTCDay() + 7) % 7 + 7 * k); } return n.getUTCFullYear() + '-' + two(n.getUTCMonth() + 1) + '-' + two(n.getUTCDate()); };
    const mon = m[4] ? CLK_MON3.indexOf(m[4].slice(0, 3).toLowerCase()) : -1, late = (x) => x < t || x === t && o.gone, list = m[4] ? [on(y0, mon), on(y0 + 1, mon)] : /next/i.test(m[3]) ? [on(y0, m0 + 1)] : /this/i.test(m[3]) ? [on(y0, m0)] : [on(y0, m0), on(y0, m0 + 1)], x = list.find((z) => !late(z));
    if (x) { at = m.index; len = m[0].length; md = CLK_MONTHS[+x.slice(5, 7) - 1] + ' ' + +x.slice(8); key = x; }
  }
  if (!md) { const h = s.match(new RegExp('\\bon\\s+(' + CLK_HOL + ')(?=\\s*(?:$|[,.!;]|(?:at|from|with|to|for|in|and|then)\\b))', 'i')); if (h && before(h.index)) { md = clkHoliday(h[1]); at = h.index; len = h[0].length; key = clkHoliday(h[1], true); } }
  return md ? { i: at, len, md, key } : null;
}
// as "on February 1", which every rule already reads: one entry. o.stay: leave it where it was said
function clkNamed(s, o = {}) {
  s = String(s); const nd = clkNamedDay(s, o); if (!nd) return s; const at = nd.i, len = nd.len, md = nd.md; if (o.stay) return s.slice(0, at) + 'on ' + md + s.slice(at + len);
  const a = s.slice(0, at), b = s.slice(at + len);
  if (!(a + b).replace(/^\s*(?:add|schedule|put|book)\b|[\s.,!?]/gi, '')) return s; if (a.replace(/^\s*(?:add|schedule|put|book)\b/i, '').trim() || !b.trim()) return a + 'on ' + md + b;
  // it opened the line: "First Monday of the month at 10 book club" is "Book club at 10 on February 1"
  const r = b.match(new RegExp('^\\s*,?\\s*((?:(?:at|from)\\s+)?' + CLK_PD_TIME + '(?:\\s*(?:to|until|till|[-\u2013])\\s*' + CLK_PD_TIME + ')?)\\s+([a-z].*)$', 'i')), what = (r ? r[2] : b.replace(/^[\s,]+/, '')).replace(/[\s.!]+$/, '').replace(/^to\s+/i, '');
  return a + what[0].toUpperCase() + what.slice(1) + (r ? ' ' + r[1] : '') + ' on ' + md;
}
// brief 2016: "on 12/24", "by 2/1", "for 2/14": the month first, as in the US. "1/2 cup", "for 1/2 an hour" and "24/7" are words
const CLK_SLASH = /\b(on|by|for)(\s+)(0?[1-9]|1[0-2])\/(0?[1-9]|[12]\d|3[01])(?:\/(20\d{2}|\d{2}))?(?![\d\/]|\.\d|\s*(?:st|nd|rd|th)\b)/gi;
const CLK_PART_OF = /^[\s-]*(?:an?|of|off|price|hours?|hrs?|minutes?|cups?|miles?|inch(?:es)?|feet|foot|yards?|pounds?|lbs?|ounces?|oz|teaspoons?|tablespoons?|tsp|tbsp|pints?|quarts?|gallons?|acres?|days?|pages?|full|dozen|size|scale|share|marathon|tank|pay|credits?|mark|way|time)\b/i;
// brief 0343: "from 6/7 to 6/14" is June 7 to June 14. "1/2 to 3/4 of a cup" and "on 1/2 to 2/3" stay words
const CLK_SLASH_TO = /(^|\s)(from\s+)?(0?[1-9]|1[0-2])\/(0?[1-9]|[12]\d|3[01])\s*(to|through|thru|until|till|[-\u2013])\s*(0?[1-9]|1[0-2])\/(0?[1-9]|[12]\d|3[01])(?![\d\/]|\.\d)/gi;
// brief 0621: "Conference 2/3 to 2/5": both could be parts of something, but what's before them has a first day and a last
const CLK_AWAY = /\b(?:conference|convention|vacation|holidays?|trip|camp(?:ing)?|retreat|visit(?:ing)?|festival|tournament|workshop|training|course|cruise|hotel|airbnb|stay(?:ing)?|jury\s+duty|out\s+of\s+town|away|spring\s+break)(?:\s+(?:in|at|with|to|for)\s+\S+(?:\s+\S+)?|\s+is)?\s*$/i;
const clkSlashTo = (s) => String(s).replace(CLK_SLASH_TO, (m, a, f, m1, d1, to, m2, d2, i, all) => {
  const D = [31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31], part = /^(?:1\/[2-9]|2\/[35]|3\/[458]|[57]\/8)$/; if (+d1 > D[m1 - 1] || +d2 > D[m2 - 1] || CLK_PART_OF.test(all.slice(i + m.length)) || (part.test(+m1 + '/' + +d1) && part.test(+m2 + '/' + +d2) && !CLK_AWAY.test(all.slice(0, i)))) return m;
  if (+m2 * 40 + +d2 <= +m1 * 40 + +d1 && !(+m1 >= 10 && +m2 <= 3)) return m;
  return a + (f || '') + CLK_MONTHS[m1 - 1] + ' ' + +d1 + ' ' + (/[a-z]/i.test(to) ? to : 'to') + ' ' + CLK_MONTHS[m2 - 1] + ' ' + +d2; });
const clkSlash = (s) => clkSlashTo(s).replace(CLK_SLASH, (m, p, sp, mo, d, y, i, all) => {
  const after = all.slice(i + m.length); if (+d > [31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][mo - 1]) return m;
  if (!y && /^(?:1\/[2-9]|2\/[35]|3\/[458]|[57]\/8)$/.test(+mo + '/' + +d) && CLK_PART_OF.test(after)) return m;
  if (+mo === 9 && +d === 11 && !y && /\b(?:books?|movies?|films?|documentary|reports?|essays?|papers?|articles?|episodes?|podcasts?|exhibit|museum|memorial|talk|speech|lesson|read|watch|write|study)\b/i.test(all.slice(0, i))) return m;
  if (/^for$/i.test(p) && !/^\s*(?:$|[,.;!?]|(?:at|from|with|to|and|in)\b)/i.test(after)) return m;
  return p + sp + CLK_MONTHS[mo - 1] + ' ' + +d + (y ? ' ' + (y.length === 2 ? '20' + y : y) : '');
});
// brief 0621: a title said aloud starts with a capital and drops a leading "a", "an" or "the". "iPhone" and "eBay" keep
// their small letter. A name that starts with one keeps it, told by its capitals: "The Lion King", "A Christmas Carol".
const CLK_NAME_NOT = new RegExp('^(?:' + CLK_DAY + '|' + CLK_MONS + '$|[^a-z]*$|christmas|thanksgiving|halloween|easter|new$|year|valentine)', 'i'), CLK_NAME_IN = /^(?:of|in|on|and|the|a|an|to|for|with|at|from|by|&)$/;
function clkIsName(art, rest) {
  const w = rest.split(/\s+/), run = []; for (const x of w) { if (!/^["'\u201c(]?[A-Z\d]/.test(x) && !CLK_NAME_IN.test(x)) break; run.push(x); }
  const next = w[run.length]; if (!run.length || CLK_NAME_IN.test(run[0]) || (next && !CLK_NAME_IN.test(run[run.length - 1]))) return false;   // "The Toyota service": the service is a thing
  if (/^a/i.test(art) && !(run[1] && (/^["'\u201c(]?[A-Z]/.test(run[1]) || (/^(?:in|of|to|the)$/.test(run[1]) && /^[A-Z]/.test(run[2] || ''))))) return false;   // "A Zoom with Ann"
  return run.some((x) => /[a-z]/.test(x) && !CLK_NAME_IN.test(x) && !CLK_NAME_NOT.test(x));
}
// "A few errands", "An hour before the game", "The end of the party" don't read without it
const CLK_ART_KEEP = /^(?:(?:and|or|&|\/)(?:\s|$)|(?:few|lot|couple|bit)\b|little\s+(?:bit|more|time|while)\b|(?:half\s+)?(?:minute|hour|day|night|morning|afternoon|evening|week|weekend|month|year)\s+(?:before|after|of)\b|(?:first|last|end|start|middle|rest)\s+of\b)/i;
function clkName(s) {
  let x = String(s || '').trim(); const m = x.match(/^(an?|the)\s+(?=\S)/i), rest = m ? x.slice(m[0].length) : '';
  if (m && /[a-z\d]/i.test(rest) && !CLK_ART_KEEP.test(rest) && !clkIsName(m[1], rest)) x = rest;
  return /^[a-z]+[A-Z]/.test(x) ? x : x.slice(0, 1).toUpperCase() + x.slice(1);
}
// "every night at 9" is 9pm, and "every morning at 7" is 7am: the am or pm is written on the time
const CLK_EVERY = /\b(?:every|each)\s+(?:single\s+)?((?:week\s?day|(?:sun|mon|tues|wednes|thurs|fri|satur)day)\s+|week(?=night))?(morning|afternoon|evening|night)(?![a-z'\u2019])/i;
const CLK_NUMS = ['', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten', 'eleven', 'twelve'];
function clkEvery(s) {
  s = String(s); const m = s.match(CLK_EVERY); if (!m || /\d\s*[ap]\.?\s?m\b|\b(?:noon|midday|midnight)\b/i.test(s)) return s;
  { const q = s.slice(m.index + m[0].length).match(new RegExp('^(\\s*,?\\s+(?:at|from|around|by)\\s+)(half\\s+past|(?:a\\s+)?quarter\\s+(past|after|to|till?|of))\\s+(' + CLK_HW + '|\\d{1,2})', 'i'));   // "every night at half past nine"
    if (q) { let h = +q[4] || CLK_NUMS.indexOf(q[4].toLowerCase()); const mi = /^half/i.test(q[2]) ? '30' : /past|after/i.test(q[3]) ? '15' : '45'; if (mi === '45') h = h === 1 ? 12 : h - 1; const i = m.index + m[0].length; return h >= 1 && h <= 12 ? clkEvery(s.slice(0, i) + q[1] + h + ':' + mi + s.slice(i + q[0].length)) : s; } }
  const at = m.index + m[0].length, T = s.slice(at).match(new RegExp('^(\\s*,?\\s+(?:at|from|around|by)\\s+)(\\d{1,2}|' + CLK_HW + ')((?:[:.]\\d{2}|[\\s-]+(?:thirty|fifteen|forty[\\s-]five)\\b)?)(?![\\d:])', 'i')); if (!T) {   // "Every night lock the doors at 10": the one time in the line
    const all = [...s.matchAll(new RegExp('\\b(?:at|from|around|by)\\s+(?:half\\s+past\\s+|(?:a\\s+)?quarter\\s+(?:past|after|to|till?|of)\\s+)?(\\d{1,2}|' + CLK_HW + ')((?:[:.]\\d{2}|[\\s-]+(?:thirty|fifteen|forty[\\s-]five)\\b)?)(?![\\d:])', 'gi'))]; if (all.length !== 1 || all[0].index > m.index && all[0].index < at) return s;
    const x = all[0], e = x.index + x[0].length, y = clkEvery('every ' + m[2] + ' ' + x[0]); return y === 'every ' + m[2] + ' ' + x[0] ? s : s.slice(0, x.index) + y.slice(('every ' + m[2] + ' ').length) + s.slice(e); }
  const h = +T[2] || CLK_NUMS.indexOf(T[2].toLowerCase()), p = m[2].toLowerCase(); if (!(h >= 1 && h <= 12)) return s;
  if (h === 12) return p === 'night' && !T[3] ? s.slice(0, at) + T[1] + 'midnight' + s.slice(at + T[0].length) : s;
  const ap = p === 'morning' ? 'am' : p === 'afternoon' ? (h <= 6 ? 'pm' : '') : h >= 4 ? 'pm' : p === 'night' ? 'am' : ''; return ap ? s.slice(0, at) + T[1] + h + (/thirty/i.test(T[3]) ? ':30' : /fifteen/i.test(T[3]) ? ':15' : /five/i.test(T[3]) ? ':45' : T[3]) + ap + s.slice(at + T[0].length) : s;
}
// "Gym Monday, Wednesday and Friday at 6am": the days, when each one is meant, as "Mondays, Wednesdays and Fridays" would be. { days, one: the line on that day alone }
function clkManyDays(s) {
  s = String(s); const D = '(?:sun|mon|tues|wednes|thurs|fri|satur)day\\b(?![\'\u2019])', m = s.match(new RegExp('\\b(?:on\\s+)?(?:(?:this|next)\\s+)?(' + D + '(?:(?:\\s*,\\s*(?:and\\s+)?|\\s+and\\s+|\\s*&\\s*|\\s+)(?:on\\s+)?' + D + ')+)', 'i')); if (!m) return null;
  const a = s.slice(0, m.index), b = s.slice(m.index + m[0].length), days = [...new Set(m[1].match(new RegExp(D, 'gi')).map((x) => x[0].toUpperCase() + x.slice(1).toLowerCase()))];
  if (days.length < 2 || days.length === 2 && /,/.test(m[1]) && !/\band\b|&/i.test(m[1]) || /\b(?:every|each|next|last|or|between|either|from|through|thru|to|other|not)\s*$/i.test(a) || /\b(?:compare|choose|pick\s+between|decide|discuss)\b/i.test(a) || /^\s*(?:or|to|through|thru|until|till|nights?|mornings?|afternoons?|evenings?|[-\u2013])/i.test(b) || new RegExp('\\b' + CLK_DAY, 'i').test(a + ' ' + b)) return null;
  const out = (x) => x.replace(/\b(?:this|next)\s+week\b/gi, ' '); if (!clkPlurals(out(a) + days.map((d) => d + 's').join(', ').replace(/, ([^,]*)$/, ' and $1') + out(b))) return null;
  return { days, one: (d) => (a + d + b).replace(/\s{2,}/g, ' '), every: a + 'every ' + days.join(', ').replace(/, ([^,]*)$/, ' and $1') + b };
}
const clkTurn = (s) => { const m = String(s).match(CLK_TURN); return m ? m[2].replace(/[\s.!?]+$/, '') + ' ' + m[1][0].toLowerCase() + m[1].slice(1) : s; };
// the days in s that are meant to repeat, in order, or null. o.rem: a reminder, whose "remind me" is taken off first
function clkPlurals(s, o = {}) {
  s = String(s); const DP = new RegExp('\\b((?:on|every|each)\\s+)?' + CLK_PDS, 'gi'), all = [...s.matchAll(DP)]; if (!all.length || o.days && !new RegExp('\\b' + CLK_PD, 'i').test(s)) return null;
  const lead = o.rem ? (s.match(/^\s*(?:(?:hey\s+)?(?:can|could|would|will)\s+you\s+)?(?:please\s+)?(?:remind\s+me|(?:set\s+)?(?:an?\s+)?reminder)\b(?:\s+(?:about|to|that|of|for)\b)?[\s:,]*/i) || [''])[0].length : (s.match(/^\s*(?:(?:please|also|and|then|remember\s+to|don['’]?t\s+forget\s+to|i\s+(?:really\s+)?(?:need|have|want|ought)\s+to|i\s+(?:must|should|will)|i['’]ll)\s+)*(?:(?:please\s+)?(?:add|create|schedule|set\s+up|put(?:\s+in)?|new)\s+)?(?:(?:an?\s+|new\s+)*(?:appointment|task|to-?\s?do|event)\b\s*[:,-]?\s*(?:to\s+|for\s+|called\s+)?)?/i) || [''])[0].length;
  const own = o.rem && all[0].index === lead && !/\b(?:about|to|that|of|for)[\s:,]*$/i.test(s.slice(0, lead));   // "Remind me on Mondays to tell Rob": the reminder's own day
  if (o.rem && !own && all[0].index === lead) return null;   // brief 1701: "Remind me about Mondays" is about them
  let first = s.slice(lead, all[0].index), is = first.match(/\s+(?:is|are)\s*$/i); if (is) first = first.slice(0, is.index); first = first.replace(/[\s,]+$/, '');
  const end = all[all.length - 1].index + all[all.length - 1][0].length, tail = s.slice(end).replace(new RegExp('^(\\s+(?:at|by)\\s+' + CLK_PD_TIME + ')?\\s+(?:to|about|that)\\s+.*$', 'i'), own ? '$1 ' : '$&'), drop = (x) => x.replace(/\b(?:half|quarter|five|ten|twenty)\s+past\b/gi, ' ').replace(/\bdropp?(?:ing)?\s+(?:\S+\s+){0,3}?off\b/gi, ' ').replace(new RegExp('\\b(?:every|each)\\s+(?:sun|mon|tues|wednes|thurs|fri|satur)day\\b', 'gi'), ' ');
  // two sets of days are only "Mondays at 6 and Wednesdays at 7"
  for (let i = 1; i < all.length; i++) if (!new RegExp('^\\s*' + CLK_PD_TIME + '(?:\\s*(?:to|until|till|[-\u2013])\\s*' + CLK_PD_TIME + ')?\\s*(?:,\\s*(?:and\\s+)?|\\s+and\\s+|&\\s*)$', 'i').test(s.slice(all[i - 1].index + all[i - 1][0].length, all[i].index) )) return null;
  const rest = drop(first + ' ; ' + tail.replace(/^\s*(?:in\s+the\s+)?/i, ' ')); if (CLK_PD_NOT.test(rest) || /\b(?:is|are|am)\b/i.test(tail)) return null;
  if (/^\s*(?:is|are|am|do(?=\s+(?:we|you|they|i)\b)|does|did|will|where|call$|discuss|look(?:ing)?\s+into|join|start|try|invite|consider|research)\b/i.test(first) || /\b(?:is|are|am)\b/i.test(first) || is && /^\s*(?:call|text|e-?mail|message|phone|write|note|see|check|confirm|post|warn|update|remind)\b/i.test(first) || /^\s*(?:call|text|e-?mail|message|phone|write|see)\b[^,]*,/i.test(first)) return null;
  if (first) { const on = /^on\b/i.test(all[0][0]) || /\bon\s*$/i.test(first), w = first.replace(/\s+on$/i, ''); if (on ? CLK_PD_ON.test(w) || /(?:^|\s)work(?:ing)?$/i.test(w) && !/\bfrom\s+\d/i.test(tail) || /(?:^|\s)(?:at|the)$/i.test(w) : CLK_PD_PREV.test(w)) return null; }
  if (!CLK_PD_NEXT.test(s.slice(end)) && !(!first && all.length === 1 && /^on\b/i.test(all[0][0]) && /^\s*,?\s+[a-z]/i.test(s.slice(end))) && !(own && /^\s*,?\s*(?:to|about|that|for)\s+\S/i.test(s.slice(end)))) return null;
  return { all, is: is && { i: lead + s.slice(lead, all[0].index).search(/\s+(?:is|are)\s*$/i), to: all[0].index } };
}
// "Yoga Tuesdays at 7am" as "Yoga every Tuesday at 7am", which every rule below already reads
function clkPluralDays(s, o) {
  const x = clkPlurals(s, o); if (!x) return s; let out = '', at = 0; s = String(s);
  for (const m of x.all) { const i = x.is && !(o && o.days) && m === x.all[0] ? x.is.i : m.index, day = m[0].replace(/\b(?:on|every|each)\s+/gi, ''); out += s.slice(at, i) + (i < m.index ? ' ' : '') + 'every ' + (/^weekdays/i.test(day) ? 'weekday' : /^weekends/i.test(day) ? 'Saturday and Sunday' : day.replace(/days\b/gi, 'day')); at = m.index + m[0].length; }
  return out + s.slice(at);
}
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
  const word = (title.match(CLK_HALF) || clkSeatIn(title, '') && title.match(/\b(?:reservations?|tables?|tickets?)\b/i) || clkGameIn(title) && title.match(/\b(?:games?|match(?:es)?|vs|versus)\b/i) || [])[0]; if (!word && !alone) return '';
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
// brief 0508: the day in an item's own words, when it's one the app works out itself: "the 21st", or "5 June" with a time after it. It beats the model's.
// words: with the day in front of its month put right (clkMonthFirst); raw: as they said it. Returns { key: '2027-01-21' } or null.
const MON_DAY = new RegExp('\\b(' + CLK_MONS + ')\\s+(\\d{1,2})(?:st|nd|rd|th)?\\b(?!\\s*:)', 'gi');
function saidDay(words, ref, raw) {
  // brief 1031: "Ask Rob if Friday works", "Tell Ann the party moved to Saturday": what they said about a day isn't the day to do it. "Buy ice for Saturday's party" is for that Saturday, and
  // the 7th in "Dinner at 7th and Main Friday" is a street. Only when it's the one day in it.
  { const facts = clkFacts(words), poss = clkPoss(words), bare = [...facts, ...poss].sort((a, b) => b.i - a.i).reduce((s, x) => s.slice(0, x.i) + ' '.repeat(x.to - x.i) + s.slice(x.to), words), rest = [...bare.matchAll(new RegExp('\\b(?:(?:on|next|this)\\s+)?' + CLK_ANYDAY + '\\b', 'gi'))].map((x) => x[0]), nth = /\d(?:st|nd|rd|th)\b/i.test(bare), num = nth || new RegExp('\\b' + CLK_MONS + '\\s+\\d', 'i').test(bare);
    const one = num ? (nth && !facts.length && !poss.length && rest.length === 1 && !/\b(?:every|each)\s/i.test(bare) && !clkNth(words, { on: true, both: true, rem: true }) && !new RegExp('\\b' + CLK_MONS + '\\b(?=\\s+\\d)|\\d(?:st|nd|rd|th)?\\s+(?:of\\s+)?' + CLK_MONS, 'i').test(bare) ? rest[0] : '') : rest.length || facts.length + poss.length !== 1 ? '' : poss.length ? poss[0].text.replace(/['\u2019]s.*$/i, '') : '';
    if (!num && !rest.length && facts.length && !poss.length) return { two: true, fact: true };
    const key = one && resolveDayRef(one.trim(), CLK_DAYS.today); if (key) return { key, two: true }; }
  // brief 0803: two days in it. The line's own ("tonight", "Friday") wins, and the other stays in the words. When it can't tell, the model's answer stands.
  const w = clkWhen(words, { rem: /\b(?:remind\s+me|reminder)\b/i.test(words) }); if (w && !(w.win && clkNth(w.win.text, { on: true, rem: true })) && !(w.win && new RegExp(CLK_MONS + '\\s+\\d', 'i').test(w.win.text))) { const key = w.win && resolveDayRef(w.win.first.replace(/^on\s+/i, ''), CLK_DAYS.today); return key ? { key, two: true } : { two: true }; }
  const x = clkNth(words, { on: true, both: true, rem: /\b(?:remind\s+me|reminder)\b/i.test(words) }); if (x && !/\b(?:tomorrow|next\s+week)\b/i.test(words)) return { key: x.key, i: x.i, to: x.i + x.text.length, keep: x.keep };
  const m = [...words.matchAll(MON_DAY)]; if (m.length === 1 && !clkDates(words) && !raw.toLowerCase().includes(m[0][0].toLowerCase())) {
    const k = CLK_MON3.indexOf(m[0][1].slice(0, 3).toLowerCase()), t = CLK_DAYS.today, key = (y) => new Date(Date.UTC(y, k, +m[0][2], 12)).toISOString().slice(0, 10), y = +t.slice(0, 4); const said = CLK_DAYS.years[key(y).slice(5)]; return { key: said ? key(said) : key(y) >= t ? key(y) : key(y + 1), i: m[0].index, to: m[0].index + m[0][0].length };
  }
  // the model's own words for the day, when the item's part of what they said wasn't found, or has no such day in it
  const r = String(ref || '').trim().match(/^(?:on\s+)?(?:(?:sun|mon|tues|wednes|thurs|fri|satur)day,?\s+)?(?:the\s+)?(\d{1,2}(?:st|nd|rd|th)(?:\s+of\s+(?:next|this|the)\s+month)?)$/i);
  const y = r && !/\d(?:st|nd|rd|th)\b/i.test(words) ? clkNth('It on the ' + r[1], { on: true }) : null; return y ? { key: y.key } : null;
}
// brief 0803: the words an item came from, for its day. When its own part isn't found ("Dentist today at 3 before the trip on the 5th" is cut at "before"), it's from its first word to its last.
function itsLine(title, said, alone, ref) {
  const own = ownWords(title, said, alone, ref), w = title.toLowerCase().match(/[a-z\d'’]+/g) || [], low = said.toLowerCase(), whole = (x, from) => { const m = low.slice(from).match(new RegExp('(^|[^a-z\\d])' + x + '(?![a-z\\d])')); return m ? from + m.index + m[1].length : -1; };
  if (alone || w.length < 2) return own || title;
  let best = '';
  for (let i = whole(w[0], 0); i >= 0; i = whole(w[0], i + 1)) { let at = i; for (const x of w) { at = whole(x, at); if (at < 0) break; at += x.length; } if (at < 0) break; const line = said.slice(i, at); if ((!best || line.length < best.length) && line.length <= title.length + 45 && !/[.;!?\n]\s/.test(line)) best = line; }
  return best && (!own || best.includes(own)) ? best : own || title;
}
// The time straight after that day: "the 21st at 9", "June 5 7 to 9pm", "February 14 6am". { at, end, text } or null. had: the model's start; its am or pm stands when the words don't decide.
const DAY_TIME = /^\s*,?\s*((at\s+|from\s+)?(\d{1,2})(?:[:.](\d{2}))?(?:\s*([ap])\.?\s?m\b\.?)?(?:\s*(?:to|until|till|[-\u2013])\s*(\d{1,2})(?:[:.](\d{2}))?(?!\d)(?:\s*([ap])\.?\s?m\b\.?)?)?)(?![\w:]|\.\d)/i;
function dayTime(words, day, title, had) {
  if (!day || day.to === undefined || day.keep || ALL_DAY_RE.test(words) || !itsOwn(title) || clkOthersFig(words.slice(0, day.i))) return null;
  const m = words.slice(day.to).match(DAY_TIME); if (!m) return null;
  const [, text, at, hh, mm, ap, eh, em, ep] = m, h = +hh, e = +eh, before = words.slice(0, day.to), after = words.slice(day.to + m[0].length), next = (after.match(/^\s+([a-z'\u2019-]+)/i) || [])[1];
  if (h < 1 || h > 12 || (eh && (e < 1 || e > 12)) || !(at || mm || ap || eh) || (next && !ap && !ep && !mm && !CLK_SMALL.test(next) && !CLK_NOTHINGS.test(next) && !(at && !CLK_COUNT_ONE.test(next) && !/^(?:eleven|[a-z-]{3,}s)$/i.test(next)))) return null;   // "the 21st 3 to 5 miles"
  const half = ap ? ap.toLowerCase() + 'm' : ep && e % 12 !== h % 12 ? (/a/i.test(ep) === e % 12 > h % 12 ? 'am' : 'pm') : clkHalf(before, after, h); if (half === 'night') return null;
  const base = (h % 12) * 60 + +(mm || 0), same = had && mins(had) % 720 === base, start = half ? base + (half === 'pm' ? 720 : 0) : same ? mins(had) : base + (h <= 6 || h === 12 ? 720 : 0);
  let end = null; if (eh) { end = (e % 12) * 60 + +(em || 0) + (/p/i.test(ep || '') ? 720 : 0); if (!ep) while (end <= start) end += 720; }
  const from = clock(start), to = end === null ? '' : clock(end); return { at: from, end: to && endOk(from, to) ? to : '', text: text.trim() };
}
const timeOut = (title, w) => (w && title.includes(w.text) ? clean((title.slice(0, title.indexOf(w.text)) + ' ' + title.slice(title.indexOf(w.text) + w.text.length)).replace(/^[\s,.;]+|[\s,;]+$/g, ''), MAX_TEXT) || title : title);
const upper = (t) => t[0].toUpperCase() + t.slice(1);
// ... and out of the title: "Pay rent the 5th" is "Pay rent", as it is when it's spoken
function dayOut(title, day, raw) {
  if (!day || day.two) return title;
  const x = clkNth(title, { on: true, rem: /^\s*(?:remind\b|(?:on\s+)?(?:(?:sun|mon|tues|wednes|thurs|fri|satur)day,?\s+)?(?:on\s+)?the\s)/i.test(title) }), m = x ? null : [...title.matchAll(MON_DAY)][0], cut = x && !x.keep && x.key === day.key ? [x.i, x.text.length] : m && !raw.toLowerCase().includes(m[0].toLowerCase()) ? [m.index, m[0].length] : null; if (!cut) return title;
  const every = (x && x.text.match(/(?:every|each)\s+month$/i)) || '', head = title.slice(0, cut[0]).replace(/\b(?:on|at|by|for)\s*$/i, ''), rest = title.slice(cut[0] + cut[1]), t = clean((head.trim() ? head + ' ' + every + ' ' + rest : rest + ' ' + every).replace(/\s+([,.;])/g, '$1').replace(/,(?:\s*,)+/g, ',').replace(/^(?:remind\s+me)?[\s,.;:]+|[\s,;]+$/gi, ''), MAX_TEXT);
  return t ? (head.trim() ? t : upper(t.replace(/^(?:to|that|about)\s+/i, ''))) : title;   // "The 21st at 9 to call Rob" is "Call Rob"
}
// brief 1355: "Gym on Mondays and Wednesdays at 6" is on each of those days, as "every Monday and Wednesday" is. The same rule as vaPluralDays in index.html.
// "12/24", given as the day: "December 24"
const slashRef = (r) => (typeof r === 'string' && /^\s*(?:(?:on|by|for)\s+)?\d{1,2}\/\d/i.test(r) ? clkSlash(/^\s*\d/.test(r) ? 'on ' + r.trim() : r) : r);
function pluralDays(said) {
  // one thing at a time, by the commas and full stops, but "Mondays, Wednesdays and Fridays" stays together
  const cut = String(said).split(/([.;!?]+(?=\s|$)|\n+|,\s+(?:(?:and|then)\s+)*|\s+(?:and\s+)?then\s+)/i), parts = [cut[0]]; let before = '';
  for (let i = 1; i < cut.length; i += 2) { if (/^,/.test(cut[i]) && new RegExp('\\b' + CLK_PD.replace('days', 'days?') + '$', 'i').test(parts[parts.length - 1]) && new RegExp('^' + CLK_PD.replace('days', 'days?') + '\\b', 'i').test(cut[i + 1])) parts[parts.length - 1] += cut[i] + cut[i + 1]; else parts.push(cut[i], cut[i + 1]); }
  return parts.map((x, i) => { if (i % 2) { if (!/^,/.test(x)) before = ''; return x; } const seg = /^\s*should\b/i.test(x) ? x : x.replace(LEAD_RE, ''), out = /^\s*(?:tell|let|text|e-?mail|call|ask|message|write|phone)\b/i.test(before) && /\b(?:is|are)\b/i.test(seg) ? seg : ((y) => { const d = y === seg && clkManyDays(seg); return d ? d.every : y; })(clkPluralDays(seg, { days: true }));   // brief 2016: "Gym Monday, Wednesday and Friday at 6am" is on each of them
    before = seg; return x.slice(0, x.length - seg.length) + out; }).join('');
}
// brief 1355: "Call Ann an hour before the meeting at 3" is at 2, "Buy ice the day before the party on Saturday" is for Friday, "Clean the garage this weekend" is for Saturday, whatever the
// model made of them. Each is found by its own part of what they said, and by the first words of its title. Only when the words settle it; otherwise the model's answer stands.
const SHIFT = new RegExp('^(.+?)\\s+(?:(?:the|an?|one)\\s+(day|morning|night|evening|week)|(half\\s+an?|an?|\\d{1,3}|one|two|three|four|five|six|seven|eight|nine|ten|fifteen|twenty|thirty|forty[\\s-]five|a\\s+couple\\s+of)\\s+(minutes?|mins?|hours?|hrs?|days?|nights?|weeks?)(\\s+and\\s+a\\s+half)?)\\s+(before|after)\\s+(.+)$', 'i');
const LASTS = /^(?:(?:do|go|go\s+for|take|have)\s+)?(?:(?:a|an|my|the|some)\s+)?(?:quick\s+|short\s+|long\s+)?(?:meditate|walk(?:ing)?|run(?:ning)?|jog(?:ging)?|read|study|practi[cs]e|nap|rest|sleep|stretch|exercise|work(?:\s*out)?|workout|swim|bike|cycle|play|relax|clean|write|journal|pray|yoga|gym|cardio|homework|screen\s+time|tv)\b/i;
function shiftDay(tasks, appointments, said, today) {
  const W = { one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, fifteen: 15, twenty: 20, thirty: 30, 'forty five': 45 }, key = (x) => ('title' in x ? 'title' : 'text'), words = (s) => s.replace(LEAD_RE, '').toLowerCase().match(/[a-z\d'\u2019]+/g) || [];
  for (const raw of String(said).split(/[.;!?]+(?=\s|$)|\n+|,\s+(?:(?:and|then)\s+)*|\s+(?:and\s+)?then\s+|\s+and\s+(?=[a-z]+\s+(?:the|a|an|my|our|to|up|out)\b)/i)) {
    const hol = clkHolBefore(raw), line = clkTurn((hol ? hol.s.replace(/^\s*(?:please\s+)?remind\s+me\s+(?:to\s+)?/i, '') : raw).trim().replace(/^(?:and|then|also|add)\s+/i, '').replace(LEAD_RE, '')); if (!line || /^\s*remind\b/i.test(line)) continue;
    const mine = (pre) => { const w = words(pre).slice(0, 2); return w.length ? [...appointments, ...tasks].filter((x) => { const t = words(x[key(x)]), h = clkHolBefore(x[key(x)]), u = words(clkTurn(h ? h.s : x[key(x)])); return w.every((y, i) => t[i] === y) || w.every((y, i) => u[i] === y); }) : []; }, only = (l) => (l.length === 1 ? l[0] : null);
    const m = line.match(SHIFT);
    if (m && !/\b(?:every|each|daily|weekly)\b/i.test(line) && !/^(?:(?:tomorrow\b(?!['\u2019]s)|christmas|thanksgiving|easter|halloween|new\s+year|next)\b)/i.test(m[7])) {
      if (/^after$/i.test(m[6]) && /^(?:min|h)/i.test(m[4] || '') && (/\bfor\s*$/i.test(m[1]) || LASTS.test(m[1]))) continue;   // that may be how long
      m[1] = m[1].replace(/\s+for\s*$/i, ''); const x = only(mine(m[1])), unit = (m[2] || m[4]).toLowerCase(), w = (m[3] || 'one').toLowerCase().replace(/[\s-]+/g, ' '), n = (/^half/.test(w) ? 0.5 : /couple/.test(w) ? 2 : /^an?$/.test(w) ? 1 : +w || W[w]) + (m[5] ? 0.5 : 0), sign = /^after$/i.test(m[6]) ? 1 : -1, ev = m[7].replace(new RegExp('^(.*' + CLK_AT_LAST + ')\\s*,?\\s+(?:and|then)\\s+[a-z].*$', 'i'), '$1').replace(/[\s,]+$/, ''); if (!x || !n) continue;   // brief 1701: "... before the party on Saturday and buy milk" stops at Saturday
      const at = ev.match(/\b(?:at\s+|from\s+)?(?:(\d{1,2})(?:[:.](\d{2}))?\s*(?:([ap])\.?\s?m\b|o['\u2019]?clock)|noon\b|midday\b)|\b(?:at|from)\s+(\d{1,2})(?:[:.](\d{2}))?(?![\d:]|\s*(?:%|percent))/i), title = upper((hol ? hol.back : (z) => z)((m[1] + ' ' + m[6].toLowerCase() + ' ' + ev).replace(/\s{2,}/g, ' ')));
      if (/^(?:min|h)/.test(unit)) {
        if (!at) continue; const h = +(at[1] || at[4] || 12), mm = +(at[2] || at[5] || 0); if (h > 12 || mm > 59 || h < 1) continue; const before = ev.slice(0, at.index) + ' ', after = ev.slice(at.index + at[0].length);
        const half = at[3] ? at[3].toLowerCase() + 'm' : h === 12 ? 'pm' : /\b(?:tonight|evening|night)\b/i.test(ev) ? 'pm' : /\bmorning\b/i.test(ev) ? 'am' : clkHalf(before, after, h) || (h <= 6 ? 'pm' : 'am'), t = (h % 12) * 60 + mm + (half === 'pm' ? 720 : 0) + sign * n * (/^h/.test(unit) ? 60 : 1); if (half === 'night' || t < 0 || t >= 1440) continue;
        if (!('title' in x)) { tasks.splice(tasks.indexOf(x), 1); appointments.push({ title: clean(title, MAX_TEXT), date: x.date || today, timeStart: clock(t), timeEnd: '', with: '', location: '', notes: '', allDay: false }); continue; }
        x.timeStart = clock(t); x.timeEnd = ''; x.allDay = false; x.title = clean(title, MAX_TEXT);
      } else if (n % 1 === 0) {
        const wd = [...ev.matchAll(new RegExp('\\b(?:(?:on|next|this)\\s+)?' + CLK_ANYDAY + '\\b', 'gi'))].map((y) => y[0].replace(/^on\s+/i, '')), nth = clkNth(ev, { on: true, both: true, rem: true }), md = nth ? null : saidDay(ev, '', ''), day = wd.length === 1 && !nth ? resolveDayRef(wd[0], today) : nth ? nth.key : md && md.key ? md.key : null; if (!day) continue;
        const to = addDays(day, sign * n * (/^week/.test(unit) ? 7 : 1)); if (to < today) continue; x.date = to; x[key(x)] = clean(title, MAX_TEXT);
        if ('title' in x && at) { x.timeStart = ''; x.timeEnd = ''; x.allDay = true; }
      }
      continue;
    }
    // brief 1701: "Book club the first Monday of the month at 10", "Dinner at Mom's on Thanksgiving at 4": on that day, whatever the model made of it, and one entry. "Dentist every other Monday at 9" is on a Monday, with its words
    const nd = clkNamedDay(line), eo = !nd && line.match(new RegExp('\\bevery\\s+(?:other|second)\\s+(' + CLK_DAY.slice(0, -2) + ')\\b(?!\\s*(?:,|and\\b))', 'i')); if (nd || eo) {
      const out = (z) => { const y = clkNamedDay(z); return eo ? z.replace(eo[0], ' ') : y ? z.slice(0, y.i) + ' ' + z.slice(y.i + y.len) : z; }, bare = (z) => out(z).replace(/\b(?:at|from)\s+(?:\d\S*(?:\s*[ap]\.?\s?m\b\.?)?|noon|midday|midnight)(?=\s|$)/gi, ' ').replace(/\s{2,}/g, ' ').trim();
      const w = words(bare(line)).slice(0, 2), x = w.length ? only([...appointments, ...tasks].filter((z) => { const t = words(bare(z[key(z)])); return w.every((y, i) => t[i] === y); })) : null; if (!x) continue; const own = x[key(x)];
      if (eo) { const d = resolveDayRef(eo[1].replace(/s$/i, ''), today); if (!x.date || x.date <= today || new Date(x.date + 'T12:00:00Z').getUTCDay() !== new Date(d + 'T12:00:00Z').getUTCDay()) x.date = d; if (!/\bevery\s+(?:other|second)\b/i.test(own)) x[key(x)] = clean(own + ' ' + eo[0].toLowerCase().replace(eo[1].toLowerCase(), upper(eo[1].toLowerCase())), MAX_TEXT); continue; }
      const t = clean(upper(clkNamedDay(own) ? bare(own) : own), MAX_TEXT), h = line.match(/\b(?:at|from)\s+(\d{1,2})(?:[:.](\d{2}))?(?:\s*([ap])\.?\s?m\b)?(?![\d:])/i); if (t) x[key(x)] = t; x.date = nd.key;
      if (!('title' in x) && h && +h[1] >= 1 && +h[1] <= 12) { const half = h[3] ? h[3].toLowerCase() + 'm' : +h[1] === 12 ? 'pm' : clkHalf(line.slice(0, h.index), line.slice(h.index + h[0].length), +h[1]) || (+h[1] <= 6 ? 'pm' : 'am'); if (half !== 'night') { tasks.splice(tasks.indexOf(x), 1); appointments.push({ title: t || own, date: nd.key, timeStart: clock((+h[1] % 12) * 60 + +(h[2] || 0) + (half === 'pm' ? 720 : 0)), timeEnd: '', with: '', location: '', notes: '', allDay: false }); } }
      continue;
    }
    // "this weekend" is its Saturday, "next weekend" the one after. Not when the weekend is what it's about.
    const e = line.match(/\b(?:on\s+)?(this|next)\s+weekend\b(?!['\u2019]s)/i), a = e && line.slice(0, e.index), b = e && line.slice(e.index + e[0].length);
    if (e && !/^\s*(?:or|and)\b/i.test(b) && (/\bweekend\s+away\s*$/i.test(a) || !/\b(?:plan|planning|about|for|before|after|over|of|during|until|till|by|from|since|and|or|not|enjoy|discuss|review|organi[sz]e|busy|free|away|off)\s*$/i.test(a)) && !/\b(?:is|are|was|were|if|whether|that)\b|['\u2019]s\s+\w+ing\b/i.test(a) && !new RegExp('\\b(?:' + CLK_ANYDAY + '(?![\'\u2019]s)|' + CLK_MONS + '\\s+\\d)|\\d(?:st|nd|rd|th)\\b', 'i').test(a + b)) {
      const x = only(mine(a.trim() ? a : b)); if (!x) continue; const d = new Date(today + 'T12:00:00Z').getUTCDay(); x.date = addDays(today, /next/i.test(e[1]) ? (d === 0 ? 6 : (6 - d) + 7) : d === 0 ? 0 : 6 - d);
      const t = clean(x[key(x)].replace(/\s*\b(?:on\s+)?(?:this|next)\s+weekend\b/i, ''), MAX_TEXT); if (t) x[key(x)] = upper(t); continue;
    }
    if (/\bthe\s+day\s+after\s+tomorrow\b(?!['\u2019]s)/i.test(line) && !new RegExp(CLK_ANYDAY, 'i').test(line.replace(/\bthe\s+day\s+after\s+tomorrow\b/i, ''))) { const x = only(mine(line)); if (x) { x.date = addDays(today, 2); const t = clean(x[key(x)].replace(/\s*\b(?:on\s+)?the\s+day\s+after(?:\s+tomorrow)?\b/i, ''), MAX_TEXT); if (t) x[key(x)] = t; } }
  }
}
// brief 1031: "Gym every Monday and Wednesday at 6". A brain dump books each thing once, so there's one for each day said: a day the model left out is added, one it got wrong is put right, and a
// second one on the same day goes. A day of its own choosing is never before today. "every Monday to Friday" and "every Monday at 6 and Wednesday at 7" are left as the model gave them.
const EVERY_DAYS = new RegExp('\\b(?:every|each)\\s+(' + CLK_DAY.slice(0, -2) + '\\b(?:(?:\\s*,\\s*(?:and\\s+|&\\s*)?|\\s+and\\s+|\\s*&\\s*|\\s+)(?:(?:every|each)\\s+)?' + CLK_DAY.slice(0, -2) + '\\b)*)(?!\\s*(?:to|through|thru|until|till|[-\u2013])\\s*' + CLK_DAY + '|[\'\u2019]s)', 'i');
// brief 2016: "every night at 9" is 9pm and "every morning at 7" is 7am, whichever half the model gave. "Gym Monday, Wednesday and Friday": never today for a day's own name, and the days aren't in the title
function plainDays(tasks, appointments, said, today) {
  for (const seg of String(said).split(/[.;!?]+\s+|\n+|,\s+(?!(?:and\s+)?(?:sun|mon|tues|wednes|thurs|fri|satur)day)/i)) {
    const low = seg.toLowerCase(), has = (x) => { const w = (x.toLowerCase().replace(CLK_EVERY, ' ').match(/[a-z\d'\u2019]+/g) || []).filter((y) => !new RegExp('^(?:' + CLK_DAY + '|and|on)$', 'i').test(y)); return w.length && w.every((y) => new RegExp('(?:^|[^a-z\\d])' + y.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '(?![a-z\\d])').test(low)); };
    const one = clkEvery(seg); if (one !== seg) { const m = one.match(/(\d{1,2})(?:[:.](\d{2}))?\s*([ap])m\b/i); if (m && (one.match(new RegExp(CLK_EVERY.source, 'gi')) || []).length === 1) for (const a of appointments) if (a.timeStart && has(a.title) && mins(a.timeStart) % 720 === (+m[1] % 12) * 60 + +(m[2] || 0)) {
      const from = (+m[1] % 12) * 60 + +(m[2] || 0) + (/p/i.test(m[3]) ? 720 : 0); if (from === mins(a.timeStart)) continue; const long = a.timeEnd ? (mins(a.timeEnd) - mins(a.timeStart) + 1440) % 1440 : 0; a.timeStart = clock(from); a.timeEnd = long && from + long < 1440 ? clock(from + long) : ''; } }
    if (!clkManyDays(seg)) continue;
    for (const [list, k] of [[tasks, 'text'], [appointments, 'title']]) for (const x of list) { if (!has(x[k])) continue; const d = clkManyDays(x[k]); if (d) x[k] = clean(upper(d.one('').replace(/\s+([,.;])/g, '$1').trim()), MAX_TEXT) || x[k]; if (x.date === today) x.date = addDays(today, 7); }
  }
}
function everyDay(tasks, appointments, said, today) {
  const DAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'], NAMES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'], dow = (k) => new Date(k + 'T12:00:00Z').getUTCDay(), groups = [];
  const name = (x) => ('title' in x ? 'title' : 'text'), night = (x) => (x.timeStart && x.timeStart < '01:00' ? 1 : 0), base = (x) => x[name(x)].replace(EVERY_DAYS, ' ').replace(new RegExp('\\b(?:(?:on|every|each)\\s+)?' + CLK_DAY, 'gi'), ' ').replace(/\s+/g, ' ').trim().toLowerCase();
  for (const m of said.matchAll(new RegExp(EVERY_DAYS.source, 'gi'))) {
    // whose it is: the thing named last before it in its own sentence, or the first one after it ("Every Monday and Wednesday at 6 gym")
    const end = m.index + m[0].length, from = Math.max(0, ...[...said.slice(0, m.index).matchAll(/[.;!?]\s|\n/g)].map((x) => x.index + 1)), stop = said.slice(end).search(/[.;!?]\s|\n/), low = said.slice(from, stop < 0 ? said.length : end + stop).toLowerCase(), cut = m.index - from;
    if (new RegExp('^(?:\\s+(?:at|from)\\s+[^,.;]{1,20}?)?(?:\\s*,|\\s+and|\\s*&)\\s+(?:(?:every|each)\\s+)?' + CLK_DAY, 'i').test(said.slice(end)) || /\bevery\s+other\b/i.test(m[0])) continue;
    let best = null; for (const list of [appointments, tasks]) for (const x of list) {
      const w = base(x).match(/[a-z\d'\u2019]+/g) || [], spots = w.length && w.every((y) => new RegExp('(?:^|[^a-z\\d])' + y + '(?![a-z\\d])').test(low)) ? [...low.matchAll(new RegExp('\\b' + w[0] + '(?![a-z\\d])', 'g'))].map((y) => y.index) : []; if (!spots.length) continue;
      const before = spots.filter((y) => y < cut), own = /(?:^|,)\s*(?:and\s+|then\s+)*$/.test(low.slice(0, cut)) && spots.some((y) => y > cut && !low.slice(cut + m[0].length, y).includes(',')), d = own ? 0 : before.length ? cut - before.pop() : 1000 + spots[0]; if (!best || d < best.d) best = { d, key: base(x), list };
    }
    if (best) groups.push({ want: [...new Set(m[1].match(new RegExp(CLK_DAY, 'gi')).map((d) => DAYS.indexOf(d.slice(0, 3).toLowerCase())))], list: best.list, had: best.list.filter((x) => base(x) === best.key) });
  }
  for (const { want, had, list } of groups) {
    if (want.length === 1 && had.length > 1 || new Set(had.map((x) => x.timeStart || '')).size > 1) continue;
    const next = (d, x) => addDays(today, ((d - dow(today) + 7) % 7 || 7) + night(x)), at = new Map(), spare = [];
    for (const x of had) { const d = x.date && x.date >= today && dow(addDays(x.date, -night(x)));   // midnight on Friday is kept as Saturday's
      if (want.includes(d) && !at.has(d)) at.set(d, x); else spare.push(x); }
    for (const d of want) if (!at.has(d)) { let x = spare.shift(); if (!x) { const last = [...at.values()].pop(); x = { ...last }; list.splice(list.indexOf(last) + 1, 0, x); } x.date = next(d, x); at.set(d, x); }
    for (const x of spare) list.splice(list.indexOf(x), 1);
    if (want.length > 1) for (const [d, x] of at) x[name(x)] = clean(x[name(x)].replace(EVERY_DAYS, 'every ' + NAMES[d]), MAX_TEXT);
  }
}
// brief 1912: a brain dump that goes on to other days. "Monday dentist at 2. Tuesday gym at 6", said on a Monday at nine, is today and tomorrow: the first day is today if its time is still to come,
// and next week if it has gone, as when it's spoken (vfpWkFirst in index.html). One day by itself stays next week's. now: "09:00", the page's clock; without it nothing changes. The day stays in one
// piece: the first thing in it with a time says which week it is. Only the first day of the whole of it, said as a plain "Monday" or "on Monday".
const FD_OTHER = new RegExp('\\btomorrow\\b|\\bnext\\s+(?:week|weekend|month|year)\\b|\\bthis\\s+weekend\\b|\\bthe\\s+weekend\\b|\\bin\\s+(?:an?|\\d{1,2}|[a-z]+)\\s+(?:days?|weeks?|months?)\\b|\\b' + CLK_MONS + '\\s+\\d|\\bthe\\s+\\d{1,2}(?:st|nd|rd|th)\\b', 'i');
export function firstDay(tasks, appointments, said, today, now) {
  if (typeof now !== 'string' || !TIME_RE.test(now)) return; const td = new Date(today + 'T12:00:00Z').getUTCDay(), low = String(said).toLowerCase(), days = [], next = addDays(today, 7);
  const WD = '(sun|mon|tues|wednes|thurs|fri|satur)day';
  for (const m of low.matchAll(new RegExp('(\\b(?:every|each|every\\s+other|by|next|this|last|until|till|through|thru|to|from|since|before|after|about|than)\\s+(?:on\\s+)?)?\\b' + WD + '(s\\b)?(?![\'\u2019\\w])', 'g'))) {
    if (/^(?:every|each)/.test(m[1] || '') || m[3]) continue; const wd = ['sun', 'mon', 'tues', 'wednes', 'thurs', 'fri', 'satur'].indexOf(m[2]), i = m.index + (m[1] || '').length;
    days.push({ i, wd, plain: !m[1], to: i + m[2].length + 3, range: new RegExp('^\\s*(?:to|through|thru|until|till|[-\u2013])\\s*' + WD).test(low.slice(i + m[2].length + 3)) }); }
  for (const m of low.matchAll(new RegExp(FD_OTHER.source, 'gi'))) days.push({ i: m.index, wd: -1 }); days.sort((a, b) => a.i - b.i);
  const first = days[0]; if (!first || first.wd !== td || !first.plain || first.range) return; const other = days.find((d) => d.wd !== td); if (!other) return;
  const part = (low.slice(first.to).match(/^\s+(morning|afternoon|evening|night)\b/) || [])[1]; if (part && +now.slice(0, 2) >= { morning: 12, afternoon: 18, evening: 22, night: 24 }[part]) return;
  // where a thing was said: the first place its words come one after the other
  const at = (name) => { const w = String(name).toLowerCase().match(/[a-z\d'\u2019]+/g) || []; for (let i = w.length ? low.indexOf(w[0]) : -1; i >= 0; i = low.indexOf(w[0], i + 1)) { let k = i; if (w.every((x) => { const n = low.indexOf(x, k); if (n < 0 || n - k > 40) return false; k = n + x.length; return true; })) return i; } return -1; };
  const mine = [...tasks.map((x) => ({ x, i: at(x.text), t: '' })), ...appointments.map((x) => ({ x, i: at(x.title), t: x.allDay ? '' : x.timeStart || '' }))].filter((e) => e.x.date === next && (e.i < 0 ? days.filter((d) => d.wd === td).length === 1 : e.i < other.i)).sort((a, b) => a.i - b.i);
  const timed = mine.find((e) => e.t); if (timed && timed.t <= now) return; for (const e of mine) e.x.date = today;
}
// what they said with its days taken out, so the 21 in "the 21st" isn't a time
const noDays = (s) => s.replace(MON_DAY, ' ').replace(new RegExp('\\b\\d{1,2}(?:st|nd|rd|th)?\\s+(?:of\\s+)?' + CLK_MONS + '(?![a-z])', 'gi'), ' ').replace(/\b\d{1,2}(?:st|nd|rd|th)\b/gi, ' ');

export function validateProposal(raw, today, said = '', onMoved, now = '') {
  if (!raw || typeof raw !== 'object') return null;
  if (!Array.isArray(raw.tasks) || !Array.isArray(raw.appointments)) return null;

  CLK_DAYS.today = today; CLK_DAYS.years = {}; const spoken = String(said || ''); said = clkMonthFirst(clkSlash(spoken)); raw = { ...raw, tasks: raw.tasks.map((t) => (t && typeof t.text === 'string' ? { ...t, text: clkSlash(t.text), dayRef: slashRef(t.dayRef) } : t)), appointments: raw.appointments.map((a) => (a && typeof a.title === 'string' ? { ...a, title: clkSlash(a.title), dayRef: slashRef(a.dayRef) } : a)) };   // brief 2016: "on 12/24"
  const names = [...raw.tasks.map((t) => (t && t.text) || ''), ...raw.appointments.map((a) => (a && a.title) || '')].map((x) => clean(typeof x === 'string' ? clkMonthFirst(x) : x, MAX_TEXT)), but = (x) => { const i = names.indexOf(x); return names.filter((_, n) => n !== i); };   // brief 2307: the other items
  const tasks = [], timed = [];   // timed: given as a task, but a clock time was said for it, so it's an appointment (as when it's spoken)
  const alone = raw.tasks.length + raw.appointments.length === 1;
  for (const t of raw.tasks.slice(0, MAX_ITEMS)) {
    if (!t || typeof t !== 'object') continue;
    let text = clean(typeof t.text === 'string' ? clkMonthFirst(t.text) : t.text, MAX_TEXT);
    if (!text) continue;
    const dayIn = itsLine(text, said, alone, clean(t.dayRef, MAX_FIELD)), day = saidDay(dayIn, t.dayRef, spoken), at = dayTime(dayIn, day, text, '');
    if (at) { timed.push({ title: dayOut(timeOut(text, at), day, spoken), date: day.key, timeStart: at.at, timeEnd: at.end, with: '', location: '', notes: '', allDay: false }); continue; }
    const p = ['A', 'B', 'C'].includes(t.p) ? t.p : 'B';
    let date = (typeof t.date === 'string' && DATE_RE.test(t.date)) ? t.date : null;
    const snapped = day && day.key ? day.key : resolveDayRef(t.dayRef, today);
    if (snapped) date = snapped;   // deterministic arithmetic beats the model's
    if (day && day.fact) date = null;   // brief 1031
    const ref = clean(t.dayRef, MAX_FIELD), heard = /^by\s/i.test(ref) || (ref && !date) ? null : heardTime(text, said, alone);
    if (!heard) {
      const words = clkWordTimes(ownWords(text, said, alone, ref)), here = /^by\s/i.test(ref) ? '' : clkPairs(words).some((x) => x.kind === 'time') ? words : ref && date ? clkWordTimes(`${text} ${ref}`) : '', x = clkPairs(here).find((y) => y.kind === 'time'); CLK_DAYS.page = date || today;
      if (x) { const [timeStart, timeEnd] = pairTimes(here, x, ''), night = clkHalf(here.slice(0, x.i), here.slice(x.i + x.text.length), x.a) === 'night'; timed.push({ title: dayOut(noPair(clkWordTimes(text), x), day, spoken), date: night ? startNight(date || today, today, said, snapped ? ref : '', true) : date || today, timeStart, timeEnd, with: '', location: '', notes: '', allDay: false }); continue; }
      tasks.push({ text: dayOut(withCount(text, words), day, spoken), p, date }); continue;
    }
    CLK_DAYS.page = date || today; { const v = wantHalf(text, said, alone, heard.at, but(text)); if ((v === 'am' && heard.at >= '12:00') || (v === 'pm' && heard.at < '12:00')) heard.at = clock((mins(heard.at) + 720) % 1440); }
    const title = heard.own ? clean((text.slice(0, heard.from) + ' ' + text.slice(heard.to)).replace(/\s+([,.;])/g, '$1').replace(/^[\s,.;]+|[\s,;]+$/g, ''), MAX_TEXT) : text;
    timed.push({ title: dayOut(title || text, day, spoken), date: heard.at === '00:00' ? startNight(date || today, today, said, snapped ? ref : '', wantHalf(text, said, alone, heard.at, but(text)) === 'night') : date || today, timeStart: heard.at, timeEnd: '', with: '', location: '', notes: '', allDay: false });
  }

  const appointments = [];
  let moved = 0;
  for (const a of raw.appointments.slice(0, MAX_ITEMS)) {
    if (!a || typeof a !== 'object') continue;
    let title = clean(typeof a.title === 'string' ? clkMonthFirst(a.title) : a.title, MAX_TEXT);
    if (!title) continue;
    const dayIn = itsLine(title, said, alone, clean(a.dayRef, MAX_FIELD)), day = saidDay(dayIn, a.dayRef, spoken);
    let date = (typeof a.date === 'string' && DATE_RE.test(a.date)) ? a.date : today;
    const snapped = day && day.key ? day.key : resolveDayRef(a.dayRef, today);
    if (snapped) date = snapped;
    if (day && day.fact) date = today;   // brief 1031
    let allDay = a.allDay === true;
    let timeStart = (typeof a.timeStart === 'string' && TIME_RE.test(a.timeStart)) ? a.timeStart : '';
    const end = a.timeEnd === '24:00' ? '00:00' : a.timeEnd;            // midnight, the other way to write it
    let timeEnd   = (typeof end === 'string' && TIME_RE.test(end)) ? end : '';
    if (allDay) { timeStart = ''; timeEnd = ''; }
    if (!allDay && !timeStart && timeEnd) { timeStart = timeEnd; timeEnd = ''; }
    const at = dayTime(dayIn, day, title, timeStart); if (at) { timeStart = at.at; timeEnd = at.end || (timeEnd && mins(timeEnd) > mins(timeStart) ? timeEnd : ''); allDay = false; title = timeOut(title, at); }   // brief 0508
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
    title = dayOut(title, day, spoken);
    const checked = {
      title, date, timeStart, timeEnd,
      with: clean(a.with, MAX_FIELD),
      location: clean(a.location, MAX_FIELD),
      notes: clean(a.notes, MAX_FIELD),
      allDay,
    };
    // An appointment always carries a date, and it's today when no day was said.
    const noDay = !snapped && date === today && !clean(a.dayRef, MAX_FIELD);
    const is = settle(checked, { p: ['A', 'B', 'C'].includes(a.p) ? a.p : 'B', noDay, by: /^by\s/i.test(clean(a.dayRef, MAX_FIELD)), said: noDays(said), alone });
    if (is.appointment !== checked) moved++;
    if (is.appointment) appointments.push(is.appointment);
    else {
      const same = tasks.find((t) => t.text.toLowerCase() === is.task.text.toLowerCase() && (!t.date || !is.task.date || t.date === is.task.date));
      if (same) same.date = same.date || is.task.date; else tasks.push(is.task);   // the model gave it both ways
    }
  }
  for (const x of timed) if (!appointments.some((a) => a.date === x.date && a.timeStart === x.timeStart && (a.title.toLowerCase().includes(x.title.toLowerCase()) || x.title.toLowerCase().includes(a.title.toLowerCase())))) { appointments.push(x); moved++; }   // unless the model gave it both ways
  if (moved && onMoved) onMoved(moved);
  shiftDay(tasks, appointments, said, today); everyDay(tasks, appointments, pluralDays(said), today); plainDays(tasks, appointments, said, today); firstDay(tasks, appointments, said, today, now);   // briefs 1031, 1355, 2016, 1912

  tasks.forEach((t) => { t.text = clkName(t.text); }); appointments.forEach((a) => { a.title = clkName(a.title); });   // brief 0621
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
    const { text, today, now } = req.body || {};   // now: "09:00" on the member's clock (brief 1912)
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
      validate: (p) => validateProposal(p, todayKey, dump, (n) => { moved = n; }, now),
    });
    if (!a.ok) {
      if (a.status === 200) console.error(`ai-structure invalid-output actor=${userId} ${answeredBy(a)} reason=${a.reason}`);
      else console.error(`ai-structure upstream fail actor=${userId} status=${a.status} ${answeredBy(a)} reason=${a.reason}`);
      // 30 Dec 2026 (brief 1357): "nothing" is an honest "there's nothing here to plan", and the page shows the member which words those were. Too much for one answer is said as that, not as a fault.
      if (a.empty) return res.status(502).json({ error: 'Could not structure this — try again', code: 'nothing', ...(a.test ? { test: a.test } : {}) });
      if (a.reason === 'cut_off') return res.status(502).json({ error: 'That was too much for one go. Send it in two parts. It\u2019s still in the box.', code: 'too_much', ...(a.test ? { test: a.test } : {}) });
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
