// Telegram Bot API 薄封装
export async function tg(env, method, body) {
  try {
    const r = await fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/${method}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body || {}),
      signal: AbortSignal.timeout(20000), // Telegram 卡住别把整个 handler 拖死
    });
    const data = await r.json().catch(() => null);
    if (!data?.ok) console.error('tg failed', method, data?.description || r.status);
    return data;
  } catch (e) {
    console.error('tg error', method, e?.message || e);
    return null;
  }
}

// multipart 上传（跨机器人转发媒体：先用来源 bot 下载，再用目标 bot 上传）
export async function tgUpload(env, method, fields, fileField, blob, filename) {
  try {
    const form = new FormData();
    for (const [k, v] of Object.entries(fields || {})) form.append(k, String(v));
    form.append(fileField, blob, filename || 'file');
    const r = await fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/${method}`, {
      method: 'POST',
      body: form,
      signal: AbortSignal.timeout(30000),
    });
    const data = await r.json().catch(() => null);
    if (!data?.ok) console.error('tg upload failed', method, data?.description || r.status);
    return data;
  } catch (e) {
    console.error('tg upload error', method, e?.message || e);
    return null;
  }
}

export function esc(s) {
  return String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

export const sleep = (ms) => new Promise((res) => setTimeout(res, ms));

// 发一条消息，delaySec 秒后自动删（0 = 不删）
export async function sendAndExpire(env, chatId, text, delaySec, extra = {}) {
  const sent = await tg(env, 'sendMessage', { chat_id: chatId, text, parse_mode: 'HTML', ...extra });
  const id = sent?.result?.message_id;
  if (id && delaySec > 0) {
    await sleep(delaySec * 1000);
    await tg(env, 'deleteMessage', { chat_id: chatId, message_id: id });
  }
  return sent;
}
