// Stripe → Kit webhook handler
// Fires when a Stripe payment completes → tags subscriber in Kit → sequence starts
// Also grants real-account access in the Feel Fully You App for products
// that live there (10 Touch Rituals as of 31 Jul 2026) — see
// grantPracticeAppEntitlement() below. specs/practice-app-accounts.md R3.
//
// ENV VARS NEEDED (Netlify → Site Settings → Environment Variables):
//   KIT_API_KEY           — Kit v4 API key (same one subscribe.js uses)
//   STRIPE_WEBHOOK_SECRET — from Stripe → Developers → Webhooks (starts with whsec_)
//   SUPABASE_URL              — same Supabase project the cards app + practice-app use
//   SUPABASE_SERVICE_ROLE_KEY — Supabase → Project Settings → API → service_role secret
//                                (NOT set yet as of this deploy — the practice-app grant
//                                 silently no-ops until this is added; Kit tagging above
//                                 is unaffected either way, see the try/catch around it)
//   TELEGRAM_BOT_TOKEN — for notifyPayment() below, specs/stripe-payment-notifications.md.
//                        If missing, notifyPayment logs and returns quietly (R5).
//   TELEGRAM_CHAT_ID   — same spec, the chat to send payment notifications to.

const crypto = require('crypto');

// Products in PRODUCT_MAP whose content lives in the Feel Fully You App
// (app.feelfullyyou.com) get a real account + entitlement granted here,
// in addition to the existing Kit tag/sequence. Add an entry per product
// as each one is migrated into that app — a new deck_type string is all
// that's needed, no new webhook logic. Must stay in sync with
// PRICE_ID_TO_DECK_TYPE in practice-app/lib/entitlements/config.ts.
const PRACTICE_APP_DECK_TYPES = {
  // 31 Touch Points, £27, live in the app 30 Sep 2026. Three historic prices,
  // all from the old "31 Daily Touch Points" PDF. All three grant the app:
  // anyone who bought that PDF bought this month, and Juliette's instruction
  // was to give existing buyers access rather than charge them twice.
  'price_1TiBhLCCw18geY15dLECqNFr': '31-touch-points', // £27, the current price
  'price_1TqqjCCCw18geY15dCXrlEjD': '31-touch-points', // £31, the old full price
  'price_1TlpvDCCw18geY15wlpzVg4f': '31-touch-points', // £19, Between Touches upsell only
  'price_1Tlpu0CCw18geY15b8J3jlBW': 'ten-touch-rituals', // 10 Touch Rituals, £7
  'price_1TzO4DCCw18geY15u7X9j7iw': 'unspoken-distance', // The Unspoken Distance, £77 (old price, real buyers 31 Jul-1 Aug 2026)
  'price_1TnxAqCCw18geY153w22a2Ye': 'unspoken-distance', // The Unspoken Distance, £97 (current, back from £77 1 Aug 2026)
  'price_1UD0f6CCw18geY15BCSTDIlW': 'sacred-no', // The Sacred No £17, moved into the app 17 Oct 2026 (specs/sacred-no-in-app.md R12)
  // One Touch, moved into the app 27 Oct 2026 (Juliette's yes). Same deck_type the
  // cards app already uses for the One Touch deck, so one grant opens both.
  'price_1Tpr13CCw18geY15W6ooICYF': 'one-touch', // £97, the current price
  'price_1TzdQNCCw18geY15eh9S2uOe': 'one-touch', // £197 (1 Aug 2026 buyers)
};

