// Netlify Function: netlify/functions/request-withdraw.js
// POST: заявки на вывод TON/подарков + управление списком админов (только владелец).
// GET ?playerKey=...: очередь отклонённых выводов.
// GET ?action=admins: список назначенных админов (@username).

const crypto = require('crypto');

const OWNER_USERNAME = 'a1ex_bbs';

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'Content-Type',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Content-Type': 'application/json'
};

function verifyTelegramInitData(initData, botToken) {
  if (!initData || !botToken) return null;
  try {
    const params = new URLSearchParams(initData);
    const hash = params.get('hash');
    if (!hash) return null;
    params.delete('hash');
    const dataCheckString = Array.from(params.entries())
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([k, v]) => `${k}=${v}`)
      .join('\n');
    const secretKey = crypto.createHmac('sha256', 'WebAppData').update(botToken).digest();
    const expectedHash = crypto.createHmac('sha256', secretKey).update(dataCheckString).digest('hex');
    if (expectedHash !== hash) return null;
    const userRaw = params.get('user');
    return userRaw ? JSON.parse(userRaw) : {};
  } catch {
    return null;
  }
}

function parseRedisJson(raw, fallback) {
  if (raw == null) return fallback;
  let v = raw;
  for (let i = 0; i < 2; i++) {
    if (typeof v === 'string') {
      try { v = JSON.parse(v); } catch { break; }
    }
  }
  return v != null ? v : fallback;
}

async function upstashGet(key) {
  const url = (process.env.UPSTASH_REDIS_REST_URL || '').replace(/\/+$/, '');
  const token = process.env.UPSTASH_REDIS_REST_TOKEN;
  if (!url || !token) return null;
  const res = await fetch(`${url}/get/${encodeURIComponent(key)}`, {
    headers: { Authorization: `Bearer ${token}` }
  });
  if (!res.ok) return null;
  const data = await res.json();
  return data ? data.result : null;
}

async function upstashSet(key, val) {
  const url = (process.env.UPSTASH_REDIS_REST_URL || '').replace(/\/+$/, '');
  const token = process.env.UPSTASH_REDIS_REST_TOKEN;
  if (!url || !token) return false;
  const strVal = typeof val === 'string' ? val : JSON.stringify(val);
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify(['SET', key, strVal])
  });
  if (!res.ok) return false;
  const data = await res.json().catch(() => null);
  return !!(data && !data.error);
}

async function getAssignedAdmins() {
  try {
    const raw = await upstashGet('burimchik_admins');
    const list = parseRedisJson(raw, []);
    if (!Array.isArray(list)) return [];
    return Array.from(new Set(
      list.map(u => String(u || '').trim().replace(/^@+/, '').toLowerCase()).filter(Boolean)
    ));
  } catch {
    return [];
  }
}

