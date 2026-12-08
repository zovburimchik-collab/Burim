// Netlify Function: netlify/functions/check-ton-deposit.js
// Проверяет входящие переводы TON на кошелёк мерчанта по уникальному комментарию (Memo) через TONAPI / TON Center
// и защищает от повторного зачисления через Upstash Redis (если подключен).

const MERCHANT_TON_ADDRESS = process.env.MERCHANT_TON_ADDRESS || 'UQCdyEBQInY1bPmInaYK8pjzi2OrBlSHqauZlfBRpGd-94sv';

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'Content-Type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Content-Type': 'application/json'
};

async function upstashGet(key) {
  const url = process.env.UPSTASH_REDIS_REST_URL;
  const token = process.env.UPSTASH_REDIS_REST_TOKEN;
  if (!url || !token) return null;
  const res = await fetch(`${url}/get/${encodeURIComponent(key)}`, {
    headers: { Authorization: `Bearer ${token}` }
  });
  const data = await res.json();
  return data ? data.result : null;
}

async function upstashSet(key, val) {
  const url = process.env.UPSTASH_REDIS_REST_URL;
  const token = process.env.UPSTASH_REDIS_REST_TOKEN;
  if (!url || !token) return false;
  const res = await fetch(`${url}/set/${encodeURIComponent(key)}`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify(typeof val === 'string' ? val : JSON.stringify(val))
  });
  return res.ok;
}

async function fetchFromTonApi(memo, minTon) {
  const headers = { Accept: 'application/json' };
  if (process.env.TONAPI_KEY) {
    headers.Authorization = `Bearer ${process.env.TONAPI_KEY}`;
  }
  const res = await fetch(
    `https://tonapi.io/v2/blockchain/accounts/${encodeURIComponent(MERCHANT_TON_ADDRESS)}/transactions?limit=25`,
    { headers }
  );
  if (!res.ok) return null;
  const data = await res.json();
  const txs = Array.isArray(data.transactions) ? data.transactions : [];
  for (const tx of txs) {
    if (!tx || tx.aborted) continue;
    const inMsg = tx.in_msg;
    if (!inMsg || !inMsg.value) continue;
    const amountTon = Math.round((Number(inMsg.value) / 1e9) * 100) / 100;
    const comment = (inMsg.decoded_body && typeof inMsg.decoded_body.text === 'string')
      ? inMsg.decoded_body.text.trim()
      : '';
    if (comment === memo && amountTon >= Math.max(0.05, minTon * 0.98)) {
      return { txHash: tx.hash || `${tx.lt}`, amountTon, memo };
    }
  }
  return { notFound: true };
}

async function fetchFromTonCenter(memo, minTon) {
  const apiKeyParam = process.env.TONCENTER_API_KEY
    ? `&api_key=${encodeURIComponent(process.env.TONCENTER_API_KEY)}`
    : '';
  const res = await fetch(
    `https://toncenter.com/api/v2/getTransactions?address=${encodeURIComponent(MERCHANT_TON_ADDRESS)}&limit=25${apiKeyParam}`
  );
  if (!res.ok) return null;
  const data = await res.json();
  if (!data || !data.ok || !Array.isArray(data.result)) return null;
  for (const tx of data.result) {
    const inMsg = tx && tx.in_msg;
    if (!inMsg || !inMsg.value) continue;
    const amountTon = Math.round((Number(inMsg.value) / 1e9) * 100) / 100;
    const comment = typeof inMsg.message === 'string' ? inMsg.message.trim() : '';
    const txHash = (tx.transaction_id && tx.transaction_id.hash) ? tx.transaction_id.hash : '';
    if (comment === memo && amountTon >= Math.max(0.05, minTon * 0.98)) {
      return { txHash, amountTon, memo };
    }
  }
  return { notFound: true };
}

exports.handler = async (event) => {
  if (event.httpMethod === 'OPTIONS') {
    return { statusCode: 204, headers: CORS_HEADERS, body: '' };
  }
  if (event.httpMethod !== 'POST') {
    return { statusCode: 405, headers: CORS_HEADERS, body: JSON.stringify({ error: 'Method Not Allowed' }) };
  }

  let body = {};
  try {
    body = JSON.parse(event.body || '{}');
  } catch {
    return { statusCode: 400, headers: CORS_HEADERS, body: JSON.stringify({ error: 'Invalid JSON' }) };
  }

  const memo = typeof body.memo === 'string' ? body.memo.trim() : '';
  const minTon = Number(body.minTon) || 0.1;
  const playerKey = typeof body.playerKey === 'string' ? body.playerKey.trim() : '';

  if (!/^bc_[a-zA-Z0-9_]{4,32}$/.test(memo)) {
    return { statusCode: 400, headers: CORS_HEADERS, body: JSON.stringify({ error: 'Invalid memo format' }) };
  }

  try {
    let match = await fetchFromTonApi(memo, minTon);
    if (!match) {
      match = await fetchFromTonCenter(memo, minTon);
    }
    if (!match) {
      return {
        statusCode: 502,
        headers: CORS_HEADERS,
        body: JSON.stringify({ ok: false, error: 'TON API временно недоступен' })
      };
    }
    if (match.notFound) {
      return {
        statusCode: 200,
        headers: CORS_HEADERS,
        body: JSON.stringify({ ok: true, found: false })
      };
    }

    const txRedisKey = `burimchik_ton_tx:${match.txHash}`;
    const already = await upstashGet(txRedisKey);
    if (already) {
      return {
        statusCode: 200,
        headers: CORS_HEADERS,
        body: JSON.stringify({ ok: true, found: false, alreadyCredited: true })
      };
    }

    await upstashSet(txRedisKey, JSON.stringify({ memo, amountTon: match.amountTon, ts: Date.now() }));

    if (playerKey && process.env.UPSTASH_REDIS_REST_URL && process.env.UPSTASH_REDIS_REST_TOKEN) {
      try {
        const pKey = `burimchik_player:${playerKey}`;
        const raw = await upstashGet(pKey);
        const player = raw ? JSON.parse(raw) : { balance: 0 };
        player.balance = Math.round(((Number(player.balance) || 0) + match.amountTon) * 100) / 100;
        await upstashSet(pKey, JSON.stringify(player));
      } catch (_) {}
    }

    return {
      statusCode: 200,
      headers: CORS_HEADERS,
      body: JSON.stringify({
        ok: true,
        found: true,
        amountTon: match.amountTon,
        txHash: match.txHash,
        memo
      })
    };
  } catch (err) {
    return {
      statusCode: 500,
      headers: CORS_HEADERS,
      body: JSON.stringify({ ok: false, error: err.message || 'Server error' })
    };
  }
};