// Tell Juliette the moment an app grant fails. Added 4 Oct 2026.
// Before this, a failed grant only ever wrote to a Netlify function log
// nobody reads, so four women who redeemed a 100% code on 1 Oct were
// tagged in Kit, looked exactly like happy buyers, and could not open the
// thing they had just "bought". A paid-for product that silently does not
// deliver has to be loud.
async function notifyAccessFailure(email, deckType, reason) {
  try {
    const botToken = process.env.TELEGRAM_BOT_TOKEN;
    const chatId = process.env.TELEGRAM_CHAT_ID;
    if (!botToken || !chatId) return;
    await fetch(`https://api.telegram.org/bot${botToken}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        chat_id: chatId,
        text:
          `🚨 APP ACCESS NOT GRANTED\n` +
          `${email}\n` +
          `Product: ${deckType}\n` +
          `Reason: ${reason}\n` +
          `They paid and cannot open it. Fix: app.feelfullyyou.com/admin → Give someone access.`,
      }),
    });
  } catch (err) {
    console.error('notifyAccessFailure: could not send', err);
  }
}

// Find a Supabase auth user by email, paginating properly.
//
// THIS IS THE BUG THAT COST FOUR BUYERS, fixed 4 Oct 2026. The old version
// did a single GET on /auth/v1/admin/users?email=... and trusted it to
// filter. GoTrue ignores an unsupported query param and returns the FIRST
// PAGE instead (50 users by default), so once the project had more than a
// page of accounts, an existing user who happened to sit on page 2 read as
// "not found". The caller then tried to CREATE that email, Supabase
// rejected it as already registered, and the function returned without
// ever granting. Kit tagging had already succeeded, so from the outside
// the buyer looked completely fine.
//
// The practice-app hit this identical fault on 1 Aug 2026 and fixed it by
// paginating (see practice-app/lib/entitlements/grant.ts). This reimplementation
// never got that fix. Keep the two in step.
async function findSupabaseUserIdByEmail(supabaseUrl, authHeaders, normalizedEmail) {
  const PER_PAGE = 200;
  for (let page = 1; page <= 50; page++) {
    const res = await fetch(
      `${supabaseUrl}/auth/v1/admin/users?page=${page}&per_page=${PER_PAGE}`,
      { headers: authHeaders }
    );
    if (!res.ok) {
      throw new Error(`listing users failed (page ${page}): ${await res.text()}`);
    }
    const data = await res.json();
    const users = data.users || [];
    const match = users.find((u) => (u.email || '').toLowerCase() === normalizedEmail);
    if (match) return match.id;
    if (users.length < PER_PAGE) return null; // last page, genuinely not there
  }
  throw new Error('listing users exceeded 50 pages without finding the end');
}

async function grantPracticeAppEntitlement(email, deckType, stripeSessionId) {
  const supabaseUrl = process.env.SUPABASE_URL;
  const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  const normalizedEmail = String(email).toLowerCase().trim();

  if (!supabaseUrl || !serviceKey) {
    console.error('grantPracticeAppEntitlement: SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY not set');
    await notifyAccessFailure(normalizedEmail, deckType, 'Supabase env vars not set on this site');
    return;
  }

  const authHeaders = {
    apikey: serviceKey,
    Authorization: `Bearer ${serviceKey}`,
    'Content-Type': 'application/json',
  };

  try {
    // 1. Get-or-create the auth user (no password, pre-confirmed), same
    // shape as practice-app/lib/entitlements/grant.ts.
    let userId = await findSupabaseUserIdByEmail(supabaseUrl, authHeaders, normalizedEmail);

    if (!userId) {
      const createRes = await fetch(`${supabaseUrl}/auth/v1/admin/users`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ email: normalizedEmail, email_confirm: true }),
      });

      if (createRes.ok) {
        const created = await createRes.json();
        userId = created.id;
      } else {
        // Belt and braces on top of the pagination fix: if the create was
        // refused because the address already exists (a race with another
        // sign-in, or any lookup miss we haven't thought of), look again
        // rather than giving up on a real buyer.
        const createErrText = await createRes.text();
        const alreadyExists =
          createRes.status === 422 || /already\s+(been\s+)?registered|already exists/i.test(createErrText);
        if (alreadyExists) {
          userId = await findSupabaseUserIdByEmail(supabaseUrl, authHeaders, normalizedEmail);
        }
        if (!userId) {
          throw new Error(`could not create user: ${createErrText}`);
        }
      }
    }

    // 2. Upsert the entitlement row.
    const grantRes = await fetch(`${supabaseUrl}/rest/v1/user_decks?on_conflict=user_id,deck_type`, {
      method: 'POST',
      headers: { ...authHeaders, Prefer: 'resolution=merge-duplicates' },
      body: JSON.stringify({
        user_id: userId,
        deck_type: deckType,
        purchased_at: new Date().toISOString(),
        stripe_checkout_session_id: stripeSessionId,
      }),
    });
    if (!grantRes.ok) {
      throw new Error(`granting entitlement failed: ${await grantRes.text()}`);
    }

    console.log(`grantPracticeAppEntitlement: granted ${deckType} to ${normalizedEmail}`);
  } catch (err) {
    // Still never allowed to break the Kit tagging that already succeeded,
    // but no longer allowed to disappear quietly either.
    console.error('grantPracticeAppEntitlement: FAILED', err);
    await notifyAccessFailure(normalizedEmail, deckType, String(err && err.message ? err.message : err));
  }
}

function verifyStripeSignature(rawBody, sigHeader, secret) {
  const parts = sigHeader.split(',').reduce((acc, part) => {
    const [k, v] = part.split('=');
    acc[k] = v;
    return acc;
  }, {});
  const timestamp = parts['t'];
  const sig = parts['v1'];
  if (!timestamp || !sig) return false;
  // Reject events older than 5 minutes
  if (Math.abs(Date.now() / 1000 - Number(timestamp)) > 300) return false;
  const expected = crypto
    .createHmac('sha256', secret)
    .update(`${timestamp}.${rawBody}`)
    .digest('hex');
  // Length guard: timingSafeEqual throws on unequal-length buffers, so bail first.
  if (expected.length !== sig.length) return false;
  return crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(sig));
}

const KIT_V4 = 'https://api.kit.com/v4';

// Applied to EVERY purchase on top of the product tag, so "who has paid" is one
// clean tag + custom field instead of 20-plus separate buyer tags. Backfilled once
// for existing buyers; from here it stays current automatically.
const BUYER_TAG_ID = 21472382;   // "Buyer"

// ─── PRODUCT MAP ─────────────────────────────────────────────────────────────
// Map Stripe price_id → Kit tag ID + sequence ID
//
// IMPORTANT — each Stripe payment link also needs metadata set:
//   Stripe → Payment Links → click link → Metadata → add key: price_id, value: <price_id below>
//
// One Touch: two prices live side by side on purpose. £97 is the old price
// (existing buyers + Pleasure Bundle recipients), £197 is current. Both stay
// mapped so old links still work.
// Payment Link ids → a human name for the Telegram notification ONLY.
// Added 24 Sep 2026. The notifier used to name a purchase from
// session.metadata.price_id, which Stripe does NOT set by itself: it only
// exists if that exact field was typed into the payment link by hand. The
// cards links created 23-24 Sep have no such metadata, so every one of them
// arrived as "UNIDENTIFIED", and a 100% discount code made it worse by zeroing
// amount_total so even the amount fallback found nothing.
//
// session.payment_link IS always present (verified against a real delivered
// payload, 24 Sep 2026), it is unique per product, and it survives any
// discount. It is therefore the reliable way to name a sale.
//
// This map is used for the NOTIFICATION TEXT ONLY. It deliberately changes no
// Kit tagging: the cards decks are tagged and sequenced by the card-engine
// webhook, and duplicating that here would risk a second welcome email.
// Backstop only. 31 Days Closer is now pinned to its own link id below, which
// Juliette supplied on 24 Sep, so this is reached only if that link is ever
// replaced. Safe because it is consulted when NOTHING else matched, and the one
// other £17 product (The Sacred No) carries metadata.price_id so it resolves
// long before this. The label says how it was matched, so a future £17 product
// showing up under this name is obvious rather than silent.
const LAST_RESORT_LABEL_BY_PENCE = {
  1700: 'Cards: 31 Days Closer £17 (matched by price)',
};

const PAYMENT_LINK_LABELS = {
  'plink_1UjOQOCCw18geY1542p3vJlQ': 'Where Did the Touch Go? book £17',
  // THE SCRUMPTIOUS TOUCH RESET (30 Nov 2026, links made by Juliette)
  'plink_1UhUxfCCw18geY15RuFYtJfq': 'The Scrumptious Touch Reset £1,497 (pay in full)',
  'plink_1UhV3vCCw18geY15ik08XgDG': 'The Scrumptious Touch Reset £555 x 3 (payment plan: CANCEL after the 3rd payment)',
  'plink_1UhVAHCCw18geY15OQlQKDq7': 'The Scrumptious Touch Reset VIP Half Day £1,000',
  // STR price ladder tiers 2-4 (21 Dec 2026, made by Claude on Juliette's "fix everything")
  'plink_1UpBQdCCw18geY15sQfCBaf6': 'The Scrumptious Touch Reset £1,997 (places 4-6, pay in full)',
  'plink_1UpBQeCCw18geY15mqVD5deX': 'The Scrumptious Touch Reset £2,497 (places 7-9, pay in full)',
  'plink_1UpBQgCCw18geY1524aMycae': 'The Scrumptious Touch Reset £2,997 (places 10-12, pay in full)',
  'plink_1UpBQhCCw18geY157zQuV9gR': 'The Scrumptious Touch Reset £740 x 3 (places 4-6, payment plan: CANCEL after the 3rd payment)',
  'plink_1UpBQiCCw18geY15GSLEjKlR': 'The Scrumptious Touch Reset £925 x 3 (places 7-9, payment plan: CANCEL after the 3rd payment)',
  'plink_1UpBQjCCw18geY156s1r1pC8': 'The Scrumptious Touch Reset £1,111 x 3 (places 10-12, payment plan: CANCEL after the 3rd payment)',
  'plink_1ULQ4yCCw18geY15H3JjWZcy': '31 Touch Points £27 (app)',
  'plink_1Udy8MCCw18geY155vpQ03Qe': 'The Trace £17 (own checkout)',
  'plink_1UiBX7CCw18geY15GzLdF24O': 'The Steer £7 (own checkout)',
  'plink_1UdyCJCCw18geY15RxaHNJ56': '45-Minute Connection Ritual £27 (own checkout)',
  'plink_1ULQHUCCw18geY15FZP1jMYR': '31 Day Connection Kit £35 (both 31s)',
  'plink_1UIqnGCCw18geY15MahlIFxj': 'Cards: 31 Days Closer £17',
  'plink_1UIwiyCCw18geY15dZkdExIa': 'Cards: Couples and Friends & Family £55',
  'plink_1UIx0xCCw18geY15QxWKWu4j': 'Cards: Couples £35',
  'plink_1UIx50CCw18geY15UOYzc1hE': 'Cards: Friends & Family £35',
  'plink_1UIx7kCCw18geY15Ql5eR1T2': 'Cards: Trust & Repair £15',
  // VIP DAYS, repriced 29 Sep 2026. Stripe names both women's products identically
  // and both men's products identically, so the product name alone cannot tell a
  // half day from a full day in the alert. These labels do.
  'plink_1UKxm5CCw18geY154Ggi7p89': "Women's VIP Full Day £3,000",
  'plink_1UKxnLCCw18geY15bnzAIMuF': "Women's VIP Half Day £1,500",
  'plink_1UKxrYCCw18geY15fsIW9olR': "Men's VIP Full Day £3,000",
  'plink_1UKxsqCCw18geY15BpIdfbxX': "Men's VIP Half Day £1,500",
  'plink_1UKxpqCCw18geY15NEqv2tyj': 'Couples VIP Full Day £5,000',
  'plink_1UThP0CCw18geY15zZHeEcsQ': '3 Month Intensive £1,700/mo x 3 (payment plan)',
  'plink_1UThdoCCw18geY15iWICtaFv': '3 Month Intensive £5,000 (pay in full)',
  'plink_1UTszzCCw18geY15tWcXFDIo': 'The Beginning £8,997 (pay in full)',
  'plink_1UTt4pCCw18geY15560fTMsf': 'The Beginning £3,222 x 3 (payment plan)',
};

// Tag + sequence by PAYMENT LINK, not by metadata.price_id.
//
// Added 29 Sep 2026 with the VIP reprice. The five old intensive price IDs in
// PRODUCT_MAP below are dead (their payment links were replaced), and the new
// links carry no metadata.price_id, so without this map an intensive buyer
// matches nothing and is never tagged. session.payment_link is always present
// on a Payment Link checkout and survives discount codes, so it is the more
// reliable key. Consulted only when PRODUCT_MAP misses, so it can never
// override an existing metadata-tagged product.
const PAYMENT_LINK_PRODUCTS = {
  // THE SCRUMPTIOUS TOUCH RESET (30 Nov 2026). Waitlist -> /scrumptious-touch-reset-invite ->
  // these links. Tag "Bought: The Scrumptious Touch Reset" 26631335, sequence
  // "Scrumptious Touch Reset: Welcome" 2992477. The VIP Half Day is a £1,000 add-on: its own
  // link (thank-you page) AND a Stripe cross-sell on the pay-in-full link (handled below by
  // amount_subtotal). Tag "Bought: STR VIP Half Day" 26631336, sequence 2992478.
  // The payment plan is a monthly subscription. The site holds no Stripe key, so it cannot
  // stop the plan itself: the Telegram alert says to cancel it after the 3rd payment.
  'plink_1UhUxfCCw18geY15RuFYtJfq': {
    tagId: 26631335,
    sequenceId: 2992477,
    label: 'The Scrumptious Touch Reset £1,497 (pay in full)'
  },
  'plink_1UhV3vCCw18geY15ik08XgDG': {
    tagId: 26631335,
    sequenceId: 2992477,
    label: 'The Scrumptious Touch Reset £555 x 3 (payment plan: CANCEL in Stripe after the 3rd payment, about 2 months from today)'
  },
  // STR price ladder tiers 2-4 (21 Dec 2026): same tag and welcome sequence as tier 1.
  'plink_1UpBQdCCw18geY15sQfCBaf6': {
    tagId: 26631335,
    sequenceId: 2992477,
    label: 'The Scrumptious Touch Reset £1,997 (places 4-6, pay in full)'
  },
  'plink_1UpBQeCCw18geY15mqVD5deX': {
    tagId: 26631335,
    sequenceId: 2992477,
    label: 'The Scrumptious Touch Reset £2,497 (places 7-9, pay in full)'
  },
  'plink_1UpBQgCCw18geY1524aMycae': {
    tagId: 26631335,
    sequenceId: 2992477,
    label: 'The Scrumptious Touch Reset £2,997 (places 10-12, pay in full)'
  },
  'plink_1UpBQhCCw18geY157zQuV9gR': {
    tagId: 26631335,
    sequenceId: 2992477,
    label: 'The Scrumptious Touch Reset £740 x 3 (places 4-6, payment plan: CANCEL after the 3rd payment)'
  },
  'plink_1UpBQiCCw18geY15GSLEjKlR': {
    tagId: 26631335,
    sequenceId: 2992477,
    label: 'The Scrumptious Touch Reset £925 x 3 (places 7-9, payment plan: CANCEL after the 3rd payment)'
  },
  'plink_1UpBQjCCw18geY156s1r1pC8': {
    tagId: 26631335,
    sequenceId: 2992477,
    label: 'The Scrumptious Touch Reset £1,111 x 3 (places 10-12, payment plan: CANCEL after the 3rd payment)'
  },
  'plink_1UhVAHCCw18geY15OQlQKDq7': {
    tagId: 26631336,
    sequenceId: 2992478,
    label: 'The Scrumptious Touch Reset VIP Half Day £1,000'
  },
  // THE TRACE £17, her own checkout (20 Nov 2026, Juliette: "let's make a £17 link
  // little sales page for us ourselves"). feelfullyyou.com/the-trace. The product is the
  // open app page, so delivery is the welcome email with the link. Bump (Stripe cross-sell):
  // The 15 Minutes After £12, handled below by amount_subtotal.
  // 45-MINUTE CONNECTION RITUAL £27, the one-time offer on thankyou-the-trace (20 Nov 2026).
  'plink_1UdyCJCCw18geY15RxaHNJ56': {
    tagId: 26237085,      // "45-Minute Connection Ritual buyer"
    sequenceId: 2980393,  // "45-Minute Connection Ritual buyers: welcome"
    label: '45-Minute Connection Ritual £27 (own checkout)'
  },
  // THE FULL STOP £9 (27 Nov 2026, Juliette: "ok make the page" / "set it up"). Sales page
  // feelfullyyou.com/full-stop, a way in for trial reels. The product is the open app page
  // (app.feelfullyyou.com/practice/the-full-stop), so delivery is the welcome email with the link.
  // Same link Miles's men's funnel uses as order bump 1.
  'plink_1UL6BACCw18geY15073bPLvO': {
    tagId: 26496928,      // "The Full Stop buyer"
    sequenceId: 2989237,  // "The Full Stop buyers: welcome"
    label: 'The Full Stop £9'
  },
  // THE STEER £7 (2 Dec 2026, Juliette: "can you do that for me in stripe?"). Own payment link
  // buy.stripe.com/5kQfZg6hZdhmfyd8mV0co2H. The product is the open app page
  // (app.feelfullyyou.com/practice/the-steer), so delivery is the welcome email with the link.
  // Earlier cross-sell on this link: 31 Touch Points £27, handled below by amount_subtotal.
  // Cross-sell on this link from 1 Jan 2027: The Trace £17 (£7 + £17 = 2400, matched exactly below).
  // The old 31 Touch Points cross-sell (3400) is still honoured for earlier checkouts.
  'plink_1UiBX7CCw18geY15GzLdF24O': {
    tagId: 26747733,      // "The Steer buyer"
    sequenceId: 2995837,  // "The Steer buyers: welcome"
    label: 'The Steer £7'
  },
  'plink_1Udy8MCCw18geY155vpQ03Qe': {
    tagId: 26237029,      // "The Trace buyer"
    sequenceId: 2980389,  // "The Trace buyers: welcome"
    label: 'The Trace £17 (own checkout)'
  },
  // SCRUMPTIOUS CONFESSIONS £97 a month. The welcome is sent HERE, on the
  // checkout, because the 12 Nov 2026 test purchase showed this endpoint
  // receives checkout.session.completed but NOT invoice.paid for it. The
  // PRODUCT_MAP entry below stays for renewals if invoice.paid is ever
  // enabled. App access is never granted by this webhook (see PRODUCT_MAP note).
  'plink_1UavMcCCw18geY15Ook0CqRG': {
    tagId: 25769563,      // "Scrumptious Confessions: Member"
    sequenceId: 2968362,  // "Scrumptious Confessions: Welcome"
    extraSequenceIds: [2981859], // "Your week, then Mondays": a daily email in week one, then Mondays (22 Nov 2026)
    label: 'Scrumptious Confessions £97/month'
  },
  // SCRUMPTIOUS CONFESSIONS £111 a month (16 Nov 2026, Juliette). Same tag and
  // welcome as the £97 link above; library unlocks monthly in the app.
  'plink_1UcVo0CCw18geY15ifq2MyD0': {
    tagId: 25769563,      // "Scrumptious Confessions: Member"
    sequenceId: 2968362,  // "Scrumptious Confessions: Welcome"
    extraSequenceIds: [2981859], // "Your week, then Mondays": a daily email in week one, then Mondays (22 Nov 2026)
    label: 'Scrumptious Confessions £111/month'
  },
  // THE TOUCH MAP £197 (29 Oct 2026). Dashboard payment link, so the plink is
  // the key. Tag + the three buyer emails (sequence 2949125, live 29 Oct).
  'plink_1UL6EFCCw18geY15XlehyUTm': {
    tagId: 25170094,      // "touch-map-buyer"
    sequenceId: 2949125,  // "Touch Map buyers"
    label: 'The Touch Map £197'
  },
  // The Touch Map Couples £297 opens the same app, same welcome.
  'plink_1UL6EyCCw18geY15vqERbKhf': {
    tagId: 25170094,
    sequenceId: 2949125,
    label: 'The Touch Map Couples £297'
  },
  // 31 Touch Points £27, 30 Sep 2026. Existing tag and delivery sequence from
  // the PDF era. NOTE: sequence 2817543 still delivers the 41-page PDF and
  // needs rewriting to send people to the app instead.
  'plink_1ULQ4yCCw18geY15H3JjWZcy': {
    tagId: 20794225,   // "31 daily touch points"
    sequenceId: 2817543,  // "31 Daily Touch Points" delivery, the one-off welcome
    // The thirty-one daily nudges, built 30 Sep / 1 Oct 2026. One a day, each
    // naming its WEEK rather than a day number, because Kit counts from
    // purchase and the app counts from the last "done".
    extraSequenceIds: [2912029],
    label: '31 Touch Points £27 (app)'
  },
  // 31 DAY CONNECTION KIT, £35, both 31s. Added 1 Oct 2026 to close a real
  // hole: this link granted app access and was wired to NO Kit tag and NO
  // sequence, so a £35 buyer got the product and total silence.
  //
  // It now gets the 31 Touch Points tag, welcome and daily nudges, which is
  // the app half. THE CARDS HALF IS STILL MISSING: this bundle has no welcome
  // of its own that hands over both products. Write one, then point
  // sequenceId here at it instead of 2817543.
  //
  // WARNING for whoever deploys card-engine next: its stripe-webhook.mts has
  // an undeployed commit (7f601fb) that ALSO enrols this link into cards
  // sequence 2903192. If that ships while this entry exists, a £35 buyer gets
  // two welcome emails. Pick one webhook to own this link, not both.
  'plink_1ULQHUCCw18geY15FZP1jMYR': {
    tagId: 20794225,   // "31 daily touch points"
    sequenceId: 2817543,
    extraSequenceIds: [2912029],
    label: '31 Day Connection Kit £35 (both 31s)'
  },
  'plink_1UKxm5CCw18geY154Ggi7p89': {
    tagId: 20913129,   // "womens-intensive-buyer"
    sequenceId: 2909778,  // "VIP Day, booking your day"
    label: "Women's VIP Full Day £3,000"
  },
  'plink_1UKxnLCCw18geY15bnzAIMuF': {
    tagId: 20913129,   // "womens-intensive-buyer"
    sequenceId: 2909778,
    label: "Women's VIP Half Day £1,500"
  },
  'plink_1UKxrYCCw18geY15fsIW9olR': {
    tagId: 24106223,   // "mens-intensive-buyer" (created 29 Sep 2026; men's had NO tag before this)
    sequenceId: 2909778,
    label: "Men's VIP Full Day £3,000"
  },
  'plink_1UKxsqCCw18geY15BpIdfbxX': {
    tagId: 24106223,   // "mens-intensive-buyer"
    sequenceId: 2909778,
    label: "Men's VIP Half Day £1,500"
  },
  'plink_1UKxpqCCw18geY15NEqv2tyj': {
    tagId: 20913130,   // "couples-intensive-buyer"
    sequenceId: 2909778,
    label: 'Couples VIP Full Day £5,000'
  },
  // HOW TO FEEL LIKE A WOMAN, £197, 12 places, four Wednesdays from 28 Oct 2026.
  // Added 3 Oct 2026. Checked in the Stripe dashboard the same day: this payment
  // link's metadata is {} , so session.metadata.price_id is EMPTY and the
  // PRODUCT_MAP lookup below can never match it on checkout.session.completed.
  // Without this entry a £197 buyer fell through to the generic "purchased" tag
  // (20794289) with no sequence, which means product paid for and total silence.
  // The tag and sequence already existed in Kit (created 2 Oct under the course's
  // one-day-old name "How to Be a Woman"); nothing had ever pointed at them.
  'plink_1UM5w5CCw18geY15F82LrWlz': {
    tagId: 24227628,      // "Bought: How to Feel Like a Woman"
    sequenceId: 2914293,  // "How to Feel Like a Woman: Welcome"
    label: 'How to Feel Like a Woman £197'
  },
  // WHERE DID THE TOUCH GO? the book, £17, 5 Dec 2026. Link made by Juliette,
  // buy.stripe.com/cNi8wO21Ja5a3Pv32B0co2I. A dashboard link, so the plink is the
  // key. Tag and sequence made in Kit 5 Dec 2026. The three welcome emails were
  // saved as drafts: the buyer gets nothing from the sequence until Juliette
  // publishes them in Kit. Delivery itself is the thank-you page the link
  // redirects to (thankyou-where-did-the-touch-go).
  'plink_1UjOQOCCw18geY1542p3vJlQ': {
    tagId: 26931310,      // "Bought: book (Where Did the Touch Go)"
    sequenceId: 3000986,  // "Book: Where Did the Touch Go? Welcome"
    label: 'Where Did the Touch Go? book £17'
  },
  // THE SACRED NO, £17, 17 Oct 2026 (specs/sacred-no-in-app.md R12). The
  // course moved into the app. Payment link buy.stripe.com/dRm6oG7m39162Lr6eN0co1Q,
  // plink id read from the Stripe dashboard by Juliette 17 Oct 2026. A
  // dashboard link carries no metadata.price_id, so this is the key that
  // actually matches. The PRODUCT_MAP price entry stays as the backstop.
  'plink_1UD0gtCCw18geY15E6gj9XGx': {
    tagId: 20913133,      // "sacred-no-buyer"
    sequenceId: 2885669,  // "Sacred No — Welcome"
    label: 'The Sacred No £17'
  },
  // THE SACRED NO back to £55 (18 Nov 2026, Juliette: "it was 55"). New link
  // buy.stripe.com/8x28wO8q79161HndHf0co2A, plink from her dashboard URL. The
  // £17 link above is switched off; its entry stays for old buyers' records.
  'plink_1Ud8VWCCw18geY15V1gHjPrs': {
    tagId: 20913133,      // "sacred-no-buyer"
    sequenceId: 2885669,  // "Sacred No — Welcome"
    label: 'The Sacred No £55'
  },
  // THE 3 MONTH INTENSIVE, payment plan £1,700/mo x 3. Link created by Juliette
  // 23 Oct 2026, buy.stripe.com/28EaEWayf3GM99P32B0co2r. A dashboard link, so no
  // metadata.price_id: the plink is the key. sequenceId is the welcome she
  // approved 23 Oct 2026. NOTE: Stripe does not stop this plan
  // after three payments by itself.
  // THE 3 MONTH INTENSIVE, pay in full £5,000. New link created by Juliette
  // 23 Oct 2026, buy.stripe.com/aFa00ifSz2CI2Lr5aJ0co2s, on price
  // price_1TvJihCCw18geY150fZFF1Iv. Keyed on the plink because a dashboard link
  // carries no metadata.price_id. The PRODUCT_MAP price entry stays as backstop.
  'plink_1UThdoCCw18geY15iWICtaFv': {
    tagId: 24937591,      // "Bought: 3 Month Intensive"
    sequenceId: 2941427,  // "3 Month Intensive: Welcome"
    label: '3 Month Intensive £5,000 (pay in full)'
  },
  // The Beginning, new links 24 Oct 2026 (£8,997 PIF, £3,222 x 3). Tag only for
  // now: the old welcome sequence 2825352 no longer exists in Kit. Set
  // sequenceId once "The Beginning: Welcome" is rebuilt.
  'plink_1UTszzCCw18geY15tWcXFDIo': {
    tagId: 20794305,   // "the beginning"
    sequenceId: 2942261,  // "The Beginning: Welcome" (rebuilt 24 Oct 2026)
    label: 'The Beginning £8,997 (pay in full)'
  },
  'plink_1UTt4pCCw18geY15560fTMsf': {
    tagId: 20794305,   // "the beginning"
    sequenceId: 2942261,  // "The Beginning: Welcome" (rebuilt 24 Oct 2026)
    label: 'The Beginning £3,222 x 3 (payment plan)'
  },
  'plink_1UThP0CCw18geY15zZHeEcsQ': {
    tagId: 24937591,      // "Bought: 3 Month Intensive"
    sequenceId: 2941427,  // "3 Month Intensive: Welcome" (approved 23 Oct 2026)
    label: '3 Month Intensive £1,700/mo x 3'
  },
};

// App entitlement by PAYMENT LINK, the fallback for PRACTICE_APP_DECK_TYPES.
const PAYMENT_LINK_APP_DECKS = {
  'plink_1ULQ4yCCw18geY15H3JjWZcy': '31-touch-points', // 31 Touch Points £27, buy.stripe.com/7sYeVceOvgtydq5av30co2o
  // 31 Day Connection Kit £35: both 31s together. This grants the app half.
  // The cards half is granted by the cards app's own webhook, keyed on the
  // same payment link. buy.stripe.com/fZu5kC0XFfpuadT32B0co2p
  'plink_1ULQHUCCw18geY15FZP1jMYR': '31-touch-points',
  // The Sacred No £17, buy.stripe.com/dRm6oG7m39162Lr6eN0co1Q (17 Oct 2026).
  'plink_1UD0gtCCw18geY15E6gj9XGx': 'sacred-no',
  'plink_1Ud8VWCCw18geY15V1gHjPrs': 'sacred-no', // The Sacred No £55, buy.stripe.com/8x28wO8q79161HndHf0co2A (18 Nov 2026)
  // The Touch Map £197, buy.stripe.com/aFaaEWfSz916eu9bz70co2e (29 Oct 2026,
  // links from Juliette's Stripe links doc). The Couples £297 link opens the
  // same app product, so a couples buyer is never left with nothing.
  'plink_1UL6EFCCw18geY15XlehyUTm': 'touch-map',
  'plink_1UL6EyCCw18geY15vqERbKhf': 'touch-map', // The Touch Map Couples £297, buy.stripe.com/fZueVcayf6SY4Tz9qZ0co2f
};

const PRODUCT_MAP = {
  // SCRUMPTIOUS CONFESSIONS £97 a month (12 Nov 2026), buy.stripe.com/6oU4gydKrgtybhXcDb0co2y
  // (plink_1UavMcCCw18geY15Ook0CqRG). Subscription, so it is tagged by invoice.paid,
  // which reads this price off the invoice line: tag every month, welcome email on
  // the first invoice only. App access is NOT granted from this webhook: the
  // practice app's own webhook extends it month by month on the same price, so
  // access ends when payments stop. Never add it to PRACTICE_APP_DECK_TYPES or
  // PAYMENT_LINK_APP_DECKS, which grant for ever.
  'price_1UaYZICCw18geY15j9xNbIhd': {
    tagId: 25769563,      // "Scrumptious Confessions: Member"
    sequenceId: 2968362,  // "Scrumptious Confessions: Welcome", email 10583425
    label: 'Scrumptious Confessions £97/month'
  },
  // THE 3 MONTH INTENSIVE, pay in full £5,000, buy.stripe.com/dRm5kC21Jb9e99P0Ut0co1C.
  // Created 6 Jul 2026 (as the 2 Month Intensive) WITH metadata.price_id, so the
  // price id is the key. Renamed in Stripe and made buy-now on the page 23 Oct 2026.
  'price_1TvJihCCw18geY150fZFF1Iv': {
    tagId: 24937591,      // "Bought: 3 Month Intensive"
    sequenceId: 2941427,  // "3 Month Intensive: Welcome" (approved 23 Oct 2026)
    label: '3 Month Intensive £5,000 (pay in full)'
  },
  // SEQUENCE IDs REWIRED 6 July PM: Kit's original template sequences (2812532/33/34/91)
  // were deleted or repurposed during the paste-in. Nulls below = no sequence exists in
  // Kit yet for that product; fill in as Kiera creates them from the Paste Pack.
  'price_1Tlpu0CCw18geY15b8J3jlBW': {
    tagId: 20794257,   // "10touchrituals"
    sequenceId: 2818643,  // "10 Touch Rituals Welcome" (built 7 Jul, delivery email sends immediately)
    label: '10 Touch Rituals £7'
  },
  'price_1TlpvDCCw18geY15wlpzVg4f': {
    tagId: 20794225,   // "31 daily touch points"
    sequenceId: 2817543,  // "31 Daily Touch Points" delivery (subject fixed + wired 18 Jul 2026)
    label: '31 Daily Touch Points £19 (tripwire)'
  },
  'price_1TiBhLCCw18geY15dLECqNFr': {
    tagId: 20794225,   // "31 daily touch points"
    sequenceId: 2817543,  // "31 Daily Touch Points" delivery, wired 18 Jul 2026
    label: '31 Daily Touch Points £27 (standalone)'
  },
  'price_1TghjICCw18geY15V4AkohbE': {
    tagId: 20794281,   // "touchpoint"
    sequenceId: 2812535,  // "Touch Point" — welcome (Telegram link) + live-session reminders + nurture, fixed 7 Jul
    label: 'Touch Point Membership £97/mo (grandfathered)'
  },
  // The CURRENT Touch Point price. Added 16 Jul 2026 — it was missing, so every
  // £197 buyer fell through to the generic "purchased" fallback instead of being
  // tagged touchpoint. Existing members stay on the £97 price above for life.
  'price_1TrYixCCw18geY15CL2uxb6v': {
    tagId: 20794281,   // "touchpoint"
    sequenceId: 2812535,  // "Touch Point"
    label: 'Touch Point Membership £197/mo'
  },
  'price_1TnxAqCCw18geY153w22a2Ye': {
    tagId: 20794292,   // "the unspoken distance"
    sequenceId: 2817577,  // "The Unspoken Distance"
    label: 'Unspoken Distance £97 (CURRENT, confirmed by Juliette 7 Aug 2026)'
  },
  // CURRENT price, changed to £77 (31 Jul 2026), new Payment Link.
  'price_1TzO4DCCw18geY15u7X9j7iw': {
    tagId: 20794292,   // "the unspoken distance"
    sequenceId: 2817577,  // "The Unspoken Distance"
    label: 'Unspoken Distance £77 (DEAD, lived about an hour on 31 Jul-1 Aug 2026)'
  },
  'price_1TnwwmCCw18geY15egD5h7Fr': {
    tagId: 20794295,   // "the communication reboot kit"
    sequenceId: 2826769,  // "Communication Reboot Kit — Welcome", wired 14 Jul
    label: 'Communication Reboot Kit £37'
  },
  'price_1TqqcmCCw18geY15FjLGqM2q': {
    tagId: 20794295,   // "the communication reboot kit"
    sequenceId: 2826769,  // "Communication Reboot Kit — Welcome", wired 14 Jul
    label: 'Communication Reboot Kit £17 (When She Goes Quiet tripwire)'
  },
  'price_1To2MZCCw18geY15DzT0iv5A': {
    tagId: 20794287,   // "essence day sept 26"
    sequenceId: null,  // no CONNECT sequence in Kit yet
    label: 'CONNECT With Essence £247'
  },
  'price_1Tpr13CCw18geY15W6ooICYF': {
    tagId: 20794312,   // "one touch"
    sequenceId: 2820368,  // "One Touch — Welcome" — published + live, confirmed 8 Jul
    label: 'One Touch £97 (old price, existing buyers + Pleasure Bundle stay on this sequence, untouched)'
  },
  // NEW price, added 1 Aug 2026. Separate tag + separate sequence so £97 and £197
  // buyers never share an email experience.
  'price_1TzdQNCCw18geY15eh9S2uOe': {
    tagId: 21778330,   // "one-touch-197"
    sequenceId: 2846629,  // "One Touch £197 — Welcome + Room Funnel"
    label: 'One Touch £197'
  },
  // ─── THE BEGINNING ──────────────────────────────────────────────────────────
  'price_1Tp740CCw18geY15gg4z1oEg': {
    tagId: 20794305,   // "the beginning"
    sequenceId: 2825352,  // "The Beginning — Welcome" (booking links, wired 13 Jul)
    label: 'The Beginning £8,997 (full payment)'
  },
  'price_1Tp748CCw18geY15wQ4wP9CY': {
    tagId: 20794305,   // "the beginning"
    sequenceId: 2825352,  // "The Beginning — Welcome" (booking links, wired 13 Jul)
    label: 'The Beginning £4,499 x 2 (payment plan)'
  },
  // ─── PRACTITIONERS ──────────────────────────────────────────────────────────
  'price_1Tp3fMCCw18geY15GgRINCbd': {
    tagId: 20907215,   // "practitioners-app"
    sequenceId: 2817569,  // "Cards App access" — the practitioner access email
    label: 'Practitioners App Access £25'
  },
  // ─── PATTERN SESSION ────────────────────────────────────────────────────────
  'price_1TpnUaCCw18geY15x9owuBBk': {
    tagId: 20896797,   // "pattern-session-buyer"
    sequenceId: 2818645,  // "Pattern Session Confirmation" (built 7 Jul, booking email sends immediately)
    label: 'Relationship Pattern Session £597'
  },
  // ─── INTENSIVES + THE ROOM (Ivorey replacements, 6 July 2026) ───────────────
  'price_1TqA2jCCw18geY15gV5ALKWx': {
    tagId: 20913129,   // "womens-intensive-buyer"
    sequenceId: null,
    label: "Women's Intensive £2,000 (online)"
  },
  'price_1TqA2oCCw18geY15gUN8eDpy': {
    tagId: 20913129,   // "womens-intensive-buyer"
    sequenceId: null,
    label: "Women's Intensive £4,000 (in person)"
  },
  'price_1TqA2rCCw18geY15fixLVYeB': {
    tagId: 20913130,   // "couples-intensive-buyer"
    sequenceId: null,
    label: 'Couples Intensive £3,333 (online)'
  },
  'price_1TqA2xCCw18geY15vu3C8DOs': {
    tagId: 20913130,   // "couples-intensive-buyer"
    sequenceId: null,
    label: 'Couples Intensive £6,000 (in person)'
  },
  'price_1TqA31CCw18geY15LHopiNWx': {
    tagId: 20913131,   // "womens-six-week-buyer"
    sequenceId: 2825355,  // "Women's Six-Week — Welcome" (booking link, wired 13 Jul)
    label: "Women's 6-Week Intensive £4,497"
  },
  'price_1TqA34CCw18geY15O4rXtodc': {
    tagId: 20913132,   // "the-room-member"
    sequenceId: 2825351,  // "The Room — Welcome" (wired 13 Jul)
    label: 'The Room £3,000 (pay in full)'
  },
  'price_1TqA37CCw18geY15UVa15ctp': {
    tagId: 20913132,   // "the-room-member"
    sequenceId: 2825351,  // "The Room — Welcome" (wired 13 Jul)
    label: 'The Room £1,500 x 2 (payment plan — cancel sub after 2)'
  },
  'price_1TqA3BCCw18geY15myzAp0Xy': {
    tagId: 20913132,   // "the-room-member"
    sequenceId: 2825351,  // "The Room — Welcome" (wired 13 Jul)
    label: 'The Room £1,000 x 3 (payment plan — cancel sub after 3)'
  },
  'price_1TqAOtCCw18geY15eIBYrJnE': {
    tagId: 20913132,   // "the-room-member"
    sequenceId: 2825351,  // "The Room — Welcome" (wired 13 Jul)
    label: 'The Room: Held (VIP) £5,000 (pay in full)'
  },
  'price_1TqAOxCCw18geY157k8z790r': {
    tagId: 20913132,   // "the-room-member"
    sequenceId: 2825351,  // "The Room — Welcome" (wired 13 Jul)
    label: 'The Room: Held (VIP) £2,500 x 2 (payment plan — cancel sub after 2)'
  },
  // ─── SACRED NO + REPAIR KIT ─────────────────────────────────────────────────
  'price_1TqA3ECCw18geY15UMO40IWX': {
    tagId: 20913133,   // "sacred-no-buyer"
    sequenceId: null,
    label: 'The Sacred No £55'
  },
  'price_1TqA3HCCw18geY15tlkswswP': {
    tagId: 20913134,   // "repair-kit-buyer"
    sequenceId: 2820134,  // "Repair Kit — Welcome" (portal link + access word repair2026), wired 8 Jul
    label: 'Romantic Relationship Repair Kit £27 (archived price)'
  },
  'price_1TytXjCCw18geY154fo0Aof0': {
    tagId: 20913134,   // "repair-kit-buyer"
    sequenceId: 2820134,  // "Repair Kit — Welcome"
    label: 'Romantic Relationship Repair Kit £31'
  },
  // ─── CARDS DIGITAL ──────────────────────────────────────────────────────────
  'price_1TOxLhCCw18geY15bLrNioHw': {
    tagId: 20896673,   // "cards-trust-repair"
    sequenceId: 2817582,  // "Cards Buyer Welcome"
    label: 'Trust & Repair Cards £15'
  },
  'price_1TOJatCCw18geY15HbPQTtH7': {
    tagId: 20896674,   // "cards-one-deck"
    sequenceId: 2817582,  // "Cards Buyer Welcome"
    label: 'One Core Deck Cards £35'
  },
  'price_1TiBwtCCw18geY15OsJnUNMV': {
    tagId: 20896675,   // "cards-full-bundle"
    sequenceId: 2817582,  // "Cards Buyer Welcome"
    label: 'Cards Full Bundle £55'
  },
  'price_1Tq7PiCCw18geY15kgJMkb6E': {
    tagId: 20907435,   // "cards-complete-set"
    sequenceId: null,
    label: 'Cards Complete the Set £40 (T&R owners)'
  },
  'price_1Tq7PpCCw18geY15ojeYpePd': {
    tagId: 20907435,   // "cards-complete-set"
    sequenceId: null,
    label: 'Cards Complete the Set £20 (single deck owners)'
  },
  'price_1Tq7jRCCw18geY155S5mNiMG': {
    tagId: 20907435,   // "cards-complete-set"
    sequenceId: null,
    label: 'Cards Complete the Set £45 (email offer, T&R owners)'
  },
  'price_1Tq7jUCCw18geY15Rgrwliu9': {
    tagId: 20907435,   // "cards-complete-set"
    sequenceId: null,
    label: 'Cards Complete the Set £25 (email offer, single deck owners)'
  },
  // ─── CARDS APP CHECKOUT (couplecards.netlify.app in-app purchases) ──────────
  'price_1TFAH4CCw18geY15TMvJo2Vv': {
    tagId: 20911186,   // "cards-touch-languages"
    sequenceId: 2817582,  // "Cards Buyer Welcome" — the live price the app's STRIPE_TOUCH_LANGUAGES_PRICE_ID points at, wired 14 Jul
    label: 'Touch Languages deck £35 (app, live price)'
  },
  'price_1TOJbnCCw18geY15CjoyXpdr': {
    tagId: 20911186,   // "cards-touch-languages"
    sequenceId: 2817582,  // "Cards Buyer Welcome"
    label: 'Touch Languages deck £35 (app, old price)'
  },
  'price_1TOJaDCCw18geY15CKuWkE1z': {
    tagId: 20896674,   // "cards-one-deck"
    sequenceId: 2817582,  // "Cards Buyer Welcome"
    label: 'Family & Friends deck £35 (app)'
  },
  'price_1TOxGfCCw18geY15mESPCeFC': {
    tagId: 20896675,   // "cards-full-bundle"
    sequenceId: 2817582,  // "Cards Buyer Welcome"
    label: 'Cards Full Set £75 (app, old price still active)'
  },
  'price_1U2Y1pCCw18geY15Z86eCGRp': {
    tagId: 22390236,   // "cards-holiday-survival"
    sequenceId: 2817582,  // "Cards Buyer Welcome"
    label: 'Holiday Survival Kit £12 (app)'
  },
  // ─── PHYSICAL CARDS (shipped) ───────────────────────────────────────────────
  'price_1Tq9COCCw18geY15l19M8pis': {
    tagId: 20912672,   // "physical-cards-buyer"
    sequenceId: null,
    label: 'Physical Cards single deck £47'
  },
  'price_1Tq9CYCCw18geY15BQISoldJ': {
    tagId: 20912672,   // "physical-cards-buyer"
    sequenceId: null,
    label: 'Physical Cards Touch Languages £47'
  },
  'price_1Tq9CcCCw18geY15kDbDH8fv': {
    tagId: 20912672,   // "physical-cards-buyer"
    sequenceId: null,
    label: 'Physical Cards 2-deck bundle £77'
  },
  'price_1Tq9CfCCw18geY151w171G6I': {
    tagId: 20912672,   // "physical-cards-buyer"
    sequenceId: null,
    label: 'Physical Cards all three £111'
  },
  // ─── CANDLES (shipped) ──────────────────────────────────────────────────────
  'price_1Tq9CmCCw18geY1567KBbH0X': {
    tagId: 20912673,   // "candles-buyer"
    sequenceId: null,
    label: 'Scrumptious Candle £35'
  },
  'price_1Tq9CtCCw18geY15uN6irdOk': {
    tagId: 20912673,   // "candles-buyer"
    sequenceId: null,
    label: 'Pleasure Candle £35'
  },
  // ─── ADDED 16 Jul 2026 — live prices that existed in Stripe but were missing
  // from this map, so their buyers were landing on the generic "purchased" tag.
  // price_1Tqs53CCw18geY15u8MDw3OW (£27) retired 7 Sept 2026, Juliette dropped the price to £17
  // and created a new Payment Link (buy.stripe.com/dRm6oG7m39162Lr6eN0co1Q) rather than editing
  // the old one in place, so the old link is now dead and this is the live price going forward.
  'price_1UD0f6CCw18geY15BCSTDIlW': {
    tagId: 20913133,   // "sacred-no-buyer"
    sequenceId: 2885669,  // "Sacred No — Welcome", wired 7 Sept 2026, real delivery at last
    label: 'The Sacred No £17'
  },
  'price_1TqqjCCCw18geY15dCXrlEjD': {
    tagId: 20794225,   // "31 daily touch points"
    sequenceId: 2817543,  // "31 Daily Touch Points" delivery, wired 18 Jul 2026
    label: '31 Daily Touch Points £31 (full price)'
  },
  'price_1TpppKCCw18geY15ZS2JxY4R': {
    tagId: 20895627,   // "confidence-magazine-reader"
    sequenceId: null,
    label: 'Free — Confidence Magazine readers'
  },
  // ─── HOW TO FEEL LIKE A WOMAN ───────────────────────────────────────────────
  // The real price behind payment link plink_1UM5w5CCw18geY15F82LrWlz. That link
  // sets NO metadata.price_id today, so the PAYMENT_LINK_PRODUCTS entry above is
  // the one actually doing the work. This entry is here so that if the link is
  // ever given metadata.price_id, or rebuilt, the buyer still lands correctly.
  'price_1UM5nVCCw18geY156Vq5ASOC': {
    tagId: 24227628,      // "Bought: How to Feel Like a Woman"
    sequenceId: 2914293,  // "How to Feel Like a Woman: Welcome"
    label: 'How to Feel Like a Woman £197'
  },
  // ─── THE ROOM SPECIAL PRICE £2,000 (until 2 Aug 2026) — no discount code, fixed-price ─
  // Pay-in-full (one-time): tags via checkout.session.completed, so the payment link MUST
  // have metadata.price_id set to this id, otherwise it falls through to "purchased".
  'price_1Tw2JzCCw18geY157VQof2ka': {
    tagId: 20913132,   // "the-room-member"
    sequenceId: 2825351,  // "The Room — Welcome"
    label: 'The Room £2,000 SPECIAL (pay in full, until 2 Aug)'
  },
  // Split 2 x £1,000 (subscription): tags via invoice.paid, which reads the price off the
  // invoice line directly, so this works with or without link metadata. Guard caps at 2.
  'price_1Tw2K3CCw18geY15qSzUUHar': {
    tagId: 20913132,   // "the-room-member"
    sequenceId: 2825351,  // "The Room — Welcome"
    label: 'The Room £2,000 SPECIAL (2 x £1,000 split, until 2 Aug)'
  },
  // ─── THE ROOM: HELD (VIP) SPECIAL £4,000 (until 2 Aug 2026) — no discount code ─
  // Both one-time links: tag via checkout.session.completed. Each payment link has
  // metadata.price_id set to its own price id (set 26 Jul in the dashboard).
  // £4,000 pay in full → https://buy.stripe.com/4gM8w07m391671H32B0co1F
  'price_1TxS3jCCw18geY15uf5hUeNy': {
    tagId: 20913132,   // "the-room-member"
    sequenceId: 2825351,  // "The Room — Welcome"
    label: 'The Room: Held (VIP) £4,000 SPECIAL (pay in full, until 2 Aug)'
  },
  // £1,500 deposit (one-time). Balance £2,500 sent as a separate invoice for month 2.
  // → https://buy.stripe.com/00w28q2lJ0uAbhXbz70co1G
  'price_1TxS9KCCw18geY15Xejq8vzw': {
    tagId: 20913132,   // "the-room-member"
    sequenceId: 2825351,  // "The Room — Welcome"
    label: 'The Room: Held (VIP) £1,500 deposit SPECIAL (until 2 Aug; £2,500 balance invoiced)'
  },
  // Older Room prices still active in Stripe alongside the current set above.
  'price_1TglgLCCw18geY15NHxSd4BM': {
    tagId: 20913132,   // "the-room-member"
    sequenceId: 2825351,
    label: 'The Room £1,500 x 2 (legacy price)'
  },
  'price_1TglgLCCw18geY15kXKqpkt1': {
    tagId: 20913132,
    sequenceId: 2825351,
    label: 'The Room £1,500 x 2 (legacy price)'
  },
  'price_1Tglg9CCw18geY151y8VmYyv': {
    tagId: 20913132,
    sequenceId: 2825351,
    label: 'The Room £1,000 x 3 (legacy price)'
  },
  'price_1Tglg9CCw18geY15UroD3o1s': {
    tagId: 20913132,
    sequenceId: 2825351,
    label: 'The Room £1,500 x 2 (legacy price)'
  }
};

async function addToKit(email, firstName, tagId, sequenceId, apiKey, phone, extraSequenceIds) {
  const headers = {
    'X-Kit-Api-Key': apiKey,
    'Content-Type': 'application/json',
    'Accept': 'application/json'
  };

  // 1. Ensure subscriber exists + stamp lead stage as Buyer (top of the CRM ladder).
  // Phone (collected at Stripe checkout) is written to the Kit "phone" custom field
  // when present — never blanked when absent, so a renewal without phone can't wipe it.
  const fields = { lead_stage: 'Buyer' };
  if (phone) fields.phone = phone;
  await fetch(`${KIT_V4}/subscribers`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ email_address: email, first_name: firstName || '', fields })
  });

  // 2. Apply product tag
  if (tagId) {
    await fetch(`${KIT_V4}/tags/${tagId}/subscribers`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ email_address: email })
    });
  }

  // 2b. Apply the rolled-up Buyer tag on every purchase (product tag stays too)
  await fetch(`${KIT_V4}/tags/${BUYER_TAG_ID}/subscribers`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ email_address: email })
  });

  // 3. Enrol in welcome sequence
  if (sequenceId) {
    await fetch(`${KIT_V4}/sequences/${sequenceId}/subscribers`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ email_address: email })
    });
  }

  // 3b. Any ADDITIONAL sequences this product runs alongside its welcome.
  // Added 1 Oct 2026 for 31 Touch Points, which has a one-off welcome AND a
  // thirty-one email daily drip. One product, two sequences, so the single
  // sequenceId above was not enough. Each is wrapped so one failing cannot
  // stop the others.
  for (const extraId of extraSequenceIds || []) {
    try {
      await fetch(`${KIT_V4}/sequences/${extraId}/subscribers`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ email_address: email })
      });
    } catch (err) {
      console.error(`Could not enrol ${email} in sequence ${extraId}:`, err);
    }
  }
}

// ─── PAYMENT NOTIFICATIONS ──────────────────────────────────────────────────
// specs/stripe-payment-notifications.md. Tells Juliette what a payment IS the
// moment it lands, via Telegram, instead of Stripe's default "£97.00, no
// context" receipt email.
//
// R3: called AFTER the Kit work above has already completed, wrapped so it
// can never break the payment flow — same pattern as grantPracticeAppEntitlement.
// If Telegram is down or the env vars are missing, the buyer is still tagged
// and still enrolled; this function only ever logs, never throws.
//
// warm-leads-crm.md R6: for identified purchases, look up whether this email
// already has a Warm=true row in the Warm Leads CRM Notion database. If so,
// the buyer was already warm before this purchase — that's the "Andrea
// insight" (found out days later that a buyer had already taken the quiz).
// Wrapped exactly like the rest of this function: on any failure, the
// message still sends, just without the extra line.
const WARM_LEADS_DB_ID = '2c0d25b0-f844-494a-9e46-9d1031666a4f';

async function lookupWarmStatus(email) {
  const notionKey = process.env.NOTION_API_KEY;
  if (!notionKey) return null;
  try {
    const res = await fetch(`https://api.notion.com/v1/databases/${WARM_LEADS_DB_ID}/query`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${notionKey}`,
        'Notion-Version': '2022-06-28',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        filter: { property: 'Email', rich_text: { equals: email } },
        page_size: 1,
      }),
    });
    if (!res.ok) return null;
    const data = await res.json();
    const page = data?.results?.[0];
    if (!page) return null;
    const isWarm = page.properties?.Warm?.checkbox === true;
    if (!isWarm) return null;
    const pattern = page.properties?.Pattern?.select?.name || null;
    const lastOpened = page.properties?.['Last email opened']?.date?.start || null;
    let daysSinceOpen = null;
    if (lastOpened) {
      daysSinceOpen = Math.max(0, Math.floor((Date.now() - new Date(lastOpened).getTime()) / 86400000));
    }
    return { pattern, daysSinceOpen };
  } catch (err) {
    console.error('lookupWarmStatus: unexpected error (notification still sends without it)', err);
    return null;
  }
}

