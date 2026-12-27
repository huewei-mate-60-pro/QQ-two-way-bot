// QQ 双向机器人 — 主逻辑
// 访客：验证 -> 转发给管理员；管理员：按钮面板 + 直接打字回复。
import { loadConfig, saveConfig, isAdmin, adminIds, parseKeywords } from './config.js';
import { matchBlocked, messageText } from './filter.js';
import { tg, tgUpload, esc, sleep, sendAndExpire } from './telegram.js';

const kv = (env) => env.TOPIC_MAP;
const get = (env, k) => kv(env).get(k).catch(() => null);
const getJSON = async (env, k) => { try { return await kv(env).get(k, { type: 'json' }); } catch { return null; } };
const put = (env, k, v, ttl) => kv(env).put(k, typeof v === 'string' ? v : JSON.stringify(v), ttl ? { expirationTtl: ttl } : undefined).catch(() => {});
const del = (env, k) => kv(env).delete(k).catch(() => {});

// 所有访客状态按机器人分开：双机器人时 <name>:<tag>:<id>（tag=来源/当前选中机器人），
// 单机器人仍 <name>:<id>。旧的无 tag 键在双机器人模式下不再读取（不迁移），
// 免得一个机器人的封禁/验证/统计串到另一个。只有集中转发路由是全局的：
// dm:last（最新访客，值里带 tag）、fwd:<子一管理员聊天消息id>（值里带 tag）、
// adm_selected_bot / adm_input（管理员单面板状态，防设置输入误发给访客）。
function tagOf(env) {
  return env.BOT_TOKEN2 && env.BOT_TAG === '2' ? '2' : '1';
}
function scopedPrefix(env, name) {
  return env.BOT_TOKEN2 ? `${name}:${tagOf(env)}:` : `${name}:`;
}
function scopedKey(env, name, id) {
  return `${scopedPrefix(env, name)}${id}`;
}
function bannedPrefix(env) { return scopedPrefix(env, 'banned'); }
function bannedKey(env, uid) { return scopedKey(env, 'banned', uid); }

// 黑名单面板不能靠 KV list：list 是最终一致的，刚解封的人还会出现在
// list 里，面板刷新了也消失不了。改维护索引键 bannedindex:<tag>
// （JSON 数组，封禁/解封时同步更新），面板只读索引。
// 索引不存在（旧数据）时才用 list 播种一次，之后以索引为准。
function bannedIndexKey(env) { return `bannedindex:${tagOf(env)}`; }
async function readBannedIndex(env) {
  const v = await getJSON(env, bannedIndexKey(env));
  return Array.isArray(v) ? [...new Set(v.map(String))] : null;
}
async function listBannedIds(env) {
  const prefix = bannedPrefix(env);
  const list = await kv(env).list({ prefix, limit: 100 }).catch(() => null);
  return (list?.keys || []).map((k) => k.name.slice(prefix.length));
}
async function bannedIds(env) {
  const idx = await readBannedIndex(env);
  if (idx) return idx;
  const ids = await listBannedIds(env); // 旧数据播种，之后不再读 list
  await put(env, bannedIndexKey(env), ids);
  return ids;
}
async function updateBannedIndex(env, uid, add) {
  let idx = await readBannedIndex(env);
  if (!idx) idx = await listBannedIds(env); // 索引还没建时先把旧封禁带进来
  const id = String(uid);
  idx = add ? [...new Set([...idx, id])] : idx.filter((x) => x !== id);
  await put(env, bannedIndexKey(env), idx);
  return idx;
}
async function unbanUser(env, uid) {
  await del(env, bannedKey(env, uid)); // 只解当前选中/来源机器人
  await del(env, scopedKey(env, 'blockedlog', uid));
  await updateBannedIndex(env, uid, false); // 索引先更新，面板刷新立马消失
}

// ---------- D1（可选）：定时删除 / 验证超时 / 拦截记录 ----------
async function d1(env, sql, ...args) {
  if (!env.DB) return null;
  try { return await env.DB.prepare(sql).bind(...args).all(); } catch { return null; }
}
async function ensureTables(env) {
  if (!env.DB) return;
  await d1(env, 'CREATE TABLE IF NOT EXISTS delmsg (chat_id TEXT, msg_id INTEGER, at INTEGER)');
  await d1(env, 'CREATE TABLE IF NOT EXISTS chal_index (verify_id TEXT PRIMARY KEY, user_id TEXT, expires_at INTEGER)');
  await d1(env, 'CREATE TABLE IF NOT EXISTS blocked_logs (id INTEGER PRIMARY KEY AUTOINCREMENT, uid TEXT, name TEXT, username TEXT, reason TEXT, preview TEXT, created_at INTEGER)');
  await d1(env, 'ALTER TABLE blocked_logs ADD COLUMN tag TEXT'); // 旧表补列，已有则报错被 d1 吞掉
}
async function scheduleDelete(env, chatId, msgId, delaySec) {
  if (!msgId) return;
  // delmsg 的 chat_id 带 tag（双机器人时 "2:<chatId>"），定时任务才知道用哪个机器人删
  if (env.DB) { await ensureTables(env); await d1(env, 'INSERT INTO delmsg VALUES (?,?,?)', env.BOT_TOKEN2 ? `${tagOf(env)}:${chatId}` : String(chatId), msgId, Date.now() + delaySec * 1000); }
  else await put(env, `${scopedPrefix(env, 'delmsg')}${chatId}:${msgId}`, String(Date.now() + delaySec * 1000), delaySec + 3600);
}
async function recordBlocked(env, user, reason, preview, hit) {
  // 封禁原因存 KV（子机器人没有 D1 也能看）：双机器人 blockedlog:<tag>:<uid>，
  // 单机器人 blockedlog:<uid>，和黑名单一样按机器人分开。
  await put(env, scopedKey(env, 'blockedlog', user.id), {
    reason: reason || '', hit: hit || '', preview: String(preview || '').slice(0, 200),
    name: user.first_name || '', username: user.username || '', at: Date.now(),
  });
  if (!env.DB) return;
  await ensureTables(env);
  await d1(env, 'INSERT INTO blocked_logs (uid,name,username,reason,preview,created_at,tag) VALUES (?,?,?,?,?,?,?)',
    String(user.id), user.first_name || '', user.username || '', reason, String(preview || '').slice(0, 200), Date.now(), tagOf(env));
}

export async function ban(env, user, reason, preview, notice, hit) {
  await put(env, bannedKey(env, user.id), '1');
  await updateBannedIndex(env, user.id, true);
  await del(env, scopedKey(env, 'verified', user.id)); // 只清本机器人的免验证
  await recordBlocked(env, user, reason, preview, hit);
  if (notice) await tg(env, 'sendMessage', { chat_id: Number(user.id), text: notice });
}