exports.handler = async (event) => {
  if (event.httpMethod === 'OPTIONS') {
    return { statusCode: 204, headers: CORS_HEADERS, body: '' };
  }

  // GET: диагностика, список админов или очередь возвратов
  if (event.httpMethod === 'GET') {
    const qs = event.queryStringParameters || {};
    if (qs.action === 'diag') {
      const uUrl = (process.env.UPSTASH_REDIS_REST_URL || '').replace(/\/+$/, '');
      const uTok = process.env.UPSTASH_REDIS_REST_TOKEN || '';
      let upstashPing = 'not_configured';
      if (uUrl && uTok) {
        try {
          const pr = await fetch(`${uUrl}/ping`, { headers: { Authorization: `Bearer ${uTok}` } });
          const pd = await pr.json().catch(() => null);
          upstashPing = pr.ok ? (pd && pd.result ? String(pd.result) : 'OK') : `HTTP_${pr.status}`;
        } catch (e) {
          upstashPing = e.message || 'fetch_error';
        }
      }
      const admins = await getAssignedAdmins();
      return {
        statusCode: 200,
        headers: CORS_HEADERS,
        body: JSON.stringify({
          ok: true,
          version: 'v2_upstash_fixed',
          hasBotToken: !!process.env.BOT_TOKEN,
          hasAdminId: !!process.env.ADMIN_TELEGRAM_ID,
          hasUpstashUrl: !!uUrl,
          hasUpstashToken: !!uTok,
          upstashPing,
          admins
        })
      };
    }

    if (qs.action === 'admins') {
      const admins = await getAssignedAdmins();
      return { statusCode: 200, headers: CORS_HEADERS, body: JSON.stringify({ ok: true, admins }) };
    }

    const playerKey = typeof qs.playerKey === 'string' ? qs.playerKey.trim() : '';
    if (!playerKey) {
      return { statusCode: 200, headers: CORS_HEADERS, body: JSON.stringify({ ok: true, refunds: [] }) };
    }
    try {
      const refKey = `burimchik_refunds:${playerKey}`;
      const raw = await upstashGet(refKey);
      let refunds = [];
      refunds = parseRedisJson(raw, []);
      if (!Array.isArray(refunds)) refunds = [];
      if (refunds.length > 0) {
        await upstashSet(refKey, JSON.stringify([]));
      }
      return { statusCode: 200, headers: CORS_HEADERS, body: JSON.stringify({ ok: true, refunds }) };
    } catch (_) {
      return { statusCode: 200, headers: CORS_HEADERS, body: JSON.stringify({ ok: true, refunds: [] }) };
    }
  }

  if (event.httpMethod !== 'POST') {
    return { statusCode: 405, headers: CORS_HEADERS, body: JSON.stringify({ error: 'Method Not Allowed' }) };
  }

  const botToken = process.env.BOT_TOKEN;
  const adminId = process.env.ADMIN_TELEGRAM_ID;
  if (!botToken || !adminId) {
    return {
      statusCode: 500,
      headers: CORS_HEADERS,
      body: JSON.stringify({ ok: false, error: 'Не настроен BOT_TOKEN или ADMIN_TELEGRAM_ID в Netlify' })
    };
  }

  let body = {};
  try {
    body = JSON.parse(event.body || '{}');
  } catch {
    return { statusCode: 400, headers: CORS_HEADERS, body: JSON.stringify({ ok: false, error: 'Invalid JSON' }) };
  }

  // Управление списком админов (только владелец @a1ex_bbs / ADMIN_TELEGRAM_ID)
  if (body.action === 'add_admin' || body.action === 'remove_admin') {
    let authorized = false;
    if (body.initData) {
      const tgUser = verifyTelegramInitData(body.initData, botToken);
      if (tgUser) {
        const uname = String(tgUser.username || '').trim().replace(/^@+/, '').toLowerCase();
        if (uname === OWNER_USERNAME || (tgUser.id && String(tgUser.id) === String(adminId))) {
          authorized = true;
        }
      }
    } else if (
      body.userId && String(body.userId) === String(adminId) &&
      String(body.ownerUsername || '').trim().replace(/^@+/, '').toLowerCase() === OWNER_USERNAME
    ) {
      authorized = true;
    }

    if (!authorized) {
      return { statusCode: 403, headers: CORS_HEADERS, body: JSON.stringify({ ok: false, error: 'Доступно только владельцу' }) };
    }

    if (!process.env.UPSTASH_REDIS_REST_URL || !process.env.UPSTASH_REDIS_REST_TOKEN) {
      return { statusCode: 500, headers: CORS_HEADERS, body: JSON.stringify({ ok: false, error: 'Не подключён Upstash Redis в Netlify' }) };
    }

    const target = String(body.targetUsername || '').trim().replace(/^@+/, '').toLowerCase();
    if (!/^[a-z0-9_]{3,32}$/.test(target)) {
      return { statusCode: 400, headers: CORS_HEADERS, body: JSON.stringify({ ok: false, error: 'Некорректный @username' }) };
    }

    let admins = await getAssignedAdmins();
    if (body.action === 'add_admin') {
      if (target !== OWNER_USERNAME && !admins.includes(target)) {
        admins.push(target);
      }
    } else {
      admins = admins.filter(u => u !== target);
    }

    const saved = await upstashSet('burimchik_admins', JSON.stringify(admins));
    if (!saved) {
      return { statusCode: 502, headers: CORS_HEADERS, body: JSON.stringify({ ok: false, error: 'Ошибка записи в Upstash Redis' }) };
    }
    return { statusCode: 200, headers: CORS_HEADERS, body: JSON.stringify({ ok: true, admins }) };
  }

  const type = body.type === 'gift' ? 'gift' : 'ton';
  const playerKey = typeof body.playerKey === 'string' ? body.playerKey.trim() : '';
  const playerLabel = typeof body.playerLabel === 'string' ? body.playerLabel.trim() : '@guest';
  const userId = body.userId ? String(body.userId) : '';
  const reqId = `w_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;

  let msgText = '';
  let inlineKeyboard = [];
  let reqRecord = { reqId, type, playerKey, playerLabel, userId, status: 'pending', ts: Date.now() };

  if (type === 'gift') {
    const giftId = typeof body.giftId === 'string' ? body.giftId.trim() : '';
    const giftEmoji = typeof body.giftEmoji === 'string' ? body.giftEmoji.trim() : '🎁';
    const giftName = typeof body.giftName === 'string' ? body.giftName.trim() : '';
    const giftPrice = Math.round((Number(body.giftPrice) || 0) * 100) / 100;
    const isBlackBg = !!body.isBlackBg;
    let recipient = typeof body.recipientUsername === 'string' ? body.recipientUsername.trim() : '';
    if (!giftName || !recipient || recipient.length < 2) {
      return { statusCode: 400, headers: CORS_HEADERS, body: JSON.stringify({ ok: false, error: 'Укажите подарок и @username получателя' }) };
    }
    if (!recipient.startsWith('@')) recipient = '@' + recipient;
    const cleanUser = recipient.replace(/^@+/, '').replace(/[^a-zA-Z0-9_]/g, '');

    reqRecord = { ...reqRecord, giftId, giftEmoji, giftName, giftPrice, isBlackBg, recipientUsername: recipient };
    const msgLines = [
      `🎁 <b>Новая заявка на вывод подарка</b>`,
      `🆔 Заявка: <code>${reqId}</code>`,
      `👤 Игрок: <b>${playerLabel.replace(/[<>&]/g, '')}</b>${userId ? ` (ID: <code>${userId}</code>)` : ''}`,
      `🎁 Подарок: <b>${giftName.replace(/[<>&]/g, '')}</b> (${giftPrice.toFixed(2)} TON)`
    ];
    if (isBlackBg) msgLines.push(`🖤 Фон: <b>Чёрный фон</b>`);
    msgLines.push(`📩 Получатель: ${recipient.replace(/[<>&]/g, '')}`);
    msgText = msgLines.join('\n');

    if (cleanUser) {
      inlineKeyboard.push([{ text: `💬 Открыть ${recipient}`, url: `https://t.me/${cleanUser}` }]);
    }
    inlineKeyboard.push([
      { text: '✅ Выдано', callback_data: `wd_ok:${reqId}` },
      { text: '❌ Отклонить', callback_data: `wd_no:${reqId}` }
    ]);
  } else {
    const address = typeof body.address === 'string' ? body.address.trim() : '';
    const amountTon = Math.round((Number(body.amountTon) || 0) * 100) / 100;
    if (address.length < 16 || (!address.startsWith('UQ') && !address.startsWith('EQ') && !address.startsWith('kQ') && !address.startsWith('0:'))) {
      return { statusCode: 400, headers: CORS_HEADERS, body: JSON.stringify({ ok: false, error: 'Некорректный TON-адрес' }) };
    }
    if (!amountTon || amountTon < 1) {
      return { statusCode: 400, headers: CORS_HEADERS, body: JSON.stringify({ ok: false, error: 'Минимальный вывод — 1 TON' }) };
    }

    reqRecord = { ...reqRecord, address, amountTon };
    msgText = [
      `💸 <b>Новая заявка на вывод TON</b>`,
      `🆔 Заявка: <code>${reqId}</code>`,
      `👤 Игрок: <b>${playerLabel.replace(/[<>&]/g, '')}</b>${userId ? ` (ID: <code>${userId}</code>)` : ''}`,
      `💎 Сумма: <b>${amountTon.toFixed(2)} TON</b>`,
      `👛 Кошелёк (нажмите, чтобы скопировать):\n<code>${address}</code>`
    ].join('\n');

    inlineKeyboard = [
      [{ text: '📋 Скопировать адрес', copy_text: { text: address } }],
      [{ text: '👛 Открыть Walt (@wallet)', url: 'https://t.me/wallet' }],
      [
        { text: '✅ Выплачено', callback_data: `wd_ok:${reqId}` },
        { text: '❌ Отклонить', callback_data: `wd_no:${reqId}` }
      ]
    ];
  }

  await upstashSet(`burimchik_withdraw:${reqId}`, JSON.stringify(reqRecord));

  try {
    const tgRes = await fetch(`https://api.telegram.org/bot${botToken}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        chat_id: adminId,
        text: msgText,
        parse_mode: 'HTML',
        reply_markup: { inline_keyboard: inlineKeyboard }
      })
    });
    const tgData = await tgRes.json();
    if (!tgData || !tgData.ok) {
      return {
        statusCode: 502,
        headers: CORS_HEADERS,
        body: JSON.stringify({ ok: false, error: (tgData && tgData.description) || 'Ошибка отправки в Telegram' })
      };
    }

    return {
      statusCode: 200,
      headers: CORS_HEADERS,
      body: JSON.stringify({ ok: true, reqId })
    };
  } catch (err) {
    return {
      statusCode: 500,
      headers: CORS_HEADERS,
      body: JSON.stringify({ ok: false, error: err.message || 'Server error' })
    };
  }
};
