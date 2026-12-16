// TidyCal → Kit webhook handler (rewritten 16 Dec 2026 for TidyCal's signed webhooks)
//
// When someone books (and pays for) a mapped TidyCal booking type, the booker is
// added to Kit and tagged. No Kit sequence is started: TidyCal itself sends the
// confirmation and reminder emails. Unmapped booking types are ignored, so a
// podcast guest or a free call never lands on the email list by accident.
//
// ENV VARS (Netlify → Site configuration → Environment variables):
//   KIT_API_KEY             Kit v4 API key (same one subscribe.js uses)
//   TIDYCAL_WEBHOOK_SECRET  the whsec_... secret TidyCal shows ONCE when the webhook is created
//
// TIDYCAL SETUP (Settings → Integrations → Automations & API → Webhooks → Add webhook):
//   URL:   https://feelfullyyou.com/.netlify/functions/tidycal-webhook
//   Scope: Back in Touch couples call   Events: booking.created
//
// Docs: https://tidycal.com/developer/docs (Webhooks). Signature header:
//   TidyCal-Signature: t=<unix>,v1=<hex HMAC-SHA256 of `${t}.${rawBody}` keyed with the full whsec_ secret>

const crypto = require('crypto');

const KIT_V4 = 'https://api.kit.com/v4';
const BUYER_TAG_ID = 21472382; // "Buyer", applied to every paid booking (same as stripe-webhook.js)

// Keyed by TidyCal booking type url_slug (stable even if the title changes).
const BOOKING_MAP = {
  'back-in-touch-call': {
    label: 'Back in Touch booked',
    tagIds: [27457165, BUYER_TAG_ID], // "Bought: Back in Touch", "Buyer"
  },
};

function verifySignature(rawBody, header, secret) {
  if (!header || !secret) return false;
  const parts = Object.fromEntries(
    header.split(',').map((p) => p.trim().split('=')).filter((kv) => kv.length === 2)
  );
  const t = parts.t;
  const v1 = parts.v1;
  if (!/^\d+$/.test(t || '') || !/^[0-9a-f]+$/i.test(v1 || '')) return false;
  if (Math.abs(Date.now() / 1000 - Number(t)) > 300) return false; // replay window
  const expected = crypto.createHmac('sha256', secret).update(`${t}.${rawBody}`).digest('hex');
  const a = Buffer.from(expected, 'hex');
  const b = Buffer.from(v1, 'hex');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

async function kit(path, body, apiKey) {
  const res = await fetch(`${KIT_V4}${path}`, {
    method: 'POST',
    headers: { 'X-Kit-Api-Key': apiKey, 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`Kit ${path} ${res.status} ${text.slice(0, 200)}`);
  }
}

exports.handler = async function (event) {
  if (event.httpMethod !== 'POST') return { statusCode: 405, body: 'Method Not Allowed' };

  const secret = process.env.TIDYCAL_WEBHOOK_SECRET;
  const apiKey = process.env.KIT_API_KEY || process.env.KIT_API_SECRET;
  if (!secret || !apiKey) {
    console.error('tidycal-webhook: TIDYCAL_WEBHOOK_SECRET or KIT_API_KEY not set');
    return { statusCode: 500, body: 'Server not configured' };
  }

  const rawBody = event.isBase64Encoded ? Buffer.from(event.body || '', 'base64').toString('utf8') : event.body || '';
  const headers = Object.fromEntries(Object.entries(event.headers || {}).map(([k, v]) => [k.toLowerCase(), v]));
  if (!verifySignature(rawBody, headers['tidycal-signature'], secret)) {
    console.error('tidycal-webhook: bad or missing signature, rejected');
    return { statusCode: 401, body: 'Invalid signature' };
  }

  let payload;
  try {
    payload = JSON.parse(rawBody);
  } catch {
    return { statusCode: 400, body: 'Invalid JSON' };
  }

  if (payload.type === 'webhook.test') {
    console.log('tidycal-webhook: test event received and verified');
    return { statusCode: 200, body: JSON.stringify({ ok: true, test: true }) };
  }
  if (payload.type !== 'booking.created') {
    return { statusCode: 200, body: JSON.stringify({ ok: true, ignored: payload.type }) };
  }

  const data = payload.data || {};
  const slug = data.booking_type?.url_slug || '';
  const mapping = BOOKING_MAP[slug];
  if (!mapping) {
    console.log(`tidycal-webhook: booking type "${slug}" not mapped, ignored`);
    return { statusCode: 200, body: JSON.stringify({ ok: true, ignored: slug }) };
  }

  const email = (data.contact?.email || '').trim();
  const firstName = (data.contact?.name || '').trim().split(/\s+/)[0] || '';
  if (!email) {
    console.error('tidycal-webhook: booking with no contact email, skipped');
    return { statusCode: 200, body: 'No email, skipped' };
  }

  try {
    await kit('/subscribers', { email_address: email, first_name: firstName }, apiKey);
    for (const tagId of mapping.tagIds) {
      await kit(`/tags/${tagId}/subscribers`, { email_address: email }, apiKey);
    }
  } catch (err) {
    // 500 makes TidyCal retry later; tagging the same person twice is harmless.
    console.error(`tidycal-webhook: ${mapping.label}, Kit failed: ${err.message}`);
    return { statusCode: 500, body: 'Kit error, will retry' };
  }

  console.log(`tidycal-webhook: ${mapping.label}, booker added and tagged in Kit (event ${payload.id})`);
  return { statusCode: 200, body: JSON.stringify({ ok: true, booking: mapping.label }) };
};
