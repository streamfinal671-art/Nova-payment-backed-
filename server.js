const express = require('express');
const axios = require('axios');
const cors = require('cors');
const crypto = require('crypto');
const PRICING = require('./pricing.config');

const app = express();

app.use(cors({
  origin: '*',
  methods: ['GET', 'POST', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization']
}));

app.use(express.json({
  verify: (req, res, buf) => {
    req.rawBody = buf.toString('utf8');
  }
}));

const PAYSTACK_SECRET = (
  process.env.PAYSTACK_SECRET_KEY ||
  process.env.PAYSTACK_SECRET ||
  ''
).trim();

const FRONTEND_URL = (process.env.FRONTEND_URL || '').trim().replace(/\/$/, '');

const UPSTASH_URL = (process.env.UPSTASH_REDIS_REST_URL || '').replace(/\/$/, '');
const UPSTASH_TOKEN = process.env.UPSTASH_REDIS_REST_TOKEN || '';

function keyMode() {
  if (!PAYSTACK_SECRET) return 'missing';
  if (PAYSTACK_SECRET.startsWith('sk_live_')) return 'live';
  if (PAYSTACK_SECRET.startsWith('sk_test_')) return 'test';
  if (PAYSTACK_SECRET.startsWith('pk_live_')) return 'public-live';
  if (PAYSTACK_SECRET.startsWith('pk_test_')) return 'public-test';
  return 'invalid';
}

function hasServerKey() {
  const m = keyMode();
  return m === 'live' || m === 'test';
}

// ---------- Storage ----------
const memory = new Map();

async function kvSet(key, value) {
  if (UPSTASH_URL && UPSTASH_TOKEN) {
    await axios.post(
      `${UPSTASH_URL}/set/${encodeURIComponent(key)}`,
      JSON.stringify(value),
      { headers: { Authorization: `Bearer ${UPSTASH_TOKEN}`, 'Content-Type': 'text/plain' } }
    );
  } else {
    memory.set(key, value);
  }
}

async function kvGet(key) {
  if (UPSTASH_URL && UPSTASH_TOKEN) {
    const r = await axios.get(
      `${UPSTASH_URL}/get/${encodeURIComponent(key)}`,
      { headers: { Authorization: `Bearer ${UPSTASH_TOKEN}` } }
    );
    if (!r.data || r.data.result == null) return null;
    try { return JSON.parse(r.data.result); } catch { return r.data.result; }
  }
  return memory.get(key) || null;
}

// ---------- Helpers ----------
function normalizeKenyanPhone(input) {
  const d = String(input || '').replace(/\D/g, '');
  if (/^0[17]\d{8}$/.test(d)) return '254' + d.slice(1);
  if (/^254[17]\d{8}$/.test(d)) return d;
  if (/^[17]\d{8}$/.test(d)) return '254' + d;
  return null;
}

function resolveCountry(req) {
  const c = (req.query.country || req.body?.country || 'KE').toString().toUpperCase();
  return PRICING.countries[c] ? c : 'KE';
}

function entitlementKey(productKey, assetId) {
  return assetId ? `${productKey}:${assetId}` : productKey;
}

async function getPrice(countryCode, productKey) {
  const meta = PRICING.productMeta[productKey];
  const country = PRICING.countries[countryCode] || PRICING.countries.KE;
  if (!meta) throw new Error('Unknown productKey: ' + productKey);

  const base = country.prices[productKey];
  if (base === undefined) throw new Error('Product not priced for country');

  return {
    productKey,
    name: meta.name,
    category: meta.category,
    type: meta.type,
    durationDays: meta.durationDays,
    country: countryCode,
    currency: country.currency,
    locale: country.locale,
    methods: country.methods,
    originalAmount: base,
    payableAmount: base
  };
}

async function checkEntitlement(email, productKey, assetId) {
  const em = String(email || '').toLowerCase();
  if (!em) return { entitled: false };

  const sub = await kvGet(`sub:${em}`);
  if (sub && sub.status === 'active' && new Date(sub.expiresAt).getTime() > Date.now()) {
    return { entitled: true, reason: 'active_subscription', subscription: sub };
  }

  const ent = await kvGet(`ent:${em}:${entitlementKey(productKey, assetId)}`);
  if (ent && (!ent.expiresAt || new Date(ent.expiresAt).getTime() > Date.now())) {
    return { entitled: true, reason: 'owned', entitlement: ent };
  }

  return { entitled: false };
}

async function grantEntitlement({
  email, countryCode, productKey, assetId,
  reference, channel, payableAmount, currency
}) {
  if (!email) return;
  const em = email.toLowerCase();
  const meta = PRICING.productMeta[productKey];
  if (!meta) return;

  const now = Date.now();
  const expiresAt = meta.durationDays
    ? new Date(now + meta.durationDays * 86400000).toISOString()
    : null;

  if (meta.type === 'subscription' || meta.category === 'all_access') {
    await kvSet(`sub:${em}`, {
      email: em,
      planKey: productKey,
      planName: meta.name,
      category: meta.category,
      status: 'active',
      reference,
      channel,
      currency,
      activatedAt: new Date(now).toISOString(),
      expiresAt
    });
  }

  await kvSet(`ent:${em}:${entitlementKey(productKey, assetId)}`, {
    email: em,
    productKey,
    assetId: assetId || null,
    reference,
    channel,
    currency,
    grantedAt: new Date(now).toISOString(),
    expiresAt
  });
}

// ---------- Routes ----------
app.get('/', (req, res) => {
  res.json({
    success: true,
    service: 'Nova Prime Payments Backend',
    status: 'online',
    paystackConfigured: hasServerKey(),
    keyMode: keyMode(),
    cardPopupMode: true,
    mpesaReady: hasServerKey()
  });
});

app.get('/api/health', (req, res) => {
  res.json({
    success: true,
    status: 'online',
    paystackConfigured: hasServerKey(),
    keyMode: keyMode(),
    cardPopupMode: true,
    mpesaReady: hasServerKey(),
    storage: UPSTASH_URL && UPSTASH_TOKEN ? 'upstash' : 'memory',
    timestamp: new Date()
  });
});

app.get('/api/pricing/catalog', async (req, res) => {
  try {
    const country = resolveCountry(req);
    const products = [];
    for (const key of Object.keys(PRICING.productMeta)) {
      products.push(await getPrice(country, key));
    }
    res.json({
      success: true,
      country,
      currency: PRICING.countries[country].currency,
      locale: PRICING.countries[country].locale,
      products
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.get('/api/pricing/product/:productKey', async (req, res) => {
  try {
    const country = resolveCountry(req);
    const price = await getPrice(country, req.params.productKey);
    res.json({ success: true, price });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

app.get('/api/entitlement/check', async (req, res) => {
  try {
    const { email, productKey, assetId } = req.query;
    if (!email || !productKey) {
      return res.status(400).json({ success: false, error: 'email and productKey required' });
    }
    res.json({ success: true, ...(await checkEntitlement(email, productKey, assetId)) });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.get('/api/subscription/:email', async (req, res) => {
  try {
    const em = req.params.email.toLowerCase();
    const sub = await kvGet(`sub:${em}`);
    const active = Boolean(sub && sub.status === 'active' && new Date(sub.expiresAt).getTime() > Date.now());
    res.json({ success: true, active, unlocked: active, subscription: sub || null });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.post('/api/checkout/initialize', async (req, res) => {
  try {
    const { email, productKey, assetId = null, method = 'card', phone } = req.body || {};

    if (!email || !productKey) {
      return res.status(400).json({ success: false, error: 'email and productKey are required' });
    }

    const price = await getPrice(resolveCountry(req), productKey);
    const chosen = String(method || price.methods[0]).toLowerCase();

    const existing = await checkEntitlement(email, productKey, assetId);
    if (existing.entitled) {
      return res.json({ success: true, alreadyEntitled: true, ...existing });
    }

    // -------- M-PESA STK --------
    if (chosen === 'mpesa' || chosen === 'mobile_money') {
      if (!hasServerKey()) {
        return res.status(400).json({
          success: false,
          code: 'SECRET_KEY_REQUIRED_FOR_MPESA',
          error: 'M-PESA requires a Paystack Secret Key (sk_live_... or sk_test_...) on the server. Please use Card.',
          keyMode: keyMode()
        });
      }

      const normalized = normalizeKenyanPhone(phone);
      if (!normalized) {
        return res.status(400).json({
          success: false,
          error: 'Invalid M-PESA number. Use 07XXXXXXXX, 01XXXXXXXX, or 2547/2541...'
        });
      }

      const reference = `NOVA-MPESA-${productKey}-${Date.now()}`;

      const charge = await axios.post(
        'https://api.paystack.co/charge',
        {
          email,
          amount: Math.round(price.payableAmount * 100),
          currency: price.currency,
          reference,
          mobile_money: { phone: normalized, provider: 'mpesa' },
          metadata: {
            country: price.country,
            productKey,
            assetId,
            payableAmount: price.payableAmount,
            currency: price.currency
          }
        },
        {
          headers: {
            Authorization: `Bearer ${PAYSTACK_SECRET}`,
            'Content-Type': 'application/json'
          },
          timeout: 20000
        }
      );

      const d = charge.data.data || {};
      return res.json({
        success: true,
        mode: 'stk',
        reference,
        normalizedPhone: normalized,
        status: d.status || 'pending',
        message: 'STK push sent. Enter M-PESA PIN on your phone.',
        payableAmount: price.payableAmount,
        currency: price.currency
      });
    }

    // -------- CARD: Public-key popup mode --------
    if (!hasServerKey()) {
      return res.json({
        success: true,
        mode: 'public_popup',
        message: 'Open the Paystack Card popup in the frontend using your public key (pk_...).',
        productKey,
        planName: price.name,
        email,
        payableAmount: price.payableAmount,
        currency: price.currency,
        publicKeyMode: keyMode()
      });
    }

    // -------- CARD: Hosted redirect (secret key mode) --------
    const reference = `NOVA-CARD-${productKey}-${Date.now()}`;
    const callback = FRONTEND_URL
      ? `${FRONTEND_URL}/?payment=success&reference=${encodeURIComponent(reference)}`
      : undefined;

    const init = await axios.post(
      'https://api.paystack.co/transaction/initialize',
      {
        email,
        amount: Math.round(price.payableAmount * 100),
        currency: price.currency,
        reference,
        channels: ['card'],
        callback_url: callback,
        metadata: {
          country: price.country,
          productKey,
          assetId,
          payableAmount: price.payableAmount,
          currency: price.currency
        }
      },
      {
        headers: {
          Authorization: `Bearer ${PAYSTACK_SECRET}`,
          'Content-Type': 'application/json'
        },
        timeout: 20000
      }
    );

    return res.json({
      success: true,
      mode: 'redirect',
      authorization_url: init.data.data.authorization_url,
      reference,
      payableAmount: price.payableAmount,
      currency: price.currency
    });
  } catch (err) {
    const msg = err.response?.data?.message || err.response?.data?.error || err.message;
    res.status(500).json({
      success: false,
      error: msg || 'Checkout failed',
      keyMode: keyMode()
    });
  }
});

app.get('/api/paystack/verify/:reference', async (req, res) => {
  try {
    if (!hasServerKey()) {
      return res.status(400).json({
        success: false,
        code: 'SECRET_KEY_REQUIRED',
        error: 'Verification requires a Paystack Secret Key on the server.'
      });
    }

    const r = await axios.get(
      `https://api.paystack.co/transaction/verify/${encodeURIComponent(req.params.reference)}`,
      {
        headers: { Authorization: `Bearer ${PAYSTACK_SECRET}` },
        timeout: 20000
      }
    );

    const d = r.data.data;

    if (d.status !== 'success') {
      return res.status(400).json({
        success: false,
        status: d.status,
        message: 'Payment not completed yet'
      });
    }

    const meta = d.metadata || {};

    await grantEntitlement({
      email: d.customer?.email || meta.email || '',
      countryCode: meta.country || 'KE',
      productKey: meta.productKey || 'all_access_monthly',
      assetId: meta.assetId || null,
      reference: d.reference,
      channel: d.channel,
      payableAmount: d.amount / 100,
      currency: d.currency
    });

    const sub = await kvGet(`sub:${String(d.customer?.email || '').toLowerCase()}`);

    res.json({
      success: true,
      reference: d.reference,
      amount: d.amount / 100,
      currency: d.currency,
      channel: d.channel,
      subscription: sub || null,
      unlocked: true
    });
  } catch (err) {
    res.status(500).json({
      success: false,
      error: err.response?.data?.message || err.message
    });
  }
});

app.post('/api/paystack/webhook', async (req, res) => {
  try {
    const signature = req.headers['x-paystack-signature'];
    if (!signature || !hasServerKey()) {
      return res.status(400).send('Missing signature or secret key');
    }

    const hash = crypto
      .createHmac('sha512', PAYSTACK_SECRET)
      .update(req.rawBody || '')
      .digest('hex');

    if (hash !== signature) {
      return res.status(401).send('Invalid signature');
    }

    if (req.body?.event === 'charge.success') {
      const d = req.body.data || {};
      const meta = d.metadata || {};

      await grantEntitlement({
        email: d.customer?.email || meta.email || '',
        countryCode: meta.country || 'KE',
        productKey: meta.productKey || 'all_access_monthly',
        assetId: meta.assetId || null,
        reference: d.reference,
        channel: d.channel,
        payableAmount: d.amount / 100,
        currency: d.currency
      });
    }

    res.sendStatus(200);
  } catch (e) {
    res.sendStatus(500);
  }
});

app.use((req, res) => {
  res.status(404).json({
    success: false,
    error: 'Route not found',
    path: req.path,
    method: req.method
  });
});

const PORT = process.env.PORT || 3000;

app.listen(PORT, '0.0.0.0', () => {
  console.log(`🚀 Nova Payments Backend running on port ${PORT}`);
  console.log(`Paystack key mode: ${keyMode()}`);
});
