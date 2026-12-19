// api/comp-welcome.js
// ---------------------------------------------------------------------------
// Comp accounts (14 Aug 2026). Single purpose: fire the LIFETIME WELCOME for an
// account that grant_comp() has just comped. It is called by the database, not
// by a person and never by the browser — grant_comp() posts here via pg_net with
// the shared secret, exactly the shape on_user_confirmed -> api/user-confirmed
// already uses in this codebase.
//
// ⛔ IT OWNS NO EMAIL DESIGN. It imports fireLifetimeWelcome from the webhook,
// which is the same function the paid path calls — same template, same tokenised
// links, same one-per-member idempotency claim. There is deliberately no second
// template here to drift when the original is edited.
//
// ⛔ IT GRANTS NOTHING. Entitlements are written by grant_comp() in the database.
// This endpoint only sends, and only for an account already marked comp=true —
// so even with the secret, it cannot be used to mint an entitlement.
//
// 14 Dec 2026 · Google Play welcome (App Room). The database also posts here, with
// { user_id, play_token }, when a Google Play purchase has been given AND
// acknowledged to Google (trigger on play_purchases, SQL 06). Then it sends the
// welcome the website sends for the same purchase: Lifetime → the Lifetime
// welcome; Premium monthly / annual, Pro → the subscription welcome; founding Pro
// (a Lifetime member's add-on) → nothing, as on the website. It still grants
// nothing and owns no template: it sends only when that very purchase is the
// account's current Google Play plan, with the address read from the account.
import { createClient } from '@supabase/supabase-js';
import { fireLifetimeWelcome, sendSubscriptionWelcome } from './stripe-webhook.js';

const admin = createClient(
  process.env.SUPABASE_URL,
  process.env.SUPABASE_SERVICE_ROLE_KEY
);

// Same dedicated secret the confirm hook uses. Without it this endpoint refuses
// to run at all — an unauthenticated send route is an email-bomb and a Resend
// reputation risk.
const HOOK_SECRET = process.env.CONFIRM_HOOK_SECRET;

export default async function handler(req, res) {
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });

  if (!HOOK_SECRET) {
    console.error('CONFIRM_HOOK_SECRET not set — refusing to run unauthenticated');
    return res.status(500).json({ error: 'server_misconfigured' });
  }
  const authz = req.headers['authorization'] || '';
  const bearer = authz.startsWith('Bearer ') ? authz.slice(7) : '';
  const presented = bearer || req.headers['x-webhook-secret'] || '';
  if (presented !== HOOK_SECRET) {
    console.warn('comp-welcome: bad or missing secret — refused');
    return res.status(401).json({ error: 'unauthorized' });
  }

  try {
    const { user_id: userId, play_token: playToken } = req.body || {};
    if (!userId) return res.status(400).json({ error: 'missing_user_id' });
    if (playToken !== undefined) return await playWelcome(res, userId, playToken);   // 14 Dec 2026 · Google Play

    // The account must already be comped. This endpoint sends for comps only.
    const { data: ent } = await admin
      .from('entitlements')
      .select('comp')
      .eq('user_id', userId)
      .maybeSingle();
    if (ent?.comp !== true) {
      console.warn('comp-welcome: user', userId, 'is not comped — refused');
      return res.status(403).json({ error: 'not_comp' });
    }

    // Address and name come from the account itself, never from the request —
    // so a caller holding the secret still cannot redirect the email.
    const { data: userRes, error: uErr } = await admin.auth.admin.getUserById(userId);
    if (uErr || !userRes?.user?.email) {
      console.error('comp-welcome: no email for user', userId, uErr?.message);
      return res.status(404).json({ error: 'no_email_for_user' });
    }
    const email = userRes.user.email;
    const firstName = userRes.user.user_metadata?.first_name
      || userRes.user.user_metadata?.name
      || '';

    // The same sender the paid path uses. Its own idempotency claim means a
    // second grant sends nothing, with no extra guard needed here.
    await fireLifetimeWelcome(userId, email, firstName);
    console.log('comp-welcome: lifetime welcome fired for', userId);
    return res.status(200).json({ ok: true });
  } catch (e) {
    console.error('comp-welcome failed:', e.message);
    return res.status(500).json({ error: 'send_failed' });
  }
}

// ---------------------------------------------------------------------------
// 14 Dec 2026 · Google Play welcome (App Room). Called only by the database (SQL 06)
// with the shared secret, after a Google Play purchase was given and acknowledged.
// ---------------------------------------------------------------------------
async function playWelcome(res, userId, playToken) {
  if (typeof playToken !== 'string' || !playToken || playToken.length > 1000) {
    return res.status(400).json({ error: 'bad_play_token' });
  }
  // The purchase: this account's, and acknowledged to Google (so it is final, never one Google will refund in 3 days).
  const { data: buy, error: bErr } = await admin
    .from('play_purchases')
    .select('user_id,product_id,acknowledged')
    .eq('purchase_token', playToken)
    .maybeSingle();
  if (bErr) throw new Error('play_purchases read: ' + bErr.message);
  if (!buy || buy.user_id !== userId || buy.acknowledged !== true) {
    console.warn('comp-welcome: play purchase not this account\'s or not acknowledged — refused', userId);
    return res.status(403).json({ error: 'not_a_play_purchase' });
  }
  // The account's plan must still be that very purchase (not refunded, not replaced by the website since).
  const { data: ent, error: eErr } = await admin
    .from('entitlements')
    .select('plan,source,store,play_purchase_token,comp')
    .eq('user_id', userId)
    .maybeSingle();
  if (eErr) throw new Error('entitlements read: ' + eErr.message);
  if (!ent || ent.comp === true || ent.store !== 'play' || ent.play_purchase_token !== playToken
      || !['premium', 'pro'].includes(ent.plan)) {
    console.log('comp-welcome: play purchase is not the current plan for', userId, '— nothing sent');
    return res.status(200).json({ ok: true, skipped: 'not_current_plan' });
  }
  // A Lifetime member's founding Pro add-on: the website sends no welcome for it (their Lifetime welcome covered it).
  if (String(buy.product_id || '').startsWith('pro_founding')) {
    return res.status(200).json({ ok: true, skipped: 'founding_pro' });
  }

  const { data: userRes, error: uErr } = await admin.auth.admin.getUserById(userId);
  if (uErr || !userRes?.user?.email) {
    console.error('comp-welcome: no email for user', userId, uErr?.message);
    return res.status(404).json({ error: 'no_email_for_user' });
  }
  const email = userRes.user.email;
  const firstName = String(userRes.user.user_metadata?.first_name || userRes.user.user_metadata?.name || '')
    .trim().split(/\s+/)[0] || '';

  // The same senders the website's purchases use, with their one-per-member claim. A failure throws:
  // the claim is released and the 500 leaves it for the hourly retry in the database (SQL 06).
  if (buy.product_id === 'lifetime') await fireLifetimeWelcome(userId, email, firstName);
  else await sendSubscriptionWelcome(userId, email, firstName);
  console.log('comp-welcome: play welcome done for', userId, buy.product_id);
  return res.status(200).json({ ok: true });
}