async function notifyPayment({ label, amountPence, subtotalPence, currency, email, firstName, kind, identified, priceId, paymentLink }) {
  try {
    const botToken = process.env.TELEGRAM_BOT_TOKEN;
    const chatId = process.env.TELEGRAM_CHAT_ID;
    if (!botToken || !chatId) {
      console.log('notifyPayment: TELEGRAM_BOT_TOKEN / TELEGRAM_CHAT_ID not set — skipped');
      return;
    }

    const paid = Number(amountPence || 0);
    const listed = Number(subtotalPence || 0);
    // A discount or 100% code makes amount_total 0, which on its own reads as
    // if nothing was sold. Show what the deck is worth alongside what was paid.
    const amount = (listed > paid)
      ? `£${(paid / 100).toFixed(2)} (was £${(listed / 100).toFixed(2)}, code used)`
      : `£${(paid / 100).toFixed(2)}`;
    const who = `${firstName || ''} · ${email}`.trim().replace(/^·\s*/, '');

    let text;
    if (!identified) {
      // R4: unidentified, deliberately loud — names the fix, because this is
      // the message that needs acting on.
      text =
        `⚠️ ${amount} · UNIDENTIFIED\n` +
        `${who}\n` +
        `Tagged "purchased" only. No product tag, no sequence.\n` +
        `price_id: ${priceId || '(empty)'}\n` +
        `payment_link: ${paymentLink || '(none)'}\n` +
        `Fix: add that payment_link to PAYMENT_LINK_LABELS, or set metadata.price_id on the link.`;
    } else if (kind === 'renewal') {
      text =
        `${amount} · ${label}\n` +
        `${who}\n` +
        `Renewal, not a new member`;
    } else {
      // kind === 'purchase' or 'first invoice'
      const line = kind === 'first invoice' ? 'First invoice, new member' : 'New purchase';
      text = `${amount} · ${label}\n${who}\n${line}`;

      // warm-leads-crm.md R6
      const warm = await lookupWarmStatus(email);
      if (warm) {
        const patternPart = warm.pattern ? `, Pattern: ${warm.pattern}` : '';
        const openPart = warm.daysSinceOpen !== null
          ? `, last opened an email ${warm.daysSinceOpen === 0 ? 'today' : warm.daysSinceOpen + ' day' + (warm.daysSinceOpen === 1 ? '' : 's') + ' ago'}`
          : '';
        text += `\nWas warm — took the quiz${patternPart}${openPart}.`;
      }
    }

    const res = await fetch(`https://api.telegram.org/bot${botToken}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id: chatId, text }),
    });
    if (!res.ok) {
      console.error('notifyPayment: Telegram send failed', await res.text());
    }
  } catch (err) {
    // R3: never let a notification failure affect the payment flow.
    console.error('notifyPayment: unexpected error (Kit tagging above is unaffected)', err);
  }
}

// ─── META CONVERSIONS API (added 5 Nov 2026, Edward ads setup) ───────────────
// Tells Meta about every paid checkout from the server, so ads can learn who buys
// even when the browser pixel is blocked or the visitor never gave cookie consent.
// Dataset 890672130717294 ("Juliette Karaman-van Schaardenburg", in her business
// portfolio). Token lives in Netlify env META_CAPI_TOKEN (Juliette put it there;
// never in code). event_id = Checkout Session id, the same id the thank-you page
// pixel uses, so Meta counts a sale once even when both report it.
// Test mode: while env META_CAPI_TEST_CODE is set, events go to Events Manager >
// Test events only (and £0 test buys are included so a 100% code can be used).
// Never throws, never delays delivery for long: 4 second cap, errors only logged.
const META_DATASET_ID = '890672130717294';
function sha256(v) { return crypto.createHash('sha256').update(String(v).trim().toLowerCase()).digest('hex'); }
async function sendMetaPurchase(session, label) {
  const token = process.env.META_CAPI_TOKEN;
  if (!token || !session) return;
  const testCode = process.env.META_CAPI_TEST_CODE || '';
  const paid = Number(session.amount_total || 0);
  if (!paid && !testCode) return; // a 100% code is not a sale
  const d = session.customer_details || {};
  const user_data = {};
  if (d.email) user_data.em = [sha256(d.email)];
  if (d.email) user_data.external_id = [sha256(d.email)];
  if (d.phone) user_data.ph = [sha256(String(d.phone).replace(/[^0-9]/g, ''))];
  const first = (d.name || '').split(' ')[0];
  if (first) user_data.fn = [sha256(first)];
  if (d.address?.country) user_data.country = [sha256(d.address.country)];
  const pence = paid || Number(session.amount_subtotal || 0);
  const body = {
    data: [{
      event_name: 'Purchase',
      event_time: Math.floor(Date.now() / 1000),
      event_id: session.id,
      action_source: 'website',
      event_source_url: 'https://feelfullyyou.com/',
      user_data,
      custom_data: { value: pence / 100, currency: String(session.currency || 'gbp').toUpperCase(), content_name: label || 'Feel Fully You purchase' },
    }],
  };
  if (testCode) body.test_event_code = testCode;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 4000);
  try {
    const res = await fetch(`https://graph.facebook.com/v21.0/${META_DATASET_ID}/events?access_token=${encodeURIComponent(token)}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal: ctrl.signal,
    });
    const txt = await res.text();
    console.log(`Meta CAPI ${testCode ? '(TEST) ' : ''}${res.status}: ${txt.slice(0, 300)}`);
  } catch (err) {
    console.error('Meta CAPI send failed (delivery unaffected):', err && err.message);
  } finally {
    clearTimeout(timer);
  }
}

