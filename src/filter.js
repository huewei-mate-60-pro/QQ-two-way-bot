// 屏蔽词过滤：命中即封禁。
import { parseKeywords } from './config.js';

function squash(text) {
  return String(text || '').toLowerCase().replace(/[\s\-_·.。!！?？,，;；:：'"“”‘’()（）[\]{}<>《》/\\|@#$%^&*+=~`]/g, '');
}

// 返回命中的词，没命中返回 null。
// 规则：屏蔽词子串命中；整条纯字母；整条单个数字。
export function matchBlocked(text, blockedKeywords) {
  const raw = String(text || '').trim();
  if (!raw) return null;
  if (/@[A-Za-z0-9_]{3,}/.test(raw)) return '@用户名';
  if (/(t\.me|telegram\.me)\//i.test(raw) || /tg:\/\/join/i.test(raw)) return '群组链接';
  if (/^[A-Za-z]+$/.test(raw)) return raw;
  if (/^[0-9]$/.test(raw)) return raw;
  const flat = squash(raw);
  for (const word of parseKeywords(blockedKeywords)) {
    const w = squash(word);
    if (w && flat.includes(w)) return word;
  }
  return null;
}

// 审核文本：正文 + 说明 + 转发来源（频道名/用户名、原作者、签名）+ 链接。
// 转发进来的内容同样过屏蔽池，命中直接拦截，不转发给管理员。
export function messageText(msg) {
  if (!msg) return '';
  const parts = [msg.text, msg.caption, msg.author_signature];
  const o = msg.forward_origin;
  if (o) {
    parts.push(o.chat?.title, o.chat?.username, o.sender_user?.first_name, o.sender_user?.username, o.sender_user_name);
  }
  if (msg.forward_from_chat) parts.push(msg.forward_from_chat.title, msg.forward_from_chat.username);
  if (msg.forward_from) parts.push(msg.forward_from.first_name, msg.forward_from.username);
  if (msg.forward_sender_name) parts.push(msg.forward_sender_name);
  for (const e of [...(msg.entities || []), ...(msg.caption_entities || [])]) if (e.url) parts.push(e.url);
  return parts.filter(Boolean).join(' ');
}
