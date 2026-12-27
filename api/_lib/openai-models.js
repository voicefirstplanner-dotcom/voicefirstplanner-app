// api/_lib/openai-models.js — 25 Dec 2026 (App Room, brief 0514: OpenAI shuts down two models we use).
// THE ONE PLACE that names an OpenAI model, for all four routes: the Pro brain dump (ai-structure), goal setting (ai-goal),
// the weekly breakdown (ai-breakdown) and every microphone (transcribe). Never routed (the leading "_").
//
// What stops, from https://developers.openai.com/api/docs/deprecations (read 25 Dec 2026):
//   gpt-4o-mini              14 Jan 2027   OpenAI's replacement: gpt-6-luna
//   gpt-4o-mini-transcribe   26 Feb 2027   OpenAI's replacement for recorded files: gpt-transcribe
//
// How a request is answered: two models, one after the other. If the first refuses, fails, is too slow or answers with
// something the route can't use, the second one answers, and the log says which did and why ("openai-model fallback …").
//   · OPEN_TO 'testers'   accounts in public.vfp_plan_testers get the new model first. Everyone else gets the old one first,
//                         as before, with the new one behind it.
//   · OPEN_TO 'everyone'  the new model first for everyone, the old one behind it.
//   · from the day a model stops, only the new one is asked, whatever OPEN_TO says. So nothing breaks if nobody flips it.

export const MODELS = {
  text:  { now: 'gpt-6-luna',     before: 'gpt-4o-mini',            beforeStops: '2027-01-14' },
  voice: { now: 'gpt-transcribe', before: 'gpt-4o-mini-transcribe', beforeStops: '2027-02-26' },
};
// Change 'testers' to 'everyone' once Management has checked the new model (and Dave has OK'd the cost). One word each.
export const OPEN_TO = { text: 'everyone', voice: 'everyone' };

const API = 'https://api.openai.com/v1/';
// The first model's time before the second is asked, and the second's own. Both fit the routes' maxDuration (60 s).
const FIRST_MS  = { text: 20000, voice: 12000 };
const SECOND_MS = { text: 30000, voice: 30000 };

// Is this account on the tester list? Only asked while something is still open to testers only. Any error: no.
export async function isTester(admin, userId, kind) {
  if (!admin || !userId || OPEN_TO[kind] === 'everyone') return false;
  try {
    const { data, error } = await admin.from('vfp_plan_testers').select('user_id').eq('user_id', userId).maybeSingle();
    return !error && !!(data && data.user_id);
  } catch (e) { return false; }
}

// Which models to ask, in order: [{ which: 'new'|'old', model }].
export function modelOrder(kind, tester, now = Date.now()) {
  const m = MODELS[kind];
  const neu = { which: 'new', model: m.now }, old = { which: 'old', model: m.before };
  if (now >= Date.parse(m.beforeStops + 'T00:00:00Z')) return [neu];
  return OPEN_TO[kind] === 'everyone' || tester ? [neu, old] : [old, neu];
}

// Once a day for each model on each server instance, alongside a request (never before it, so nobody waits): OpenAI's own
// record of the model. "shutdown_date" is null until a shutdown is announced.
const DAY = 86400e3;
const looked = new Map();
export function watchModel(model, usedBy, now = Date.now()) {
  if (!process.env.OPENAI_API_KEY || now - (looked.get(model) || 0) < DAY) return Promise.resolve();
  looked.set(model, now);
  return fetch(API + 'models/' + encodeURIComponent(model), {
    headers: { Authorization: `Bearer ${process.env.OPENAI_API_KEY}` }, signal: AbortSignal.timeout(5000),
  }).then(async (r) => {
    if (r.status === 404) { console.error(`openai-model GONE model=${model} used_by=${usedBy} OpenAI no longer lists it`); return; }
    if (!r.ok) { looked.delete(model); return; }
    const d = await r.json();
    if (typeof d.shutdown_date === 'string' && d.shutdown_date) {
      const left = Math.ceil((Date.parse(d.shutdown_date + 'T00:00:00Z') - now) / DAY);
      console.warn(`openai-model DEPRECATED model=${model} used_by=${usedBy} stops=${d.shutdown_date} days_left=${left}`);
    }
  }).catch(() => { looked.delete(model); });
}

// OpenAI's error, as a short reason for the log: its code, type and parameter, never the member's words.
async function refusal(r) {
  const detail = await r.text().catch(() => '');
  let e = {}; try { e = JSON.parse(detail).error || {}; } catch (x) {}
  const word = (v) => String(v || '').replace(/[^\w.\-\[\]]/g, '').slice(0, 60);
  const why = [`http_${r.status}`, word(e.code) || word(e.type), e.param ? 'param:' + word(e.param) : ''].filter(Boolean).join('/');
  return { ok: false, status: r.status, detail, reason: why };
}
const failed = (e) => ({ ok: false, status: 0, detail: '', reason: e && e.name === 'TimeoutError' ? 'timeout' : 'network' });