// ---------- 验证 ----------
const EMOJIS = ['🍎', '🍌', '🍇', '🍓', '🍒', '🥝', '🍑', '🍍'];
function makeChallenge(mode) {
  const pick = (arr) => arr[Math.floor(Math.random() * arr.length)];
  if (mode === 'emoji') {
    const answer = pick(EMOJIS);
    const opts = new Set([answer]);
    while (opts.size < 4) opts.add(pick(EMOJIS));
    return { prompt: `请选择 ${answer}`, options: [...opts].sort(() => Math.random() - 0.5), answer };
  }
  if (mode === 'sticker_quiz') {
    const pairs = [['🐶', '小狗'], ['🐱', '小猫'], ['🐸', '青蛙'], ['🦆', '鸭子'], ['🐷', '小猪'], ['🦊', '狐狸']];
    const [face, answer] = pick(pairs);
    const opts = new Set([answer]);
    while (opts.size < 4) opts.add(pick(pairs)[1]);
    return { prompt: `${face}\n上图是什么？请选择`, options: [...opts].sort(() => Math.random() - 0.5), answer };
  }
  if (mode === 'image_code') {
    const code = String(Math.floor(1000 + Math.random() * 9000));
    const opts = new Set([code]);
    while (opts.size < 4) opts.add(String(Math.floor(1000 + Math.random() * 9000)));
    const styled = code.split('').map((d) => '０１２３４５６７８９'[Number(d)]).join(' ');
    return { prompt: `验证码：【 ${styled} 】\n请选择相同的数字`, options: [...opts].sort(() => Math.random() - 0.5), answer: code };
  }
  if (mode === 'curve_drag') {
    // 曲线拖动的按钮版：按顺序依次点 1 → 2 → 3
    return { prompt: '请按顺序依次点击：1 → 2 → 3', options: ['2', '3', '1'], answer: '1,2,3', sequence: true };
  }
  // quiz 算术问答
  const a = 2 + Math.floor(Math.random() * 18);
  const b = 2 + Math.floor(Math.random() * 18);
  const answer = String(a + b);
  const opts = [answer, String(a + b + 1), String(a + b - 1), String(a + b + 10)];
  return { prompt: `${a} + ${b} = ?`, options: opts.sort(() => Math.random() - 0.5), answer };
}

async function startChallenge(env, pm, msg) {
  const uid = String(msg.from.id);
  const id = Math.random().toString(36).slice(2, 10);
  const ch = makeChallenge(pm.verificationMode);
  const expiresAt = Date.now() + pm.verifyTimeoutMinutes * 60000;
  const dbId = env.BOT_TOKEN2 ? `${tagOf(env)}:${id}` : id;
  const prevId = await get(env, scopedKey(env, 'chaluser', uid));
  if (prevId && prevId !== dbId) {
    await del(env, `chal:${prevId}`);
    if (env.DB) { await ensureTables(env); await d1(env, 'DELETE FROM chal_index WHERE verify_id=?', prevId); }
  }
  await put(env, scopedKey(env, 'chaluser', uid), dbId, pm.verifyTimeoutMinutes * 60 + 120);
  await put(env, `chal:${dbId}`, { uid, answer: ch.answer, sequence: !!ch.sequence, progress: 0, failures: 0, expiresAt, startMsgId: msg.message_id, tag: tagOf(env) }, pm.verifyTimeoutMinutes * 60 + 120);
  if (env.DB) { await ensureTables(env); await d1(env, 'INSERT OR REPLACE INTO chal_index VALUES (?,?,?)', dbId, uid, expiresAt); }
  const mins = Math.round(pm.verifiedDays * 1440);
  await tg(env, 'sendMessage', {
    chat_id: msg.chat.id,
    text: `🔐 请完成验证（${pm.verifyTimeoutMinutes} 分钟内，超时封禁）\n${ch.prompt}\n通过后 ${mins} 分钟内免验证，请重新发送消息。`,
    reply_markup: { inline_keyboard: [ch.options.map((o) => ({ text: o, callback_data: `v:${dbId}:${o}` }))] },
  });
}

async function answerChallenge(env, pm, cq, dbId, choice) {
  const state = await getJSON(env, `chal:${dbId}`);
  if (!state || String(cq.from.id) !== state.uid) return;
  const chalEnv = env.BOT_TOKEN2 ? envForTag(env, state.tag === '2' ? '2' : '1') : env;
  if (state.sequence) {
    const steps = String(state.answer).split(',');
    if (choice === steps[state.progress || 0]) {
      state.progress = (state.progress || 0) + 1;
      if (state.progress < steps.length) {
        await put(env, `chal:${dbId}`, state, 600);
        await tg(chalEnv, 'answerCallbackQuery', { callback_query_id: cq.id, text: `对了，继续点 ${steps[state.progress]}` });
        return;
      }
      choice = state.answer; // 全部点对，走下面通过流程
    }
  }
  if (choice === state.answer) {
    await del(env, `chal:${dbId}`);
    await del(env, scopedKey(chalEnv, 'chaluser', state.uid));
    if (env.DB) await d1(env, 'DELETE FROM chal_index WHERE user_id=?', String(state.uid));
    const ttl = Math.max(60, Math.round(pm.verifiedDays * 86400));
    await put(env, scopedKey(chalEnv, 'verified', state.uid), '1', ttl); // 只免本机器人验证
    if (cq.message?.message_id) await tg(chalEnv, 'deleteMessage', { chat_id: cq.message.chat.id, message_id: cq.message.message_id });
    if (state.startMsgId) await tg(chalEnv, 'deleteMessage', { chat_id: cq.message.chat.id, message_id: state.startMsgId });
    const mins = Math.round(pm.verifiedDays * 1440);
    await sendAndExpire(chalEnv, cq.message.chat.id, `✅ 验证通过，${mins} 分钟内免验证，请重新发送您的消息。`, pm.verifyPassedDeleteSec ?? 60);
    return;
  }
  state.failures = (state.failures || 0) + 1;
  if (state.failures >= pm.maxVerifyFailures) {
    await del(env, `chal:${dbId}`);
    if (env.DB) await d1(env, 'DELETE FROM chal_index WHERE verify_id=?', dbId);
    await ban(chalEnv, cq.from, '验证失败', '', '🚫 验证失败次数过多，已封禁');
  } else {
    await put(env, `chal:${dbId}`, state, pm.verifyTimeoutMinutes * 60 + 120);
    await tg(env, 'answerCallbackQuery', { callback_query_id: cq.id, text: '不对，再试一次', show_alert: true });
  }
}

