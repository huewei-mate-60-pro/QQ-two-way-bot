// QQ 双向机器人 — 配置
// 设置保存在 KV 的 config:panel 里，结构与旧版兼容，只读 pmBot 段。

export const DEFAULTS = {
  verificationMode: 'quiz', // quiz | emoji | sticker_quiz | image_code | curve_drag | off
  verifiedDays: 3 / 1440, // 3 分钟动态免验证
  verifyTimeoutMinutes: 3,
  verifyPassedDeleteSec: 60, // 验证通过提示自动删除秒数（0=不删）
  maxVerifyFailures: 2,
  blockedKeywords: '',
  banNoticeText: '🚫 你已触发违禁词遭到封禁', // 触发屏蔽词/疑似人机封禁时发给访客的提示
  welcomeText: '',
  welcomeImageUrl: '',
  botDescriptionText: '',
  autoReplyEnabled: true,
  autoReplyText: '已收到，看到后回复你。',
  autoReplyCooldownMinutes: 0,
  autoReplyDeleteSec: 5,
};

export function parseKeywords(raw) {
  return String(raw || '')
    .split(/[\n,，;；、]+/)
    .map((w) => w.trim())
    .filter(Boolean);
}

export function normalize(raw) {
  const pm = { ...DEFAULTS, ...((raw && raw.pmBot) || {}) };
  if (!['quiz', 'emoji', 'sticker_quiz', 'image_code', 'curve_drag', 'off'].includes(pm.verificationMode)) {
    pm.verificationMode = 'quiz';
  }
  pm.verifiedDays = Math.min(30, Math.max(0, Number(pm.verifiedDays) || DEFAULTS.verifiedDays));
  pm.verifyTimeoutMinutes = Math.min(1440, Math.max(1, Number(pm.verifyTimeoutMinutes) || 3));
  pm.verifyPassedDeleteSec = Number.isFinite(Number(pm.verifyPassedDeleteSec)) && Number(pm.verifyPassedDeleteSec) >= 0
    ? Math.min(86400, Number(pm.verifyPassedDeleteSec)) : 60;
  pm.maxVerifyFailures = Math.min(100, Math.max(1, Number(pm.maxVerifyFailures) || 2));
  pm.autoReplyCooldownMinutes = Math.min(10080, Math.max(0, Number(pm.autoReplyCooldownMinutes) || 0));
  pm.autoReplyDeleteSec = Number.isFinite(Number(pm.autoReplyDeleteSec)) && Number(pm.autoReplyDeleteSec) >= 0 ? Math.min(86400, Number(pm.autoReplyDeleteSec)) : 5;
  pm.banNoticeText = typeof pm.banNoticeText === 'string' && pm.banNoticeText.trim() ? pm.banNoticeText : DEFAULTS.banNoticeText;
  // 旧配置字段类型兜底：非字符串会让简介 slice/欢迎语发送直接崩
  for (const k of ['blockedKeywords', 'welcomeText', 'welcomeImageUrl', 'botDescriptionText', 'autoReplyText', 'panelImageUrl']) {
    if (pm[k] != null && typeof pm[k] !== 'string') pm[k] = String(pm[k]);
  }
  if (typeof pm.autoReplyEnabled !== 'boolean') {
    pm.autoReplyEnabled = !(pm.autoReplyEnabled === false || pm.autoReplyEnabled === 'false' || pm.autoReplyEnabled === 0);
  }
  return pm;
}

export function configKey(env) {
  return env.BOT_TOKEN2 ? `config:panel:${env.BOT_TAG || '1'}` : 'config:panel';
}

export async function loadConfig(env) {
  let raw = null;
  try {
    raw = await env.TOPIC_MAP.get(configKey(env), { type: 'json' });
  } catch {
    // KV 读失败不能当成“没配置”：默认屏蔽池是空的，放行等于关过滤；
    // 之后保存还会把默认配置写回，冲掉真实设置。标记错误，调用方拒绝处理。
    return { raw: { __loadError: true }, pm: normalize(null), loadError: true };
  }
  return { raw: raw || {}, pm: normalize(raw) };
}

export async function saveConfig(env, raw, pm) {
  if (raw?.__loadError) return null; // 读失败时绝不写回，避免冲掉真实配置
  const next = { ...(raw || {}), pmBot: { ...((raw && raw.pmBot) || {}), ...pm } };
  await env.TOPIC_MAP.put(configKey(env), JSON.stringify(next));
  return next;
}

// 面板图地址签名：/welcome-img?kind=panel 光知道域名就能猜，面板图只给管理员看，
// 地址带 HMAC 签名才放行（欢迎图本来就发给每个访客，不用签）。
export async function panelImageSig(env, tag) {
  if (!env.WEBHOOK_SECRET) return '';
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(env.WEBHOOK_SECRET), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(`panel-img:${tag}`));
  return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, '0')).join('').slice(0, 32);
}

export function adminIds(env) {
  return String(env.ADMIN_IDS || '')
    .split(/[,\s]+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

export function isAdmin(env, uid) {
  return adminIds(env).includes(String(uid));
}