exports.handler = async function(event) {
  if (event.httpMethod !== 'POST') {
    return { statusCode: 405, body: 'Method Not Allowed' };
  }

  const apiSecret = process.env.KIT_API_KEY || process.env.KIT_API_SECRET;
  const webhookSecret = process.env.STRIPE_WEBHOOK_SECRET;
  if (!apiSecret || !webhookSecret) {
    console.error('KIT_API_KEY or STRIPE_WEBHOOK_SECRET env var not set');
    return { statusCode: 500, body: 'Server not configured' };
  }

  // Netlify may base64-encode the request body. The Stripe signature is computed
  // over the exact raw bytes, so decode first or the HMAC will never match.
  const rawBody = event.isBase64Encoded
    ? Buffer.from(event.body || '', 'base64').toString('utf8')
    : (event.body || '');

  const sigHeader = event.headers['stripe-signature'] || '';
  if (!verifyStripeSignature(rawBody, sigHeader, webhookSecret)) {
    console.error('Invalid Stripe signature');
    return { statusCode: 400, body: 'Invalid signature' };
  }

  let stripeEvent;
  try {
    stripeEvent = JSON.parse(rawBody);
  } catch {
    return { statusCode: 400, body: 'Invalid JSON' };
  }

  // ─── SUBSCRIPTIONS (added 16 Jul 2026) ──────────────────────────────────────
  // Subscription sign-ups and renewals do NOT arrive as checkout.session.completed
  // with readable price metadata, so members were never getting tagged — that is why
  // active Touch Point subscribers sat with no `touchpoint` tag. invoice.paid carries
  // BOTH the customer email and the price, so we handle it here.
  // Tag on every invoice (Kit tagging is idempotent), but only enrol in the welcome
  // sequence on the FIRST invoice — never re-send the welcome on a monthly renewal.
  //
  // NOTE: `invoice.paid` must be enabled on the webhook endpoint in the Stripe
  // dashboard, otherwise Stripe never delivers it here.
  if (stripeEvent.type === 'invoice.paid') {
    const inv = stripeEvent.data?.object;
    const invEmail = inv?.customer_email || '';
    const invFirstName = (inv?.customer_name || '').split(' ')[0];
    const invPhone = inv?.customer_phone || '';
    const line = inv?.lines?.data?.[0];
    // Stripe moved the price location between API versions — check both shapes.
    const invPriceId = line?.price?.id || line?.pricing?.price_details?.price || '';
    let invProduct = PRODUCT_MAP[invPriceId];
    // STR payment plan (30 Nov 2026): its price id is not in PRODUCT_MAP, so name it by the
    // product on the invoice line. Tag only (the welcome is sent on checkout.session.completed),
    // and the alert reminds Juliette to cancel the subscription after the 3rd payment.
    if (!invProduct && /Scrumptious Touch Reset/i.test(line?.description || '')) {
      invProduct = { tagId: 26631335, sequenceId: null, label: 'The Scrumptious Touch Reset £555 payment (plan of 3: CANCEL in Stripe after the 3rd)' };
    }

    if (!invEmail) {
      console.error('No customer_email on invoice — skipped');
      return { statusCode: 200, body: 'No email on invoice — skipped' };
    }

    const isFirstInvoice = inv?.billing_reason === 'subscription_create';

    if (!invProduct) {
      console.log(`Unknown subscription price "${invPriceId}" for ${invEmail} — tagging as purchased`);
      await addToKit(invEmail, invFirstName, 20794289, null, apiSecret, invPhone); // "purchased"
      // Exit point 2 (row 2 of the spec's table): invoice.paid, price NOT in map — blind.
      await notifyPayment({
        amountPence: inv?.amount_paid, currency: inv?.currency, email: invEmail, firstName: invFirstName,
        identified: false, priceId: invPriceId,
      });
      return { statusCode: 200, body: JSON.stringify({ ok: true, note: 'unknown subscription price, tagged as purchased' }) };
    }

    console.log(`${invProduct.label} invoice paid (${inv?.billing_reason}) — tagging ${invEmail}`);
    await addToKit(invEmail, invFirstName, invProduct.tagId, isFirstInvoice ? invProduct.sequenceId : null, apiSecret, invPhone);
    // Exit point 1 (row 1): invoice.paid, price in map — labelled. R6: first
    // invoice reads as a new member, anything else on the subscription is a
    // renewal, so a £97 renewal never reads as a £97 sale.
    await notifyPayment({
      label: invProduct.label, amountPence: inv?.amount_paid, currency: inv?.currency,
      email: invEmail, firstName: invFirstName, identified: true,
      kind: isFirstInvoice ? 'first invoice' : 'renewal',
    });
    return { statusCode: 200, body: JSON.stringify({ ok: true, product: invProduct.label, first_invoice: isFirstInvoice }) };
  }

  // Only act on completed checkouts
  if (stripeEvent.type !== 'checkout.session.completed') {
    return { statusCode: 200, body: 'Event type ignored' };
  }

  const session = stripeEvent.data?.object;
  const email = session?.customer_details?.email || '';
  const firstName = (session?.customer_details?.name || '').split(' ')[0];
  const phone = session?.customer_details?.phone || '';

  if (!email) {
    console.error('No email in Stripe webhook payload');
    return { statusCode: 200, body: 'No email found — skipped' };
  }

  // Price ID comes through in metadata (set this in each Stripe payment link)
  const priceId = session?.metadata?.price_id || '';
  // Always present on a Payment Link checkout, and unaffected by discount codes.
  // A checkout made by the app's own button (Scrumptious Confessions, free week from doors open,
  // 19 Nov 2026) has no payment_link, so it names the link it stands for in metadata.
  const paymentLink = session?.payment_link || session?.metadata?.payment_link || '';
  // metadata.price_id first (every older product sets it), then the payment link.
  const product = PRODUCT_MAP[priceId] || PAYMENT_LINK_PRODUCTS[paymentLink];
  const linkLabel = PAYMENT_LINK_LABELS[paymentLink] || null;
  // Report the sale to Meta (5 Nov 2026). Wrapped so it can never stop delivery below.
  try { await sendMetaPurchase(session, (product && product.label) || linkLabel); } catch (e) { console.error('Meta CAPI wrapper:', e && e.message); }
  // amount_total is what was actually charged (0 on a 100% code);
  // amount_subtotal is what the deck lists at. The notifier shows both.
  const subtotal = session?.amount_subtotal;

  if (product) {
    console.log(`${product.label} purchase — adding ${email} to Kit`);
    await addToKit(email, firstName, product.tagId, product.sequenceId, apiSecret, phone, product.extraSequenceIds);

    // Grant real-account access in the Feel Fully You App, if this product's
    // content lives there. Deliberately AFTER and independent of the Kit
    // call above and wrapped so a failure here can never affect the Kit
    // tag/sequence that already succeeded (spec R3 / E3).
    // Payment-link fallback, added 30 Sep 2026 with 31 Touch Points. A Payment
    // Link created in the dashboard does not always carry metadata.price_id,
    // and Juliette can rebuild a link on a fresh price at any time, which
    // would silently stop granting app access. session.payment_link is always
    // present on a Payment Link checkout and survives discount codes, so it is
    // the safer second key. Same pattern as PAYMENT_LINK_PRODUCTS above.
    const deckType = PRACTICE_APP_DECK_TYPES[priceId] || PAYMENT_LINK_APP_DECKS[paymentLink];
    if (deckType) {
      try {
        await grantPracticeAppEntitlement(email, deckType, session.id);
      } catch (err) {
        console.error('Practice app entitlement grant failed (Kit tagging above is unaffected):', err);
      }
    }

    // 31 Days Closer order bump on the 31 Touch Points link (6 Nov 2026,
    // Juliette: "31 days closer as bump"). Stripe's cross-sell tick box adds a
    // second line item to the same checkout, but the session still carries
    // only the 31 Touch Points payment link, so without this the bump buyer
    // pays £17 and gets nothing. amount_subtotal is the list price before any
    // discount code, so £27 + £17 = 4400 means the box was ticked.
    // 31 Days Closer access is the Kit tag alone: card-engine's restore.mts
    // reads tag 23849459 and opens the cards. Same tag + welcome sequence the
    // card-engine webhook uses for a normal 31 Days Closer sale. card-engine
    // never sees this sale (it does not list the 31 Touch Points link), so no
    // double welcome.
    // 1 Jan 2027, Juliette: 31 Touch Points buyers get the cards for £10 (was £17).
    // Match the exact totals so a future, different cross-sell can't grant the cards:
    // £27 + £10 = 3700 (new buyer price) or £27 + £17 = 4400 (old price, still honoured).
    const subtotal31 = session?.amount_subtotal || 0;
    if (paymentLink === 'plink_1ULQ4yCCw18geY15H3JjWZcy' && (subtotal31 === 2700 + 1000 || subtotal31 === 2700 + 1700)) {
      try {
        console.log(`31 Days Closer bump on 31 Touch Points: tagging ${email}`);
        await addToKit(email, firstName, 23849459, 2903192, apiSecret, phone);
      } catch (err) {
        console.error('31 Days Closer bump tagging failed:', err);
      }
    }

    // The 15 Minutes After £12 bump on The Trace link (20 Nov 2026). Same reason as the
    // 31 Days Closer bump above: the cross-sell adds a line item but the session only names
    // The Trace link. £17 + £12 = 2900 list price means the box was ticked.
    // 2 Dec 2026 (Juliette: "add the 31 Touch Points there too, so it has 2 cross sells"):
    // the Trace link now has TWO cross-sells, so the old ">= 2900" test would call a
    // Trace + 31 Touch Points checkout (4400) a 15 Minutes After sale. The four possible
    // list prices are matched exactly: 1700 Trace only, 2900 + 15 Minutes After,
    // 4400 + 31 Touch Points, 5600 both.
    const traceSubtotal = session?.amount_subtotal || 0;
    const traceLink = paymentLink === 'plink_1Udy8MCCw18geY155vpQ03Qe';
    if (traceLink && (traceSubtotal === 1700 + 1200 || traceSubtotal === 1700 + 1200 + 2700)) {
      try {
        console.log(`15 Minutes After bump on The Trace: tagging ${email}`);
        await addToKit(email, firstName, 25334942, 2980390, apiSecret, phone);
      } catch (err) {
        console.error('15 Minutes After bump tagging failed:', err);
      }
    }

    // 31 Touch Points £27 cross-sell on The Trace link (2 Dec 2026). Same reason: the
    // session only names the Trace link, so the bump buyer needs the app access and the
    // same Kit tag and delivery sequences a normal 31 Touch Points buyer gets
    // (tag 20794225, welcome 2817543, daily nudges 2912029), or they pay and get nothing.
    if (traceLink && (traceSubtotal === 1700 + 2700 || traceSubtotal === 1700 + 1200 + 2700)) {
      try {
        console.log(`31 Touch Points cross-sell on The Trace: granting app and tagging ${email}`);
        await grantPracticeAppEntitlement(email, '31-touch-points', session.id);
      } catch (err) {
        console.error('31 Touch Points cross-sell app grant failed:', err);
      }
      try {
        await addToKit(email, firstName, 20794225, 2817543, apiSecret, phone, [2912029]);
      } catch (err) {
        console.error('31 Touch Points cross-sell tagging failed:', err);
      }
    }

    // 31 Touch Points £27 cross-sell on The Steer link (21 Dec 2026, Juliette). Same reason
    // and same delivery as on The Trace link. £7 + £27 = 3400 list price means the box was ticked.
    const steerBump = paymentLink === 'plink_1UiBX7CCw18geY15GzLdF24O' && subtotal === 700 + 2700;
    if (steerBump) {
      try {
        console.log(`31 Touch Points cross-sell on The Steer: granting app and tagging ${email}`);
        await grantPracticeAppEntitlement(email, '31-touch-points', session.id);
      } catch (err) {
        console.error('31 Touch Points cross-sell app grant failed:', err);
      }
      try {
        await addToKit(email, firstName, 20794225, 2817543, apiSecret, phone, [2912029]);
      } catch (err) {
        console.error('31 Touch Points cross-sell tagging failed:', err);
      }
    }

    // The Trace £17 cross-sell on The Steer link (1 Jan 2027, Juliette: the Steer checkout
    // now offers The Trace instead of 31 Touch Points). £7 + £17 = 2400 list price means the
    // box was ticked. Exact match only, so the old £7 + £27 = 3400 (31 Touch Points) test
    // above keeps working and a different future cross-sell can't grant The Trace. The Trace
    // has no app deck: a normal Trace sale is the Kit tag and welcome sequence only
    // (PAYMENT_LINK_PRODUCTS, plink_1Udy8MCCw18geY155vpQ03Qe), so this gives exactly that.
    const steerTraceBump = paymentLink === 'plink_1UiBX7CCw18geY15GzLdF24O' && subtotal === 700 + 1700;
    if (steerTraceBump) {
      try {
        const traceProduct = PAYMENT_LINK_PRODUCTS['plink_1Udy8MCCw18geY155vpQ03Qe'];
        console.log(`The Trace cross-sell on The Steer: tagging ${email}`);
        await addToKit(email, firstName, traceProduct.tagId, traceProduct.sequenceId, apiSecret, phone, traceProduct.extraSequenceIds);
      } catch (err) {
        console.error('The Trace cross-sell on The Steer tagging failed:', err);
      }
    }

    // STR VIP Half Day £1,000 cross-sell on the STR pay-in-full link (30 Nov 2026).
    // £1,497 + £1,000 = 249700 list price means the box was ticked.
    // Also on the payment plan link (30 Nov 2026): first invoice £555 + £1,000 = 155500.
    const strVipBump =
      (paymentLink === 'plink_1UhUxfCCw18geY15RuFYtJfq' && (session?.amount_subtotal || 0) >= 149700 + 100000) ||
      (paymentLink === 'plink_1UhV3vCCw18geY15ik08XgDG' && (session?.amount_subtotal || 0) >= 55500 + 100000);
    if (strVipBump) {
      try {
        console.log(`STR VIP Half Day cross-sell: tagging ${email}`);
        await addToKit(email, firstName, 26631336, 2992478, apiSecret, phone);
      } catch (err) {
        console.error('STR VIP Half Day cross-sell tagging failed:', err);
      }
    }

    // Exit point 3 (row 3): checkout.session.completed, metadata.price_id in map — labelled.
    await notifyPayment({
      label: product.label, amountPence: session?.amount_total, subtotalPence: subtotal,
      currency: session?.currency, email, firstName, identified: true, kind: 'purchase',
      paymentLink,
    });

    return { statusCode: 200, body: JSON.stringify({ ok: true, product: product.label }) };
  }

  // Fallback for cards-app checkouts (couplecards.netlify.app): those sessions carry
  // no price_id metadata, so match on the amount paid. Only unambiguous cards amounts.
  // NOTE: if a future non-cards product shares one of these amounts, give its payment
  // link metadata.price_id and PRODUCT_MAP wins before this fallback is reached.
  const AMOUNT_MAP = {
    1500: { tagId: 20896673, label: 'Cards £15 by amount (Trust & Repair)' },
    3500: { tagId: 20896674, label: 'Cards £35 by amount (single deck)' },
    5500: { tagId: 20896675, label: 'Cards £55 by amount (full set)' },
    7500: { tagId: 20896675, label: 'Cards £75 by amount (old app full set)' }
  };
  const amountMatch = session?.currency === 'gbp' ? AMOUNT_MAP[session?.amount_total] : null;
  if (amountMatch) {
    console.log(`${amountMatch.label} — adding ${email} to Kit`);
    await addToKit(email, firstName, amountMatch.tagId, null, apiSecret, phone);
    // Exit point 4 (row 4): checkout.session.completed, matched on amount (cards app) — labelled.
    await notifyPayment({
      label: linkLabel || amountMatch.label, amountPence: session?.amount_total,
      subtotalPence: subtotal, currency: session?.currency,
      email, firstName, identified: true, kind: 'purchase', paymentLink,
    });
    return { statusCode: 200, body: JSON.stringify({ ok: true, product: amountMatch.label }) };
  }

  // Fallback: tag as unknown purchaser so nobody is lost
  console.log(`Unknown price_id "${priceId}" for ${email} — tagging as purchased`);
  await addToKit(email, firstName, 20794289, null, apiSecret, phone); // "purchased" tag
  // Exit point 5 (row 5): checkout.session.completed, price unknown.
  // The Kit tagging above is unchanged, but if the payment link is one we know
  // by name, the notification says what was bought instead of "UNIDENTIFIED".
  // This is the path every cards purchase takes, because the cards links carry
  // no metadata.price_id and their Kit tagging lives in the card-engine webhook.
  const lastResort = LAST_RESORT_LABEL_BY_PENCE[session?.amount_subtotal] || null;
  const fallbackLabel = linkLabel || lastResort;
  await notifyPayment({
    label: fallbackLabel || undefined,
    amountPence: session?.amount_total, subtotalPence: subtotal,
    currency: session?.currency, email, firstName,
    identified: Boolean(fallbackLabel), kind: 'purchase', priceId, paymentLink,
  });
  return { statusCode: 200, body: JSON.stringify({ ok: true, note: 'unknown product, tagged as purchased' }) };
};

// Shared with ghl-sale.js, so a GHL sale is recorded by exactly the same code.
exports.addToKit = addToKit;
exports.grantPracticeAppEntitlement = grantPracticeAppEntitlement;