// ---------- 管理员面板 ----------
const HOME_ROWS = [
  [{ text: '🚫 黑名单', callback_data: 'adm:banned' }, { text: '👥 访客统计', callback_data: 'adm:stats' }],
  [{ text: '🔤 屏蔽词', callback_data: 'adm:keywords' }, { text: '🛡️ 验证设置', callback_data: 'adm:verify' }],
  [{ text: '👋 欢迎语', callback_data: 'adm:welcome' }, { text: '💬 自动回复', callback_data: 'adm:autoreply' }],
  [{ text: '⚙️ 更多设置', callback_data: 'adm:more' }],
];
const BACK = [{ text: '⬅️ 返回', callback_data: 'adm:home' }];
const MODES = [['quiz', '❓ 问答'], ['emoji', '😀 表情'], ['sticker_quiz', '🎨 贴纸'], ['image_code', '🔢 图片数字'], ['curve_drag', '🧩 曲线拖动'], ['off', '🚫 关闭']];

// 机器人用户名从环境变量读（BOT_USERNAME / BOT_USERNAME2），代码里不写死个人信息。
function botNameForTag(env, tag) {
  const name = tag === '2' ? env.BOT_USERNAME2 : env.BOT_USERNAME;
  return name ? `@${String(name).replace(/^@/, '')}` : (tag === '2' ? '子二' : '子一');
}
function botName(env) { return botNameForTag(env, env.BOT_TAG === '2' ? '2' : '1'); }
function selectorRows(env) {
  return [
    [{ text: botNameForTag(env, '1'), callback_data: 'adm:bot:1' }],
    [{ text: botNameForTag(env, '2'), callback_data: 'adm:bot:2' }],
  ];
}
// 指定机器人的 token：子二用 BOT_TOKEN2，子一用入口保留的 BOT_TOKEN1
//（子二 update 里 BOT_TOKEN 已被换成子二的；单机器人时就是 BOT_TOKEN）。
function tokenForTag(env, tag) {
  if (tag === '2') return env.BOT_TOKEN2 || env.BOT_TOKEN;
  return env.BOT_TOKEN1 || env.BOT_TOKEN;
}
function envForTag(env, tag) {
  return { ...env, BOT_TOKEN: tokenForTag(env, tag), BOT_TAG: tag };
}
// file_id 不能跨机器人用：在子一换的图，子二聊天里发不出来（没图）。
// 换图时把图片存进 KV，面板改用 Worker 自己的图片地址，两个机器人都能发。
async function storeWelcomeImage(env, fileId, tag, kind = 'welcome') {
  if (!env.WORKER_ORIGIN || !fileId) return null;
  try {
    const info = await tg(env, 'getFile', { file_id: fileId });
    const filePath = info?.result?.file_path;
    if (!filePath) return null;
    const r = await fetch(`https://api.telegram.org/file/bot${env.BOT_TOKEN}/${filePath}`);
    if (!r.ok) return null;
    const buf = await r.arrayBuffer();
    if (!buf.byteLength || buf.byteLength > 20 * 1024 * 1024) return null;
    const ext = filePath.split('.').pop().toLowerCase();
    const ct = { jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp', gif: 'image/gif' }[ext] || 'image/jpeg';
    await kv(env).put(`${kind}_img:${tag}`, buf, { metadata: { ct } });
    return `${env.WORKER_ORIGIN}/welcome-img?bot=${tag}&kind=${kind}&v=${Date.now()}`;
  } catch { return null; }
}
async function imageForDisplay(env, img, tag) {
  const v = String(img || '').trim();
  if (!v || v.startsWith('http')) return v;
  // 旧 file_id 不知道是哪个机器人发的，两个 token 都试一遍
  let url = await storeWelcomeImage(env, v, tag);
  if (!url && env.BOT_TOKEN2) {
    const other = env.BOT_TOKEN === env.BOT_TOKEN2 ? tokenForTag(env, '1') : env.BOT_TOKEN2;
    if (other && other !== env.BOT_TOKEN) url = await storeWelcomeImage({ ...env, BOT_TOKEN: other }, v, tag);
  }
  return url || v;
}

// Telegram 拉 Worker 图片地址经常失败（面板没图）。地址只作存储，
// 显示时把 KV 里的图片用当前机器人上传一次，换成它自己的 file_id 并缓存。
async function displayImage(env, img, ownerTag, chatId) {
  const v = String(img || '').trim();
  if (!v.includes('/welcome-img?')) return v;
  const ver = new URL(v).searchParams.get('v') || '0';
  const sendingTag = env.BOT_TOKEN2 && env.BOT_TOKEN === env.BOT_TOKEN2 ? '2' : '1';
  const kind = new URL(v).searchParams.get('kind') === 'panel' ? 'panel' : 'welcome';
  const cacheKey = `${kind}_img_file:${sendingTag}:${ownerTag}:${ver}`;
  const cached = await get(env, cacheKey);
  if (cached) return cached;
  const got = await kv(env).getWithMetadata(`${kind}_img:${ownerTag}`, { type: 'arrayBuffer' }).catch(() => null);
  if (!got?.value) return v;
  const up = await tgUpload(env, 'sendPhoto', { chat_id: chatId, disable_notification: true },
    'photo', new Blob([got.value], { type: got.metadata?.ct || 'image/jpeg' }), 'welcome.jpg');
  const photos = up?.result?.photo;
  const fileId = photos?.[photos.length - 1]?.file_id;
  if (up?.result?.message_id) await tg(env, 'deleteMessage', { chat_id: chatId, message_id: up.result.message_id });
  if (!fileId) return v;
  await put(env, cacheKey, fileId);
  return fileId;
}

// 简介有语言版本：只设默认版，中文客户端还是显示旧的中文版，两个都设。
async function setDescription(botEnv, text) {
  const description = String(text || '').slice(0, 512);
  const results = [];
  for (const language_code of [undefined, 'zh', 'en']) {
    const r = await tg(botEnv, 'setMyDescription', language_code ? { description, language_code } : { description });
    results.push({ language_code: language_code || 'default', ok: !!r?.ok, error: r?.description || '' });
  }
  return results;
}

// 记住当前面板消息，管理员再点 /start 时删掉上一个面板和 /start 本身。
async function rememberPanel(env, chatId, msgId) {
  const tag = env.BOT_TOKEN2 && env.BOT_TOKEN === env.BOT_TOKEN2 ? '2' : '1';
  if (msgId) await put(env, `adm_panel:${chatId}:${tag}`, String(msgId));
}

async function showSelector(env, chatId, editMsgId, arrivalTag) {
  const text = '🤖 <b>选择机器人</b>';
  const markup = { inline_keyboard: selectorRows(env) };
  // 在哪个机器人聊天里打开，就用哪个机器人的图（按到达机器人判定，不看选中状态）。
  const tag = arrivalTag === '2' ? '2' : '1';
  const cfgEnv = env.BOT_TOKEN2 ? envForTag(env, tag) : env;
  const { raw, pm } = await loadConfig(cfgEnv);
  let img = await imageForDisplay(env, pm.panelImageUrl, tag);
  if (img && pm.panelImageUrl && img !== pm.panelImageUrl) { pm.panelImageUrl = img; await saveConfig(cfgEnv, raw, pm); }
  img = await displayImage(env, img, tag, chatId);
  // 简介同步到当前机器人（子二之前没设置过，所以一个有一个没有）
  const desc = String(pm.botDescriptionText || pm.welcomeText || '').trim();
  if (desc) await setDescription(env, desc);
  if (editMsgId) {
    const r = await tg(env, 'editMessageMedia', { chat_id: chatId, message_id: editMsgId, media: { type: 'photo', media: img, caption: text, parse_mode: 'HTML' }, reply_markup: markup });
    if (r?.ok) { await rememberPanel(env, chatId, editMsgId); return; }
    const r2 = await tg(env, 'editMessageCaption', { chat_id: chatId, message_id: editMsgId, caption: text, parse_mode: 'HTML', reply_markup: markup });
    if (r2?.ok) { await rememberPanel(env, chatId, editMsgId); return; }
    const r3 = await tg(env, 'editMessageText', { chat_id: chatId, message_id: editMsgId, text, parse_mode: 'HTML', reply_markup: markup });
    if (r3?.ok) { await rememberPanel(env, chatId, editMsgId); return; }
  }
  let r = await tg(env, 'sendPhoto', { chat_id: chatId, photo: img, caption: text, parse_mode: 'HTML', reply_markup: markup });
  if (!r?.ok) r = await tg(env, 'sendMessage', { chat_id: chatId, text, parse_mode: 'HTML', reply_markup: markup });
  await rememberPanel(env, chatId, r?.result?.message_id);
}

async function showPanel(env, pm, chatId, editMsgId) {
  const text = (env.BOT_TOKEN2 ? `🤖 ${botName(env)}\n\n` : '') + '🏠 <b>你好，管理员！</b>\n点击下方按钮进入对应功能。';
  const markup = { inline_keyboard: env.BOT_TOKEN2 ? [...HOME_ROWS, [{ text: '⬅️ 返回选机器人', callback_data: 'adm:bots' }]] : HOME_ROWS };
  const img = await displayImage(env, await imageForDisplay(env, pm.panelImageUrl, tagOf(env)), tagOf(env), chatId);
  if (editMsgId) {
    if (img) {
      const r = await tg(env, 'editMessageMedia', { chat_id: chatId, message_id: editMsgId, media: { type: 'photo', media: img, caption: text, parse_mode: 'HTML' }, reply_markup: markup });
      if (r?.ok) { await rememberPanel(env, chatId, editMsgId); return; }
    }
    const r = await tg(env, 'editMessageCaption', { chat_id: chatId, message_id: editMsgId, caption: text, parse_mode: 'HTML', reply_markup: markup });
    if (r?.ok) { await rememberPanel(env, chatId, editMsgId); return; }
    const r2 = await tg(env, 'editMessageText', { chat_id: chatId, message_id: editMsgId, text, parse_mode: 'HTML', reply_markup: markup });
    if (r2?.ok) { await rememberPanel(env, chatId, editMsgId); return; }
  }
  if (img) {
    const r = await tg(env, 'sendPhoto', { chat_id: chatId, photo: img, caption: text, parse_mode: 'HTML', reply_markup: markup });
    if (r?.ok) { await rememberPanel(env, chatId, r.result?.message_id); return; }
  }
  const r = await tg(env, 'sendMessage', { chat_id: chatId, text, parse_mode: 'HTML', reply_markup: markup });
  await rememberPanel(env, chatId, r?.result?.message_id);
}

async function editPanel(env, chatId, msgId, text, rows, img) {
  const markup = { inline_keyboard: [...rows, BACK] };
  if (img) {
    const media = await displayImage(env, img, tagOf(env), chatId);
    const r = await tg(env, 'editMessageMedia', { chat_id: chatId, message_id: msgId, media: { type: 'photo', media, caption: text.slice(0, 1024), parse_mode: 'HTML' }, reply_markup: markup });
    if (r?.ok) return;
  }
  const r = await tg(env, 'editMessageCaption', { chat_id: chatId, message_id: msgId, caption: text.slice(0, 1024), parse_mode: 'HTML', reply_markup: markup });
  if (r?.ok) return;
  await tg(env, 'editMessageText', { chat_id: chatId, message_id: msgId, text, parse_mode: 'HTML', reply_markup: markup });
}

async function section(env, pm, chatId, msgId, name) {
  if (name === 'banned') {
    const ids = await bannedIds(env); // 只列当前选中机器人，读索引不读 list（list 有延迟）
    let logs = {};
    if (env.DB && ids.length) {
      await ensureTables(env);
      const r = env.BOT_TOKEN2
        ? await d1(env, 'SELECT uid, preview, reason FROM blocked_logs WHERE tag=? ORDER BY id DESC LIMIT 200', tagOf(env))
        : await d1(env, 'SELECT uid, preview, reason FROM blocked_logs ORDER BY id DESC LIMIT 200');
      for (const row of r?.results || []) if (!logs[row.uid]) logs[row.uid] = row;
    }
    // 每人一行：id + 封禁原因 + 原文，如 触发屏蔽词: 原文（KV 记录优先，D1 旧记录兜底）
    const lines = [];
    for (const id of ids) {
      const log = (await getJSON(env, scopedKey(env, 'blockedlog', id))) || logs[id];
      if (!log) { lines.push(`<code>${esc(id)}</code> 无记录`); continue; }
      const head = log.reason === '违禁词' ? '触发屏蔽词' : (log.reason || '封禁');
      const preview = String(log.preview || '').slice(0, 80);
      lines.push(`<code>${esc(id)}</code> ${esc(head)}${preview ? `: ${esc(preview)}` : ''}`);
    }
    const rows = ids.slice(0, 20).map((id) => [{ text: `🔓 解封 ${id}`, callback_data: `adm:unban:${id}` }]);
    return editPanel(env, chatId, msgId, `🚫 <b>黑名单</b>（${ids.length} 人）\n\n${lines.join('\n') || '暂无'}`, rows);
  }
  if (name === 'stats') {
    const prefix = scopedPrefix(env, 'startuser'); // 只统计当前选中机器人
    const list = await kv(env).list({ prefix, limit: 100 }).catch(() => null);
    const ids = (list?.keys || []).map((k) => k.name.slice(prefix.length));
    const lines = [];
    for (const id of ids.slice(0, 30)) {
      const v = await getJSON(env, scopedKey(env, 'startuser', id));
      lines.push(`${esc(v?.name || id)}${v?.username ? ` @${esc(v.username)}` : ''} (<code>${esc(id)}</code>)`);
    }
    return editPanel(env, chatId, msgId, `👥 <b>访客统计</b>\n\n点了 /start 的人：${ids.length} 人\n\n${lines.join('\n') || '暂无'}`, []);
  }
  if (name === 'keywords') {
    const words = parseKeywords(pm.blockedKeywords);
    return editPanel(env, chatId, msgId, `🔤 <b>屏蔽词</b>（${words.length} 个）\n\n${esc(words.join('、')) || '暂无'}\n\n封禁提示：${esc(pm.banNoticeText)}`,
      [[{ text: '➕ 添加', callback_data: 'adm:set:addkw' }, { text: '➖ 删除', callback_data: 'adm:set:delkw' }],
       [{ text: '✏️ 封禁提示', callback_data: 'adm:set:bannotice' }]]);
  }
  if (name === 'verify') {
    const rows = [];
    for (let i = 0; i < MODES.length; i += 2) {
      rows.push(MODES.slice(i, i + 2).map(([m, label]) => ({ text: (pm.verificationMode === m ? '✅ ' : '') + label, callback_data: `adm:mode:${m}` })));
    }
    rows.push([{ text: '⏱ 免验证分钟', callback_data: 'adm:set:vmins' }, { text: '⏰ 超时分钟', callback_data: 'adm:set:vtimeout' }]);
    rows.push([{ text: '❌ 失败次数', callback_data: 'adm:set:maxfail' }, { text: '🗑 提示删除秒', callback_data: 'adm:set:vpassdel' }]);
    return editPanel(env, chatId, msgId,
      `🛡️ <b>验证设置</b>\n\n方式：${pm.verificationMode}\n免验证：${Math.round(pm.verifiedDays * 1440)} 分钟（动态）\n超时：${pm.verifyTimeoutMinutes} 分钟封禁\n最多失败：${pm.maxVerifyFailures} 次\n通过提示：${pm.verifyPassedDeleteSec ?? 60} 秒后删除（0=不删）`, rows);
  }
  if (name === 'welcome') {
    return editPanel(env, chatId, msgId,
      `👋 <b>欢迎语</b>\n\n访客点 /start 时弹出，${pm.verifyPassedDeleteSec ?? 60} 秒后删除\n\n${esc(pm.welcomeText) || '（未设置）'}`,
      [[{ text: '✏️ 修改欢迎语', callback_data: 'adm:set:welcome' }], [{ text: '🖼 换访客欢迎图', callback_data: 'adm:set:welcomeimg' }]],
      pm.welcomeImageUrl);
  }
  if (name === 'autoreply') {
    return editPanel(env, chatId, msgId,
      `💬 <b>自动回复</b>\n\n状态：${pm.autoReplyEnabled ? '开' : '关'}\n内容：${esc(pm.autoReplyText)}\n删除秒数：${pm.autoReplyDeleteSec}\n间隔分钟：${pm.autoReplyCooldownMinutes}（0=每条都回）`,
      [[{ text: '开关', callback_data: 'adm:toggle:autoreply' }, { text: '✏️ 改内容', callback_data: 'adm:set:autoreply' }],
       [{ text: '改删除秒数', callback_data: 'adm:set:ardel' }, { text: '改间隔分钟', callback_data: 'adm:set:arcd' }]]);
  }
  // more
  return editPanel(env, chatId, msgId,
    `⚙️ <b>更多设置</b>\n\n机器人简介：${esc(pm.botDescriptionText || pm.welcomeText || '（未设置）')}`,
    [[{ text: '✏️ 改机器人简介', callback_data: 'adm:set:botdesc' }], [{ text: '🖼 换面板图', callback_data: 'adm:set:panelimg' }]]);
}

const PROMPTS = {
  addkw: '✏️ 发送要添加的屏蔽词', delkw: '✏️ 发送要删除的屏蔽词', welcome: '✏️ 发送新的欢迎语',
  autoreply: '✏️ 发送新的自动回复内容', vmins: '✏️ 发送免验证分钟数', vtimeout: '✏️ 发送验证超时分钟数',
  maxfail: '✏️ 发送最多失败次数', vpassdel: '✏️ 发送验证通过提示自动删除秒数（0=不删）', ardel: '✏️ 发送自动回复删除秒数', arcd: '✏️ 发送自动回复间隔分钟（0=每条都回）',
  botdesc: '✏️ 发送新的机器人简介', bannotice: '✏️ 发送新的封禁提示', unban: '✏️ 发送要解封的 ID', welcomeimg: '🖼 直接发访客欢迎图给我', panelimg: '🖼 直接发面板图给我',
};

async function applyInput(env, raw, pm, action, msg) {
  const text = String(msg.text || '').trim();
  const num = Number(text);
  switch (action) {
    case 'addkw': {
      const words = parseKeywords(pm.blockedKeywords);
      for (const w of parseKeywords(text)) if (!words.includes(w)) words.push(w);
      pm.blockedKeywords = words.join('、'); break;
    }
    case 'delkw': pm.blockedKeywords = parseKeywords(pm.blockedKeywords).filter((w) => w !== text).join('、'); break;
    case 'welcome':
      pm.welcomeText = text;
      if (!pm.botDescriptionText) {
        await setDescription({ ...env, BOT_TOKEN: tokenForTag(env, tagOf(env)) }, text);
      }
      break;
    case 'autoreply': pm.autoReplyText = text; break;
    case 'bannotice': pm.banNoticeText = text; break;
    case 'botdesc':
      pm.botDescriptionText = text;
      // 简介要改选中机器人的：面板在哪个聊天打开，就不能用哪个的 token
      await setDescription({ ...env, BOT_TOKEN: tokenForTag(env, tagOf(env)) }, text); break;
    case 'vmins': if (num > 0) pm.verifiedDays = num / 1440; break;
    case 'vtimeout': if (num > 0) pm.verifyTimeoutMinutes = num; break;
    case 'maxfail': if (num > 0) pm.maxVerifyFailures = num; break;
    case 'vpassdel': if (num >= 0) pm.verifyPassedDeleteSec = num; break;
    case 'ardel': if (num >= 0) pm.autoReplyDeleteSec = num; break;
    case 'arcd': if (num >= 0) pm.autoReplyCooldownMinutes = num; break;
    case 'unban': await unbanUser(env, text); return '✅ 已解封'; // 只解当前选中机器人
    case 'welcomeimg':
    case 'panelimg': {
      const photo = msg.photo?.[msg.photo.length - 1];
      if (!photo) return '没收到图片';
      const kind = action === 'panelimg' ? 'panel' : 'welcome';
      const url = await storeWelcomeImage(env, photo.file_id, tagOf(env), kind);
      if (kind === 'panel') pm.panelImageUrl = url || photo.file_id;
      else pm.welcomeImageUrl = url || photo.file_id;
      break;
    }
    default: return null;
  }
  await saveConfig(env, raw, pm);
  return '✅ 已保存';
}

// ---------- 转发 ----------
// 两个机器人的访客消息都集中转发到子一的管理员聊天，表头标明来源机器人。
// dm:last = {uid, tag}（管理员直接打字回复最新访客）；
// fwd:<转发消息id> = {uid, tag}（管理员引用回复某条转发消息时找回访客）。
const MEDIA_TYPES = [
  ['photo', 'sendPhoto', true], ['video', 'sendVideo', true], ['animation', 'sendAnimation', true],
  ['document', 'sendDocument', true], ['audio', 'sendAudio', true], ['voice', 'sendVoice', true],
  ['sticker', 'sendSticker', false], ['video_note', 'sendVideoNote', false],
];
function mediaOf(msg) {
  for (const [field, method, hasCaption] of MEDIA_TYPES) {
    const v = msg[field];
    if (!v) continue;
    const fileId = Array.isArray(v) ? v[v.length - 1]?.file_id : v.file_id;
    if (fileId) return { field, method, hasCaption, fileId };
  }
  return null;
}
// 跨机器人媒体：file_id 不能跨 bot 用，copyMessage 也够不着对方的聊天，
// 只能用来源 bot 下载文件，再用目标 bot 上传（bot 下载上限 20MB）。
async function relayMedia(fromEnv, toEnv, msg, chatId) {
  const media = mediaOf(msg);
  if (!media) return null;
  const info = await tg(fromEnv, 'getFile', { file_id: media.fileId });
  const filePath = info?.result?.file_path;
  if (!filePath) return null;
  try {
    const r = await fetch(`https://api.telegram.org/file/bot${fromEnv.BOT_TOKEN}/${filePath}`);
    if (!r.ok) return null;
    const blob = await r.blob();
    const fields = { chat_id: String(chatId) };
    if (media.hasCaption && msg.caption) fields.caption = msg.caption;
    return await tgUpload(toEnv, media.method, fields, media.field, blob, filePath.split('/').pop());
  } catch (e) {
    console.error('relayMedia failed', e?.message || e);
    return null;
  }
}

async function forwardToAdmins(env, msg) {
  const uid = String(msg.from.id);
  const tag = env.BOT_TOKEN2 && env.BOT_TAG === '2' ? '2' : '1';
  const fwdEnv = env.BOT_TOKEN2 ? envForTag(env, '1') : env; // 集中到子一
  await put(env, 'dm:last', { uid, tag }); // 全局最新访客，tag 在值里
  await put(env, scopedKey(env, 'lastact', uid), String(Date.now())); // 与该访客最后往来时间（按机器人分开）
  await put(env, scopedKey(env, 'blockcand', uid), { text: messageText(msg).slice(0, 100), tag, at: Date.now() }, 86400);
  const name = `${msg.from.first_name || ''}${msg.from.username ? ` @${msg.from.username}` : ''} (${uid})`;
  const header = `🤖 ${botNameForTag(env, tag)}\n👤 ${esc(name)}`;
  for (const adminId of adminIds(env)) {
    const admin = Number(adminId);
    if (msg.text) {
      const sent = await tg(fwdEnv, 'sendMessage', { chat_id: admin, text: `${header}\n${esc(msg.text)}`, parse_mode: 'HTML', reply_markup: { inline_keyboard: [[{ text: '🔨 封禁', callback_data: `adm:ban:${tag}:${uid}` }, { text: '🚫 加入屏蔽池', callback_data: `adm:block:${tag}:${uid}` }]] } });
      if (sent?.result?.message_id) await put(env, `fwd:${sent.result.message_id}`, { uid, tag }, 30 * 86400);
    } else {
      const sent = await tg(fwdEnv, 'sendMessage', { chat_id: admin, text: header, parse_mode: 'HTML', reply_markup: { inline_keyboard: [[{ text: '🔨 封禁', callback_data: `adm:ban:${tag}:${uid}` }, { text: '🚫 加入屏蔽池', callback_data: `adm:block:${tag}:${uid}` }]] } });
      if (sent?.result?.message_id) await put(env, `fwd:${sent.result.message_id}`, { uid, tag }, 30 * 86400);
      // 同机器人直接 copy；子二的媒体要下载后用子一上传，才能进子一聊天
      const copied = tag === '1'
        ? await tg(fwdEnv, 'copyMessage', { chat_id: admin, from_chat_id: msg.chat.id, message_id: msg.message_id })
        : await relayMedia(env, fwdEnv, msg, admin);
      if (copied?.result?.message_id) await put(env, `fwd:${copied.result.message_id}`, { uid, tag }, 30 * 86400);
      else if (tag === '2') await tg(fwdEnv, 'sendMessage', { chat_id: admin, text: '（媒体转发失败）' });
    }
  }
}

async function autoReply(env, pm, uid) {
  if (!pm.autoReplyEnabled || !pm.autoReplyText) return;
  if (pm.autoReplyCooldownMinutes > 0) {
    const last = Number(await get(env, scopedKey(env, 'ar', uid))) || 0;
    if (Date.now() - last < pm.autoReplyCooldownMinutes * 60000) return;
    await put(env, scopedKey(env, 'ar', uid), String(Date.now()), pm.autoReplyCooldownMinutes * 60 + 60);
  }
  await sendAndExpire(env, Number(uid), esc(pm.autoReplyText), pm.autoReplyDeleteSec);
}

// ---------- 入口 ----------
export async function handleUpdate(env, update) {
  // update 实际从哪个机器人进来（管理员选中机器人只影响面板/配置，不影响回复路由）
  const arrivalTag = env.BOT_TOKEN2 && env.BOT_TAG === '2' ? '2' : '1';
  if (env.BOT_TOKEN2) {
    const actorId = update.callback_query?.from?.id || update.message?.from?.id;
    const data = String(update.callback_query?.data || '');
    if (actorId && isAdmin(env, actorId) && !data.startsWith('adm:bot')) {
      const sel = await get(env, `adm_selected_bot:${actorId}`);
      if (sel === '1' || sel === '2') env = { ...env, BOT_TAG: sel };
    }
  }
  const { raw, pm } = await loadConfig(env);

  if (update.callback_query) {
    const cq = update.callback_query;
    const data = String(cq.data || '');
    if (data.startsWith('v:')) {
      const parts = data.split(':');
      await answerChallenge(env, pm, cq, parts.slice(1, -1).join(':'), parts[parts.length - 1]);
      return;
    }
    if (!isAdmin(env, cq.from.id)) {
      await tg(env, 'answerCallbackQuery', { callback_query_id: cq.id, text: '仅限管理员', show_alert: true });
      return;
    }
    if (!data.startsWith('adm:unban:')) await tg(env, 'answerCallbackQuery', { callback_query_id: cq.id });
    const chatId = cq.message?.chat?.id;
    const msgId = cq.message?.message_id;
    if (data.startsWith('adm:ban:')) {
      const [, , banTag, banUid] = data.split(':');
      const banEnv = env.BOT_TOKEN2 ? envForTag(env, banTag) : env;
      const { pm: banPm } = await loadConfig(banEnv);
      await ban(banEnv, { id: banUid }, '手动封禁', '', banPm.banNoticeText);
      await tg(env, 'answerCallbackQuery', { callback_query_id: cq.id, text: '✅ 已封禁', show_alert: true });
      await tg(env, 'editMessageReplyMarkup', { chat_id: chatId, message_id: msgId, reply_markup: { inline_keyboard: [] } });
      return;
    }
    if (data === 'adm:bots') return showSelector(env, chatId, msgId, arrivalTag);
    if (data.startsWith('adm:bot:')) {
      const tag = data.slice(8) === '2' ? '2' : '1';
      await put(env, `adm_selected_bot:${cq.from.id}`, tag);
      const envSel = { ...env, BOT_TAG: tag };
      const { pm: pmSel } = await loadConfig(envSel);
      return showPanel(envSel, pmSel, chatId, msgId);
    }
    if (data === 'adm:cancelinput') {
      await del(env, `adm_input:${cq.from.id}`);
      await tg(env, 'answerCallbackQuery', { callback_query_id: cq.id, text: '已取消' });
      return showPanel(env, pm, chatId, msgId);
    }
    if (data === 'adm:home') return showPanel(env, pm, chatId, msgId);
    if (data.startsWith('adm:unban:')) {
      await unbanUser(env, data.slice(10)); // 只解当前选中机器人，索引同步移除
      // 反馈必须看得见：show_alert 弹窗，且整个回调只 answer 这一次
      //（上面已跳过通用 answerCallbackQuery，否则第二次会被 Telegram 忽略）。
      await tg(env, 'answerCallbackQuery', { callback_query_id: cq.id, text: '✅ 已解封', show_alert: true });
      return section(env, pm, chatId, msgId, 'banned');
    }
    if (data.startsWith('adm:block:')) {
      const rest = data.slice(10).split(':');
      let uid = rest[rest.length - 1];
      let cand = null;
      if (env.BOT_TOKEN2 && rest.length === 2) {
        cand = await getJSON(env, scopedKey(envForTag(env, rest[0] === '2' ? '2' : '1'), 'blockcand', uid));
      } else if (env.BOT_TOKEN2) {
        // 旧转发消息的按钮没带 tag：两个机器人的候选里取最新一条
        const c1 = await getJSON(env, scopedKey(envForTag(env, '1'), 'blockcand', uid));
        const c2 = await getJSON(env, scopedKey(envForTag(env, '2'), 'blockcand', uid));
        cand = (c2?.at || 0) > (c1?.at || 0) ? c2 : c1;
      } else {
        cand = await getJSON(env, scopedKey(env, 'blockcand', uid));
      }
      // 屏蔽词加进访客来源机器人的配置（面板当前选的可能是另一个），
      // 封禁通知也用来源机器人发；确认消息回当前聊天（子一）。
      const tag = cand?.tag === '2' ? '2' : '1';
      let cfgEnv = env; let cfgRaw = raw; let cfgPm = pm;
      if (env.BOT_TOKEN2 && tag !== env.BOT_TAG) {
        cfgEnv = envForTag(env, tag);
        ({ raw: cfgRaw, pm: cfgPm } = await loadConfig(cfgEnv));
      }
      if (cand?.text) {
        const words = parseKeywords(cfgPm.blockedKeywords);
        if (!words.includes(cand.text)) { words.push(cand.text); cfgPm.blockedKeywords = words.join('、'); await saveConfig(cfgEnv, cfgRaw, cfgPm); }
      }
      await ban(env.BOT_TOKEN2 ? envForTag(env, tag) : env, { id: uid }, '疑似人机', cand?.text || '', cfgPm.banNoticeText);
      await tg(env, 'sendMessage', { chat_id: chatId, text: '✅ 已加入屏蔽池并封禁' });
      return;
    }
    if (data.startsWith('adm:mode:')) {
      pm.verificationMode = data.slice(9);
      await saveConfig(env, raw, pm);
      return section(env, pm, chatId, msgId, 'verify');
    }
    if (data === 'adm:toggle:autoreply') {
      pm.autoReplyEnabled = !pm.autoReplyEnabled;
      await saveConfig(env, raw, pm);
      return section(env, pm, chatId, msgId, 'autoreply');
    }
    if (data.startsWith('adm:set:')) {
      const action = data.slice(8);
      await put(env, `adm_input:${cq.from.id}`, { action, panelMsgId: msgId }, 600);
      return editPanel(env, chatId, msgId, PROMPTS[action] || '✏️ 请发送内容', [[{ text: '❌ 取消', callback_data: 'adm:cancelinput' }]], action === 'welcomeimg' ? pm.welcomeImageUrl : action === 'panelimg' ? pm.panelImageUrl : undefined);
    }
    const sec = { 'adm:banned': 'banned', 'adm:stats': 'stats', 'adm:keywords': 'keywords', 'adm:verify': 'verify', 'adm:welcome': 'welcome', 'adm:autoreply': 'autoreply', 'adm:more': 'more' }[data];
    if (sec) return section(env, pm, chatId, msgId, sec);
    return;
  }

  const msg = update.message;
  if (!msg || msg.chat?.type !== 'private' || !msg.from || msg.from.is_bot) return;
  const uid = String(msg.from.id);
  const text = String(msg.text || '').trim();

  if (isAdmin(env, uid)) {
    // 设置输入优先，绝不转发
    const pending = await getJSON(env, `adm_input:${uid}`);
    if (pending?.action) {
      await del(env, `adm_input:${uid}`);
      const done = await applyInput(env, raw, pm, pending.action, msg);
      await tg(env, 'deleteMessage', { chat_id: msg.chat.id, message_id: msg.message_id });
      if (pending.panelMsgId) await editPanel(env, msg.chat.id, pending.panelMsgId, done || '✅ 已保存', [], pending.action === 'welcomeimg' ? pm.welcomeImageUrl : pending.action === 'panelimg' ? pm.panelImageUrl : undefined);
      return;
    }
    if (text === '/start' || text.startsWith('/start ')) {
      // 清掉旧访客键盘（客户端会一直保留，直到收到 remove_keyboard）
      const kb = await tg(env, 'sendMessage', { chat_id: msg.chat.id, text: '⌨️', reply_markup: { remove_keyboard: true } });
      if (kb?.result?.message_id) await tg(env, 'deleteMessage', { chat_id: msg.chat.id, message_id: kb.result.message_id });
      const prev = await get(env, `adm_panel:${msg.chat.id}:${arrivalTag}`);
      if (prev) await tg(env, 'deleteMessage', { chat_id: msg.chat.id, message_id: Number(prev) });
      const prevStart = await get(env, `adm_start:${msg.chat.id}:${arrivalTag}`);
      if (prevStart) await tg(env, 'deleteMessage', { chat_id: msg.chat.id, message_id: Number(prevStart) });
      await put(env, `adm_start:${msg.chat.id}:${arrivalTag}`, String(msg.message_id)); // 本次 /start 留着，下次再删
      return env.BOT_TOKEN2 ? showSelector(env, msg.chat.id, undefined, arrivalTag) : showPanel(env, pm, msg.chat.id);
    }
    // 回复访客：引用某条转发消息 -> 回那个访客；直接打字 -> 回最新访客。
    // 都用访客来源机器人的 token 发，访客在哪个机器人聊就收到哪个机器人的回复。
    let target = null;
    if (msg.reply_to_message?.message_id) {
      target = await getJSON(env, `fwd:${msg.reply_to_message.message_id}`);
      if (!target?.uid) { // 旧转发消息没映射时，从表头文字里抠 id
        const m = String(msg.reply_to_message.text || msg.reply_to_message.caption || '').match(/\((\d+)\)/);
        if (m) target = { uid: m[1], tag: arrivalTag };
      }
    }
    if (!target?.uid) target = await getJSON(env, 'dm:last');
    if (!target?.uid) { await tg(env, 'sendMessage', { chat_id: msg.chat.id, text: '还没有访客消息可回复' }); return; }
    const tag = target.tag === '2' ? '2' : '1';
    const replyEnv = env.BOT_TOKEN2 ? envForTag(env, tag) : env;
    // 超过 10 分钟没往来就不再发给访客，提示管理员（防误发给旧访客）
    const lastAct = Number(await get(env, scopedKey(replyEnv, 'lastact', target.uid))) || 0;
    if (!lastAct || Date.now() - lastAct > 10 * 60000) {
      await tg(env, 'deleteMessage', { chat_id: msg.chat.id, message_id: msg.message_id });
      await sendAndExpire(env, msg.chat.id, '已超过10分钟未往来，消息未发送', 5);
      return;
    }
    await put(env, scopedKey(replyEnv, 'lastact', target.uid), String(Date.now())); // 管理员回复也算往来
    if (msg.text) {
      await tg(replyEnv, 'sendMessage', { chat_id: Number(target.uid), text: msg.text });
    } else if (tag === arrivalTag) {
      await tg(replyEnv, 'copyMessage', { chat_id: Number(target.uid), from_chat_id: msg.chat.id, message_id: msg.message_id });
    } else {
      // 管理员在子一发的媒体要回给子二访客：下载后用子二上传
      const sent = await relayMedia(envForTag(env, arrivalTag), replyEnv, msg, Number(target.uid));
      if (!sent?.ok) await tg(env, 'sendMessage', { chat_id: msg.chat.id, text: '媒体发送失败' });
    }
    return;
  }

  // 访客
  if ((await get(env, bannedKey(envForTag(env, arrivalTag), uid))) === '1') return; // 只查访客所在机器人
  if (text === '/start' || text.startsWith('/start ')) {
    await put(env, scopedKey(env, 'startuser', uid), { name: msg.from.first_name || '', username: msg.from.username || '', at: Date.now() });
    // 访客 /start 先弹欢迎图/欢迎语，跟验证通过提示一起删（verifyPassedDeleteSec，默认 60 秒）
    const welcomeDelSec = pm.verifyPassedDeleteSec ?? 60;
    if (pm.welcomeImageUrl) {
      const img = await displayImage(env, await imageForDisplay(env, pm.welcomeImageUrl, arrivalTag), arrivalTag, msg.chat.id);
      const sent = img ? await tg(env, 'sendPhoto', { chat_id: msg.chat.id, photo: img, caption: pm.welcomeText || undefined }) : null;
      if (sent?.result?.message_id) if (welcomeDelSec > 0) await scheduleDelete(env, msg.chat.id, sent.result.message_id, welcomeDelSec);
      else if (pm.welcomeText) await sendAndExpire(env, msg.chat.id, esc(pm.welcomeText), welcomeDelSec);
    } else if (pm.welcomeText) await sendAndExpire(env, msg.chat.id, esc(pm.welcomeText), welcomeDelSec);
    if (pm.verificationMode === 'off' || (await get(env, scopedKey(env, 'verified', uid)))) {
      await sendAndExpire(env, msg.chat.id, '✅ 已验证，直接发消息即可。', 5);
      await scheduleDelete(env, msg.chat.id, msg.message_id, 5);
      return;
    }
    await startChallenge(env, pm, msg);
    return;
  }

  const hit = matchBlocked(messageText(msg), pm.blockedKeywords);
  if (hit) {
    await ban(env, msg.from, '违禁词', messageText(msg), pm.banNoticeText, hit);
    return;
  }

  if (pm.verificationMode !== 'off' && !(await get(env, scopedKey(env, 'verified', uid)))) {
    await startChallenge(env, pm, msg); // 验证前消息丢弃
    return;
  }
  // 动态免验证：只按访客消息间隔刷新
  const ttl = Math.max(60, Math.round(pm.verifiedDays * 86400));
  await put(env, scopedKey(env, 'verified', uid), '1', ttl); // 动态刷新只刷本机器人
  await forwardToAdmins(env, msg);
  await autoReply(env, pm, uid);
}

// ---------- 定时任务：自动删除 + 验证超时封禁 ----------
export async function handleScheduled(env) {
  await ensureTables(env);
  const now = Date.now();
  if (env.DB) {
    const due = await d1(env, 'SELECT chat_id,msg_id FROM delmsg WHERE at<=? LIMIT 100', now);
    for (const r of due?.results || []) {
      const m = env.BOT_TOKEN2 ? String(r.chat_id).match(/^([12]):(.+)$/) : null;
      const delEnv = m ? envForTag(env, m[1]) : env;
      await tg(delEnv, 'deleteMessage', { chat_id: Number(m ? m[2] : r.chat_id), message_id: r.msg_id });
      await d1(env, 'DELETE FROM delmsg WHERE chat_id=? AND msg_id=?', r.chat_id, r.msg_id);
    }
    const expired = await d1(env, 'SELECT verify_id,user_id FROM chal_index WHERE expires_at<=? LIMIT 100', now);
    for (const r of expired?.results || []) {
      const chal = await getJSON(env, `chal:${r.verify_id}`);
      const chalTag = chal?.tag === '2' ? '2' : '1';
      const alreadyVerified = await get(env, scopedKey(env.BOT_TOKEN2 ? envForTag(env, chalTag) : env, 'verified', r.user_id));
      if (chal && !alreadyVerified) {
        const tag = chal.tag === '2' ? '2' : '1';
        await ban(env.BOT_TOKEN2 ? envForTag(env, tag) : env, { id: r.user_id }, '验证超时', '', '🚫 验证超时，已封禁');
        await del(env, `chal:${r.verify_id}`);
      }
      await d1(env, 'DELETE FROM chal_index WHERE verify_id=?', r.verify_id);
    }
  }
}
