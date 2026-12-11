// Netlify Function: netlify/functions/telegram-webhook.js
// Обрабатывает pre_checkout_query, successful_payment и кнопки подтверждения/отклонения вывода TON и подарков.

async function tgCall(botToken, method, payload) {
  const res = await fetch(`https://api.telegram.org/bot${botToken}/${method}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload)
  });
  return res.json();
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

exports.handler = async (event) => {
  if (event.httpMethod !== 'POST') {
    return { statusCode: 200, body: 'OK' };
  }

  const botToken = process.env.BOT_TOKEN;
  if (!botToken) {
    return { statusCode: 500, body: 'BOT_TOKEN missing' };
  }

  let update = {};
  try {
    update = JSON.parse(event.body || '{}');
  } catch {
    return { statusCode: 400, body: 'Bad JSON' };
  }

  // 1. Обязательное подтверждение перед списанием Telegram Stars
  if (update.pre_checkout_query) {
    await tgCall(botToken, 'answerPreCheckoutQuery', {
      pre_checkout_query_id: update.pre_checkout_query.id,
      ok: true
    });
    return { statusCode: 200, body: 'OK' };
  }

  // 2. Успешная оплата Telegram Stars — зачисление в Upstash Redis (если подключен) и уведомление
  if (update.message && update.message.successful_payment) {
    const sp = update.message.successful_payment;
    const chatId = update.message.chat.id;
    let payloadData = {};
    try { payloadData = JSON.parse(sp.invoice_payload || '{}'); } catch {}
    const addTon = Number(payloadData.gramAmt) || Math.round(((sp.total_amount * 1.92) / 100) * 100) / 100;

    if (process.env.UPSTASH_REDIS_REST_URL && process.env.UPSTASH_REDIS_REST_TOKEN) {
      try {
        const from = update.message.from || {};
        const key = from.username
          ? `burimchik_player:u_${from.username.toLowerCase()}`
          : `burimchik_player:id_${from.id || chatId}`;
        const raw = await upstashGet(key);
        const player = raw ? JSON.parse(raw) : { balance: 0 };
        player.balance = Math.round(((Number(player.balance) || 0) + addTon) * 100) / 100;
        await upstashSet(key, JSON.stringify(player));
      } catch (_) {}
    }

    await tgCall(botToken, 'sendMessage', {
      chat_id: chatId,
      text: `✅ Оплата ${sp.total_amount} ⭐ получена! На баланс зачислено +${addTon.toFixed(2)} TON.`
    });
    return { statusCode: 200, body: 'OK' };
  }

  // 3. Обработка кнопок админа по заявкам на вывод TON и подарков
  if (update.callback_query) {
    const cq = update.callback_query;
    const data = cq.data || '';
    if (data.startsWith('wd_ok:') || data.startsWith('wd_no:')) {
      const adminId = process.env.ADMIN_TELEGRAM_ID;
      if (adminId && String(cq.from && cq.from.id) !== String(adminId)) {
        await tgCall(botToken, 'answerCallbackQuery', {
          callback_query_id: cq.id,
          text: 'Только администратор может подтверждать вывод',
          show_alert: true
        });
        return { statusCode: 200, body: 'OK' };
      }

      const isApprove = data.startsWith('wd_ok:');
      const reqId = data.split(':')[1] || '';
      const redisKey = `burimchik_withdraw:${reqId}`;
      const raw = await upstashGet(redisKey);
      let req = null;
      req = parseRedisJson(raw, null);

      if (!req) {
        await tgCall(botToken, 'answerCallbackQuery', {
          callback_query_id: cq.id,
          text: 'Заявка не найдена в Upstash Redis. Проверьте UPSTASH_REDIS_REST_URL и TOKEN в Netlify.',
          show_alert: true
        });
        return { statusCode: 200, body: 'OK' };
      }

      if (req.status !== 'pending') {
        await tgCall(botToken, 'answerCallbackQuery', {
          callback_query_id: cq.id,
          text: 'Эта заявка уже обработана'
        });
        return { statusCode: 200, body: 'OK' };
      }

      let refundQueued = false;
      if (req) {
        req.status = isApprove ? 'approved' : 'rejected';
        await upstashSet(redisKey, JSON.stringify(req));

        if (!isApprove && req.playerKey) {
          try {
            const refKey = `burimchik_refunds:${req.playerKey}`;
            const refRaw = await upstashGet(refKey);
            let refunds = [];
            refunds = parseRedisJson(refRaw, []);
            if (!Array.isArray(refunds)) refunds = [];
            if (req.type === 'gift') {
              refunds.push({
                reqId,
                type: 'gift',
                gift: {
                  uid: `ref_${reqId}`,
                  id: req.giftId || '',
                  name: req.giftName || 'Подарок',
                  emoji: req.giftEmoji || '🎁',
                  price: Number(req.giftPrice || 0),
                  isBlackBg: !!req.isBlackBg
                }
              });
            } else if (Number(req.amountTon || 0) > 0) {
              refunds.push({
                reqId,
                type: 'ton',
                amountTon: Number(req.amountTon || 0)
              });
            }
            refundQueued = await upstashSet(refKey, JSON.stringify(refunds));
          } catch (_) {}
        }

        if (req.userId) {
          let userMsg = '';
          if (req.type === 'gift') {
            const bgSuffix = req.isBlackBg ? ' (Чёрный фон)' : '';
            userMsg = isApprove
              ? `🎁 Подарок «${req.giftName}${bgSuffix}» отправлен на ${req.recipientUsername}!`
              : `❌ Заявка на вывод подарка «${req.giftName}${bgSuffix}» отклонена. Подарок возвращён в ваш инвентарь.`;
          } else {
            userMsg = isApprove
              ? `✅ Вывод ${Number(req.amountTon).toFixed(2)} TON на кошелёк ${req.address} выполнен!`
              : `❌ Заявка на вывод ${Number(req.amountTon).toFixed(2)} TON отклонена. Средства возвращены на баланс.`;
          }
          await tgCall(botToken, 'sendMessage', {
            chat_id: req.userId,
            text: userMsg
          });
        }
      }

      const statusLine = isApprove
        ? '\n\n✅ <b>Выполнено администратором</b>'
        : (refundQueued
          ? '\n\n❌ <b>Отклонено (возвращено игроку)</b>'
          : '\n\n❌ <b>Отклонено (⚠️ не удалось записать возврат в Upstash)</b>');
      const origText = (cq.message && cq.message.text) ? cq.message.text : `Заявка ${reqId}`;
      if (cq.message) {
        await tgCall(botToken, 'editMessageText', {
          chat_id: cq.message.chat.id,
          message_id: cq.message.message_id,
          text: origText + statusLine,
          parse_mode: 'HTML',
          reply_markup: { inline_keyboard: [] }
        });
      }

      await tgCall(botToken, 'answerCallbackQuery', {
        callback_query_id: cq.id,
        text: isApprove ? 'Отмечено как выполненное' : 'Заявка отклонена'
      });
      return { statusCode: 200, body: 'OK' };
    }
  }

  // 4. Приветствие на /start с кнопкой запуска актуальной версии Mini App
  if (update.message && typeof update.message.text === 'string' && update.message.text.startsWith('/start')) {
    await tgCall(botToken, 'sendMessage', {
      chat_id: update.message.chat.id,
      text: '🎰 Добро пожаловать в <b>burimchik case</b>!',
      parse_mode: 'HTML',
      reply_markup: {
        inline_keyboard: [[
          { text: '🚀 Открыть приложение', web_app: { url: 'https://burim-dd72.netlify.app/?v=7' } }
        ]]
      }
    });
  }

  return { statusCode: 200, body: 'OK' };
};