// ---- text: one call to one model, answering in the route's JSON shape ----
async function textCall({ which, model }, q, ms) {
  const t0 = Date.now();
  const body = {
    model,
    // gpt-6-luna refuses max_tokens, and thinks first unless told not to; with thinking off it takes temperature 0.
    ...(which === 'new' ? { max_completion_tokens: q.maxTokensNew || q.maxTokens, reasoning_effort: 'none' } : { max_tokens: q.maxTokens }),
    temperature: 0,
    response_format: { type: 'json_schema', json_schema: (which === 'new' && q.schemaNew) || q.schema },   // 25 Dec 2026 (brief 1303): a route can word it differently for the new model
    messages: [{ role: 'system', content: (which === 'new' && q.systemNew) || q.system }, { role: 'user', content: q.user }],
  };
  let out;
  try {
    const r = await fetch(API + 'chat/completions', {
      method: 'POST',
      headers: { Authorization: `Bearer ${process.env.OPENAI_API_KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body), signal: AbortSignal.timeout(ms),
    });
    if (!r.ok) out = await refusal(r);
    else {
      const data = await r.json(), c = (data.choices && data.choices[0]) || {}, u = data.usage || {};
      const usage = { in: u.prompt_tokens || 0, out: u.completion_tokens || 0 };
      let parsed = null; try { parsed = JSON.parse((c.message && c.message.content) || ''); } catch (e) {}
      const lists = q.schema.schema.required;   // each route's shape is one or more lists
      const shaped = !!parsed && typeof parsed === 'object' && lists.every((k) => Array.isArray(parsed[k]));
      const proposal = shaped ? q.validate(parsed) : null;
      if (proposal) out = { ok: true, proposal, usage };
      else if (shaped && lists.every((k) => !parsed[k].length)) out = { ok: false, empty: true, status: 200, detail: '', usage, reason: 'nothing_to_file' };
      else out = { ok: false, status: 200, detail: '', usage, reason: c.message && c.message.refusal ? 'refusal' : c.finish_reason === 'length' ? 'cut_off' : 'bad_output' };
    }
  } catch (e) { out = failed(e); }
  return { which, model, ms: Date.now() - t0, ...out };
}

// ---- voice: one recording to one model ----
async function voiceCall({ which, model }, q, ms) {
  const t0 = Date.now();
  const form = new FormData();
  form.append('file', new Blob([q.buffer], { type: q.type }), `audio.${q.ext}`);
  form.append('model', model);
  if (which === 'new') form.append('languages[]', 'en');   // gpt-transcribe takes a list, and refuses both fields together
  else form.append('language', 'en');                      // remove both lines for automatic language detection
  let out;
  try {
    const r = await fetch(API + 'audio/transcriptions', {
      method: 'POST', headers: { Authorization: `Bearer ${process.env.OPENAI_API_KEY}` }, body: form, signal: AbortSignal.timeout(ms),
    });
    if (!r.ok) out = await refusal(r);
    else {
      const data = await r.json();
      out = typeof data.text === 'string' ? { ok: true, text: data.text.trim() } : { ok: false, status: 200, detail: '', reason: 'bad_output' };
    }
  } catch (e) { out = failed(e); }
  return { which, model, ms: Date.now() - t0, ...out };
}

// Ask the first model, then the second if it's needed. Returns the answer, or the last failure.
// q.route, q.actor: for the log. q.tester: from isTester. q.test ('old' | 'new' | 'both'): a tester's side-by-side check.
async function ask(kind, call, q) {
  const order = modelOrder(kind, q.tester);
  const test = q.tester && ['old', 'new', 'both'].includes(q.test) ? q.test : '';
  if (test) {                                             // no fallback here: the point is to see each model's own answer
    const m = MODELS[kind], both = [{ which: 'old', model: m.before }, { which: 'new', model: m.now }];
    const got = await Promise.all(both.filter((x) => test === 'both' || x.which === test).map((x) => call(x, q, SECOND_MS[kind])));
    for (const a of got) console.log(`openai-model test route=${q.route} model=${a.model} ok=${a.ok} ms=${a.ms}${a.ok ? '' : ' reason=' + a.reason}`);
    const a = got.find((x) => x.ok && x.which === 'new') || got.find((x) => x.ok) || got[got.length - 1];
    return { ...a, test: Object.fromEntries(got.map((x) => [x.which, { model: x.model, ok: x.ok, ms: x.ms, reason: x.reason, usage: x.usage, text: x.text, proposal: x.proposal }])) };
  }
  watchModel(order[0].model, q.route);
  let last = null;
  for (let i = 0; i < order.length; i++) {
    const a = await call(order[i], q, i === 0 && order.length > 1 ? FIRST_MS[kind] : SECOND_MS[kind]);
    if (a.ok || a.empty) return { ...a, after: last ? last.reason : '' };   // an honest "nothing to file" isn't asked twice
    if (order[i + 1]) console.warn(`openai-model fallback route=${q.route} actor=${q.actor} model=${a.model} which=${a.which} reason=${a.reason} ms=${a.ms} -> ${order[i + 1].model}`);
    else if (last) console.error(`openai-model both-failed route=${q.route} actor=${q.actor} first=${last.model}:${last.reason} second=${a.model}:${a.reason}`);
    if (last && last.status && !a.status) return last;    // the first one's answer says more than a dropped line
    last = a;
  }
  return last;
}
export const askText = (q) => ask('text', textCall, q);
export const askVoice = (q) => ask('voice', voiceCall, q);
// For each route's "ok" line: which model answered, and why the first one didn't.
export const answeredBy = (a) => `model=${a.model} which=${a.which} ms=${a.ms}${a.after ? ' after=' + a.after : ''}`;
