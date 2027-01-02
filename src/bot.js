// QQ 双向机器人 — 主逻辑
// 访客：验证 -> 转发给管理员；管理员：按钮面板 + 直接打字回复。
import { loadConfig, saveConfig, isAdmin, adminIds, parseKeywords, panelImageSig } from './config.js';
import { matchBlocked, matchLinkContact, messageText, isForwarded } from './filter.js';
import { tg, tgUpload, esc } from './telegram.js';

const kv = (env) => env.TOPIC_MAP;
const get = (env, k) => kv(env).get(k).catch(() => null);
const getJSON = async (env, k) => { try { return await kv(env).get(k, { type: 'json' }); } catch { return null; } };
const put = (env, k, v, ttl) => kv(env).put(k, typeof v === 'string' ? v : JSON.stringify(v), ttl ? { expirationTtl: Math.max(60, Math.ceil(ttl)) } : undefined).catch(() => {}); // KV TTL 必须是 >=60 的整数
const del = (env, k) => kv(env).delete(k).catch(() => {});

// 所有访客状态按机器人分开：双机器人时 <name>:<tag>:<id>（tag=来源/当前选中机器人），
// 单机器人仍 <name>:<id>。旧的无 tag 键在双机器人模式下不再读取（不迁移），
// 免得一个机器人的封禁/验证/统计串到另一个。只有集中转发路由是全局的：
// dm:last（最新访客，值里带 tag）、fwd:<投递tag>:<子一管理员聊天消息id>（值里带 tag）、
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
// 分页列出某前缀下的全部 id（list 失败返回 null，区别于真的为空）
async function listScopedIds(env, name) {
  const prefix = scopedPrefix(env, name);
  const ids = [];
  let cursor;
  do { // 分页播种，别只拿前 100/1000 个
    const list = await kv(env).list({ prefix, limit: 1000, ...(cursor ? { cursor } : {}) }).catch(() => null);
    if (!list) return ids.length ? [...new Set(ids)] : null;
    ids.push(...(list.keys || []).map((k) => k.name.slice(prefix.length)));
    cursor = list.list_complete ? undefined : list.cursor;
  } while (cursor);
  return [...new Set(ids)];
}
async function bannedIds(env) {
  const idx = await readBannedIndex(env);
  if (idx) return idx;
  const ids = await listScopedIds(env, 'banned'); // 旧数据播种，之后不再读 list
  if (ids === null) return []; // list 失败时别把空索引写死，免得旧封禁从面板消失
  await put(env, bannedIndexKey(env), ids);
  return ids;
}
async function updateBannedIndex(env, uid, add) {
  let idx = await readBannedIndex(env);
  if (!idx) {
    idx = await listScopedIds(env, 'banned'); // 索引还没建时先把旧封禁带进来
    if (idx === null) return null; // list 失败别把只含一人的索引写死，旧封禁会从面板消失
  }
  const id = String(uid);
  idx = add ? [...new Set([...idx, id])] : idx.filter((x) => x !== id);
  await put(env, bannedIndexKey(env), idx);
  return idx;
}
async function unbanUser(env, uid) {
  await del(env, bannedKey(env, uid)); // 只解当前选中/来源机器人
  await del(env, scopedKey(env, 'blockedlog', uid));
  await del(env, scopedKey(env, 'visitor', uid)); // 解封后重新进新访客观察
  await del(env, scopedKey(env, 'verified', uid));
  await del(env, scopedKey(env, 'vfail', uid));
  await clearUserChallenge(env, uid); // 解封后旧挑战不能再超时封禁
  await updateBannedIndex(env, uid, false); // 索引先更新，面板刷新立马消失
}

// ---------- D1（可选）：定时删除 / 验证超时 / 拦截记录 ----------
async function d1(env, sql, ...args) {
  if (!env.DB) return null;
  try { return await env.DB.prepare(sql).bind(...args).all(); } catch { return null; }
}
const ensuredDbs = new WeakSet(); // 同一 isolate 内只建表/清旧数据一次，别每条消息都跑 DDL
async function ensureTables(env) {
  if (!env.DB || ensuredDbs.has(env.DB)) return;
  const ok = await d1(env, 'CREATE TABLE IF NOT EXISTS delmsg (chat_id TEXT, msg_id INTEGER, at INTEGER)');
  await d1(env, 'CREATE TABLE IF NOT EXISTS chal_index (verify_id TEXT PRIMARY KEY, user_id TEXT, expires_at INTEGER)');
  await d1(env, 'CREATE TABLE IF NOT EXISTS blocked_logs (id INTEGER PRIMARY KEY AUTOINCREMENT, uid TEXT, name TEXT, username TEXT, reason TEXT, preview TEXT, created_at INTEGER)');
  await d1(env, 'ALTER TABLE blocked_logs ADD COLUMN tag TEXT'); // 旧表补列，已有则报错被 d1 吞掉
  await d1(env, 'ALTER TABLE blocked_logs ADD COLUMN hit TEXT');
  // 旧版本存过封禁原文 preview，清掉存量，不只是新记录不存
  await d1(env, "UPDATE blocked_logs SET preview='' WHERE preview IS NOT NULL AND preview<>''");
  if (ok) ensuredDbs.add(env.DB); // 建表失败不缓存，下次重试
}
async function kvIndexAdd(env, key, item, match) {
  const idx = await getJSON(env, key);
  const arr = (Array.isArray(idx) ? idx : []).filter((x) => !match(x));
  arr.push(item);
  await put(env, key, arr.slice(-500));
}
async function kvIndexRemove(env, key, match) {
  const idx = await getJSON(env, key);
  if (!Array.isArray(idx)) return;
  await put(env, key, idx.filter((x) => !match(x)));
}
async function removeChallengeIndex(env, dbId, uid) {
  if (env.DB) { await ensureTables(env); await d1(env, 'DELETE FROM chal_index WHERE verify_id=?', dbId); }
  else await kvIndexRemove(env, 'chalindex', (x) => x.dbId === dbId || (uid && x.uid === String(uid) && x.tag === tagOf(env)));
}
async function clearUserChallenge(env, uid) {
  const dbId = await get(env, scopedKey(env, 'chaluser', uid));
  if (dbId) await del(env, `chal:${dbId}`);
  await del(env, scopedKey(env, 'chaluser', uid));
  await removeChallengeIndex(env, dbId, uid);
}
async function scheduleDelete(env, chatId, msgId, delaySec) {
  if (!msgId) return;
  // delmsg 的 chat_id 带 tag（双机器人时 "2:<chatId>"），定时任务才知道用哪个机器人删
  if (env.DB) { await ensureTables(env); await d1(env, 'INSERT INTO delmsg VALUES (?,?,?)', env.BOT_TOKEN2 ? `${tagOf(env)}:${chatId}` : String(chatId), msgId, Date.now() + delaySec * 1000); }
  else await kvIndexAdd(env, 'delindex', { chatId: String(chatId), msgId, at: Date.now() + delaySec * 1000, tag: tagOf(env) }, (x) => x.chatId === String(chatId) && x.msgId === msgId && (x.tag || '1') === tagOf(env));
}
// 发消息并在 delaySec 秒后删：短延迟直接等，长延迟走定时任务。
// 不能长 sleep：欢迎语等 60 秒会把后面的验证题也拖 60 秒，Worker 还可能被回收导致不删。
async function expireSend(env, chatId, text, delaySec, extra = {}) {
  const sent = await tg(env, 'sendMessage', { chat_id: chatId, text, parse_mode: 'HTML', ...extra });
  const id = sent?.result?.message_id;
  if (id && delaySec > 0) {
    if (delaySec <= 10) {
      await new Promise((res) => setTimeout(res, delaySec * 1000));
      await tg(env, 'deleteMessage', { chat_id: chatId, message_id: id });
    } else {
      await scheduleDelete(env, chatId, id, delaySec);
    }
  }
  return sent;
}
function fmtTime(ts) {
  if (!ts || !Number.isFinite(Number(ts))) return '';
  return new Date(Number(ts)).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai', hour12: false });
}
// 显示名去掉换行：昵称里塞换行能伪造转发表头/名单行，误导管理员封错人
function cleanName(s) { return String(s || '').replace(/\s+/g, ' ').trim(); }

async function recordBlocked(env, user, reason, preview, hit) {
  // 手动封禁/超时封禁只有 id 没名字时，从 /start 记录补名字，黑名单别只剩 id
  if (!user.first_name) {
    const rec = await getJSON(env, scopedKey(env, 'startuser', user.id));
    if (rec?.name) user = { ...user, first_name: rec.name, username: user.username || rec.username || '' };
  }
  // 封禁原因存 KV（子机器人没有 D1 也能看）：双机器人 blockedlog:<tag>:<uid>，
  // 单机器人 blockedlog:<uid>，和黑名单一样按机器人分开。
  await put(env, scopedKey(env, 'blockedlog', user.id), {
    reason: reason || '', hit: hit || '', preview: '',
    name: user.first_name || '', username: user.username || '', at: Date.now(),
  });
  if (!env.DB) return;
  await ensureTables(env);
  await d1(env, 'INSERT INTO blocked_logs (uid,name,username,reason,preview,created_at,tag,hit) VALUES (?,?,?,?,?,?,?,?)',
    String(user.id), user.first_name || '', user.username || '', reason, '', Date.now(), tagOf(env), hit || ''); // D1 也不存封禁原文，与 KV 一致
}

export async function ban(env, user, reason, preview, notice, hit) {
  await put(env, bannedKey(env, user.id), '1');
  await updateBannedIndex(env, user.id, true);
  await del(env, scopedKey(env, 'verified', user.id)); // 只清本机器人的免验证
  await clearUserChallenge(env, user.id); // 封禁后旧挑战不能再答对拿免验证
  await setTrusted(env, user.id, false); // 封禁同时撤销永久信任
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

async function sendChallenge(env, pm, chatId, dbId, ch) {
  const mins = Math.round(pm.verifiedDays * 1440);
  return tg(env, 'sendMessage', {
    chat_id: chatId,
    text: `🔐 请完成验证（${pm.verifyTimeoutMinutes} 分钟内，超时封禁）\n${ch.prompt}\n通过后 ${mins} 分钟内免验证，请重新发送消息。`,
    // callback_data 只带选项下标，答案只存服务端，脚本读按钮拿不到答案
    reply_markup: { inline_keyboard: [ch.options.map((o, i) => ({ text: o, callback_data: `v:${dbId}:${i}` }))] },
  });
}

async function startChallenge(env, pm, msg, opts = {}) {
  const uid = String(msg.from.id);
  // 已有未过期挑战：不新建、不重置超时、不刷屏；/start 时最多每分钟提醒一次
  const prevId = await get(env, scopedKey(env, 'chaluser', uid));
  if (prevId) {
    const prev = await getJSON(env, `chal:${prevId}`);
    if (prev && prev.expiresAt > Date.now()) {
      if (opts.remind && Date.now() - (prev.lastRemindAt || 0) > 60000) {
        prev.lastRemindAt = Date.now();
        await put(env, `chal:${prevId}`, prev, Math.max(60, Math.ceil((prev.expiresAt - Date.now()) / 1000) + 120));
        await expireSend(env, msg.chat.id, '🔐 请先完成上面的验证', 5);
      }
      return prevId;
    }
    // 旧挑战已过期还没被定时任务封：超时就是封禁，不能靠再发一条消息换新题绕过。
    // （已信任/已解封/已通过都会先清 chaluser，不会走到这里。）
    await del(env, `chal:${prevId}`);
    await del(env, scopedKey(env, 'chaluser', uid));
    await removeChallengeIndex(env, prevId, uid);
    await ban(env, msg.from, '验证超时', '', '🚫 验证超时，已封禁');
    return null;
  }
  const id = Math.random().toString(36).slice(2, 10);
  const ch = makeChallenge(pm.verificationMode);
  const expiresAt = Date.now() + pm.verifyTimeoutMinutes * 60000;
  const dbId = env.BOT_TOKEN2 ? `${tagOf(env)}:${id}` : id;
  // 失败计数单独存，靠发消息//start 换新挑战也清不掉，通过或封禁才清
  const failures = Number(await get(env, scopedKey(env, 'vfail', uid))) || 0;
  // chaluser 留久一点：题目本体过期后定时任务/下条消息仍能认出这是超时，不是新访客
  await put(env, scopedKey(env, 'chaluser', uid), dbId, pm.verifyTimeoutMinutes * 60 + 3600);
  await put(env, `chal:${dbId}`, { uid, answer: ch.answer, options: ch.options, sequence: !!ch.sequence, progress: 0, failures, expiresAt, startMsgId: msg.message_id, tag: tagOf(env) }, pm.verifyTimeoutMinutes * 60 + 120);
  if (env.DB) { await ensureTables(env); await d1(env, 'INSERT OR REPLACE INTO chal_index VALUES (?,?,?)', dbId, uid, expiresAt); }
  else await kvIndexAdd(env, 'chalindex', { dbId, uid, expiresAt, tag: tagOf(env) }, (x) => x.dbId === dbId);
  const sent = await sendChallenge(env, pm, msg.chat.id, dbId, ch);
  if (!sent?.ok) { // 验证题没发出去就清状态，别让访客没收到题还超时被封
    await del(env, `chal:${dbId}`);
    await del(env, scopedKey(env, 'chaluser', uid));
    if (env.DB) await d1(env, 'DELETE FROM chal_index WHERE verify_id=?', dbId);
    else await kvIndexRemove(env, 'chalindex', (x) => x.dbId === dbId);
  }
  return dbId;
}

async function answerChallenge(env, pm, cq, dbId, choiceIdx) {
  const state = await getJSON(env, `chal:${dbId}`);
  if (!state || String(cq.from.id) !== state.uid) {
    await tg(env, 'answerCallbackQuery', { callback_query_id: cq.id, text: '验证已失效，请重新发送消息' });
    return;
  }
  const chalEnv = env.BOT_TOKEN2 ? envForTag(env, state.tag === '2' ? '2' : '1') : env;
  if (state.expiresAt && state.expiresAt <= Date.now()) { // 已超时不能抢答通过，直接按超时封禁
    await tg(chalEnv, 'answerCallbackQuery', { callback_query_id: cq.id, text: '验证已超时', show_alert: true });
    await ban(chalEnv, cq.from, '验证超时', '', '🚫 验证超时，已封禁');
    return;
  }
  const idx = Number(choiceIdx);
  const choice = Array.isArray(state.options) && Number.isInteger(idx) ? state.options[idx] : undefined;
  if (choice === undefined) { // 旧格式/伪造 callback 直接忽略，但要回执免得按钮一直转圈
    await tg(chalEnv, 'answerCallbackQuery', { callback_query_id: cq.id, text: '验证已失效，请重新发送消息' });
    return;
  }
  let correct = false;
  if (state.sequence) {
    const steps = String(state.answer).split(',');
    if (choice === steps[state.progress || 0]) {
      state.progress = (state.progress || 0) + 1;
      if (state.progress < steps.length) {
        await put(env, `chal:${dbId}`, state, Math.max(60, Math.ceil((state.expiresAt - Date.now()) / 1000) + 120));
        await tg(chalEnv, 'answerCallbackQuery', { callback_query_id: cq.id, text: `对了，继续点 ${steps[state.progress]}` });
        return;
      }
      correct = true;
    }
  } else {
    correct = choice === state.answer;
  }
  if (correct) {
    await del(env, `chal:${dbId}`);
    await del(env, scopedKey(chalEnv, 'chaluser', state.uid));
    await del(env, scopedKey(chalEnv, 'vfail', state.uid));
    // 只删本挑战的索引：按 user_id 删会把同一人在另一个机器人上的挑战也删掉，那边就不再超时封禁
    if (env.DB) await d1(env, 'DELETE FROM chal_index WHERE verify_id=?', dbId);
    else await kvIndexRemove(env, 'chalindex', (x) => x.dbId === dbId);
    const ttl = Math.max(60, Math.round(pm.verifiedDays * 86400));
    await put(env, scopedKey(chalEnv, 'verified', state.uid), '1', ttl); // 只免本机器人验证
    // 新访客观察期起点（已有记录不重置）
    if (!(await getJSON(env, scopedKey(chalEnv, 'visitor', state.uid)))) {
      await put(env, scopedKey(chalEnv, 'visitor', state.uid), { firstAt: Date.now(), count: 0 });
    }
    if (cq.message?.message_id) await tg(chalEnv, 'deleteMessage', { chat_id: cq.message.chat.id, message_id: cq.message.message_id });
    if (state.startMsgId) await tg(chalEnv, 'deleteMessage', { chat_id: cq.message.chat.id, message_id: state.startMsgId });
    const mins = Math.round(pm.verifiedDays * 1440);
    await expireSend(chalEnv, cq.message.chat.id, `✅ 验证通过，${mins} 分钟内免验证，请重新发送您的消息。`, pm.verifyPassedDeleteSec ?? 60);
    return;
  }
  // 答错：失败计数持久化（换挑战不清零），换一道新题，超时不重置
  state.failures = (Number(await get(env, scopedKey(chalEnv, 'vfail', state.uid))) || state.failures || 0) + 1;
  await put(env, scopedKey(chalEnv, 'vfail', state.uid), String(state.failures), 86400);
  if (state.failures >= pm.maxVerifyFailures) {
    await del(env, `chal:${dbId}`);
    await del(env, scopedKey(chalEnv, 'chaluser', state.uid));
    await del(env, scopedKey(chalEnv, 'vfail', state.uid));
    if (env.DB) await d1(env, 'DELETE FROM chal_index WHERE verify_id=?', dbId);
    else await kvIndexRemove(env, 'chalindex', (x) => x.dbId === dbId);
    await ban(chalEnv, cq.from, '验证失败', '', '🚫 验证失败次数过多，已封禁');
    return;
  }
  const ch = makeChallenge(pm.verificationMode);
  state.answer = ch.answer; state.options = ch.options; state.sequence = !!ch.sequence; state.progress = 0;
  await put(env, `chal:${dbId}`, state, Math.max(60, Math.ceil((state.expiresAt - Date.now()) / 1000) + 120));
  await tg(chalEnv, 'answerCallbackQuery', { callback_query_id: cq.id, text: '不对，换一题再试', show_alert: true });
  const mins = Math.round(pm.verifiedDays * 1440);
  const edited = cq.message?.message_id && await tg(chalEnv, 'editMessageText', {
    chat_id: cq.message.chat.id, message_id: cq.message.message_id,
    text: `🔐 请完成验证（${pm.verifyTimeoutMinutes} 分钟内，超时封禁）\n${ch.prompt}\n通过后 ${mins} 分钟内免验证，请重新发送消息。`,
    reply_markup: { inline_keyboard: [ch.options.map((o, i) => ({ text: o, callback_data: `v:${dbId}:${i}` }))] },
  });
  if (!edited?.ok) await sendChallenge(chalEnv, pm, cq.message.chat.id, dbId, ch);
}

// ---------- 管理员面板 ----------
const HOME_ROWS = [
  [{ text: '🌈 彩名单', callback_data: 'adm:banned' }, { text: '👥 访客统计', callback_data: 'adm:stats' }],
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
    const sig = kind === 'panel' ? await panelImageSig(env, tag) : '';
    return `${env.WORKER_ORIGIN}/welcome-img?bot=${tag}&kind=${kind}&v=${Date.now()}${sig ? `&s=${sig}` : ''}`;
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

function safeCaption(text) {
  if (text.length <= 1024) return text;
  const cut = text.lastIndexOf('\n', 1000);
  return text.slice(0, cut > 200 ? cut : 1000);
}
async function editPanel(env, chatId, msgId, text, rows, img) {
  const markup = { inline_keyboard: [...rows, BACK] };
  if (img) {
    const media = await displayImage(env, img, tagOf(env), chatId);
    const r = await tg(env, 'editMessageMedia', { chat_id: chatId, message_id: msgId, media: { type: 'photo', media, caption: safeCaption(text), parse_mode: 'HTML' }, reply_markup: markup });
    if (r?.ok) return;
  }
  const r = await tg(env, 'editMessageCaption', { chat_id: chatId, message_id: msgId, caption: safeCaption(text), parse_mode: 'HTML', reply_markup: markup });
  if (r?.ok) return;
  const r2 = await tg(env, 'editMessageText', { chat_id: chatId, message_id: msgId, text: text.slice(0, 4000), parse_mode: 'HTML', reply_markup: markup });
  if (r2?.ok) return;
  // 旧面板编辑不了（太旧/已删）就发新面板，别让管理员点了没反应、设置输入还悬着
  let sent = null;
  if (img) {
    const media = await displayImage(env, img, tagOf(env), chatId);
    sent = await tg(env, 'sendPhoto', { chat_id: chatId, photo: media, caption: safeCaption(text), parse_mode: 'HTML', reply_markup: markup });
  }
  if (!sent?.ok) sent = await tg(env, 'sendMessage', { chat_id: chatId, text: text.slice(0, 4000), parse_mode: 'HTML', reply_markup: markup });
  await rememberPanel(env, chatId, sent?.result?.message_id);
}

async function trustedIds(env) { const v = await getJSON(env, scopedKey(env, 'trustedindex', 'all')); return Array.isArray(v) ? v : (v?.ids || null); }
async function seedTrustedIds(env) {
  const ids = await listScopedIds(env, 'trusted');
  return ids === null ? null : ids.filter((x) => !x.startsWith('index'));
}
async function setTrusted(env, uid, on) {
  if (on) { await put(env, scopedKey(env, 'trusted', uid), '1'); await clearUserChallenge(env, uid); } else await del(env, scopedKey(env, 'trusted', uid));
  // 索引不存在（旧数据）时先从 trusted: 键播种，别一封禁就把旧白名单从面板抹掉
  let ids = await trustedIds(env);
  if (ids === null) {
    ids = await seedTrustedIds(env);
    if (ids === null) return; // 播种失败不写索引，免得旧白名单被空/单人索引覆盖
  }
  const next = on ? (ids.includes(String(uid)) ? ids : [...ids, String(uid)]) : ids.filter((x) => x !== String(uid));
  await put(env, scopedKey(env, 'trustedindex', 'all'), next);
}
// 加入白名单：人还在黑名单里时先解封再信任，别出现“已加白名单但仍被封”
async function trustUser(env, uid) {
  const wasBanned = (await get(env, bannedKey(env, uid))) === '1';
  if (wasBanned) await unbanUser(env, uid);
  await setTrusted(env, uid, true);
  return wasBanned;
}
async function section(env, pm, chatId, msgId, name, page = 0) {
  page = Math.max(0, Math.floor(Number(page) || 0));
  if (name === 'banned') {
    const ids = await bannedIds(env); // 只列当前选中机器人，读索引不读 list（list 有延迟）
    let logs = {};
    if (env.DB && ids.length) {
      await ensureTables(env);
      const r = env.BOT_TOKEN2
        ? await d1(env, 'SELECT uid, name, username, reason, hit, created_at FROM blocked_logs WHERE tag=? ORDER BY id DESC LIMIT 200', tagOf(env))
        : await d1(env, 'SELECT uid, name, username, reason, hit, created_at FROM blocked_logs ORDER BY id DESC LIMIT 200');
      for (const row of r?.results || []) if (!logs[row.uid]) logs[row.uid] = row;
    }
    // 每人一行：id + 封禁原因 + 原文，如 触发屏蔽词: 原文（KV 记录优先，D1 旧记录兜底）
    // 按封禁时间最新在前
    const times = {}; const logById = {};
    for (const id of ids) { const l = (await getJSON(env, scopedKey(env, 'blockedlog', id))) || logs[id]; logById[id] = l; times[id] = Number(l?.at || l?.created_at || 0); }
    ids.sort((a, b) => times[b] - times[a]);
    const per = 5; const pages = Math.max(1, Math.ceil(ids.length / per)); page = Math.min(Math.max(0, page), pages - 1);
    const pageIds = ids.slice(page * per, page * per + per);
    const lines = [];
    for (const [i, id] of pageIds.entries()) {
      const log = logById[id];
      if (!log) { lines.push(`${page * per + i + 1}. <code>${esc(id)}</code> 无记录`); continue; }
      const head = log.reason === '违禁词' ? '触发屏蔽词' : (log.reason || '封禁');
      const who = [cleanName(log.name), log.username ? `@${log.username}` : ''].filter(Boolean).join(' ');
      lines.push(`${page * per + i + 1}. ${who ? `${esc(who)} ` : ''}<code>${esc(id)}</code> ${esc(head)}${log.hit ? `（命中：${esc(cleanName(log.hit))}）` : ''}${log.at || log.created_at ? `\n🕐 封禁时间：${fmtTime(log.at || log.created_at)}` : ''}`);
    }
    const rows = [[{ text: '🚫 黑名单', callback_data: 'adm:banned' }, { text: '🤝 白名单', callback_data: 'adm:trusted' }], ...pageIds.map((id) => [{ text: `🔓 解封 ${id}`, callback_data: `adm:unban:${page}:${id}` }])];
    if (pages > 1) rows.push([{ text: '⬅️ 上一页', callback_data: `adm:banned:${Math.max(0, page - 1)}` }, { text: `${page + 1}/${pages}`, callback_data: 'adm:banned:' + page }, { text: '下一页 ➡️', callback_data: `adm:banned:${Math.min(pages - 1, page + 1)}` }]);
    return editPanel(env, chatId, msgId, `🌈 <b>彩名单 · 黑名单</b>（${ids.length} 人）\n\n${lines.join('\n') || '暂无'}`, rows);
  }
  if (name === 'stats') {
    const ids = (await listScopedIds(env, 'startuser')) || [];
    const recs = [];
    for (const id of ids) recs.push({ id, v: await getJSON(env, scopedKey(env, 'startuser', id)) });
    recs.sort((a, b) => Number(b.v?.at || 0) - Number(a.v?.at || 0));
    const per = 5; const pages = Math.max(1, Math.ceil(recs.length / per)); page = Math.min(Math.max(0, page), pages - 1);
    const lines = recs.slice(page * per, page * per + per).map(({ id, v }, i) =>
      `${page * per + i + 1}. ${esc(cleanName(v?.name) || id)}${v?.username ? ` @${esc(v.username)}` : ''} (<code>${esc(id)}</code>)${v?.at ? `\n🕐 /start 时间：${fmtTime(v.at)}` : ''}`);
    const rows = pages > 1 ? [[{ text: '⬅️ 上一页', callback_data: `adm:stats:${Math.max(0, page - 1)}` }, { text: `${page + 1}/${pages}`, callback_data: 'adm:stats:' + page }, { text: '下一页 ➡️', callback_data: `adm:stats:${Math.min(pages - 1, page + 1)}` }]] : [];
    return editPanel(env, chatId, msgId, `👥 <b>访客统计</b>\n\n点了 /start 的人：${ids.length} 人\n\n${lines.join('\n') || '暂无'}`, rows);
  }
  if (name === 'keywords') {
    const words = parseKeywords(pm.blockedKeywords);
    return editPanel(env, chatId, msgId, `🔤 <b>屏蔽词</b>（${words.length} 个）\n\n${esc(words.join('、')) || '暂无'}\n\n<b>默认规则（命中直接封禁）</b>\n• @用户名、群组链接、纯字母、单个数字\n• 访客除 /start 外的命令\n• 广告组合、黄赌毒词\n• 屏蔽词夹字/符号/表情/拼音/繁体\n• 访客带链接/转发/联系方式\n• 转发带链接/联系方式\n• 限流 5 秒 3 句\n\n封禁提示：${esc(pm.banNoticeText)}`,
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
      `💬 <b>自动回复</b>\n\n状态：${pm.autoReplyEnabled ? '开' : '关'}\n内容：${esc(pm.autoReplyText)}\n删除秒数：${pm.autoReplyDeleteSec}（0=不删）\n间隔分钟：${pm.autoReplyCooldownMinutes}（0=每条都回）`,
      [[{ text: '开关', callback_data: 'adm:toggle:autoreply' }, { text: '✏️ 改内容', callback_data: 'adm:set:autoreply' }],
       [{ text: '改删除秒数', callback_data: 'adm:set:ardel' }, { text: '改间隔分钟', callback_data: 'adm:set:arcd' }]]);
  }
  if (name === 'trusted') {
    let ids = await trustedIds(env);
    if (ids === null) { ids = await seedTrustedIds(env); if (ids === null) ids = []; else if (ids.length) await put(env, scopedKey(env, 'trustedindex', 'all'), ids); }
    const pages = Math.max(1, Math.ceil(ids.length / 5)); page = Math.min(Math.max(0, page), pages - 1); // 先夹页码，列表/按钮/页码一致
    const lines = [];
    for (const [i, id] of ids.slice(page * 5, page * 5 + 5).entries()) {
      const v = await getJSON(env, scopedKey(env, 'startuser', id));
      lines.push(`${page * 5 + i + 1}. ${esc(cleanName(v?.name) || id)}${v?.username ? ` @${esc(v.username)}` : ''} (<code>${esc(id)}</code>)`);
    }
    const rows = [[{ text: '🚫 黑名单', callback_data: 'adm:banned' }, { text: '🤝 白名单', callback_data: 'adm:trusted' }], [{ text: '➕ 添加白名单', callback_data: 'adm:set:addtrust' }], ...ids.slice(page * 5, page * 5 + 5).map((id) => [{ text: `❌ 移除 ${id}`, callback_data: `adm:untrust:${page}:${id}` }])];
    if (pages > 1) rows.push([{ text: '⬅️ 上一页', callback_data: `adm:trusted:${Math.max(0, page - 1)}` }, { text: `${page + 1}/${pages}`, callback_data: 'adm:trusted:' + page }, { text: '下一页 ➡️', callback_data: `adm:trusted:${Math.min(pages - 1, page + 1)}` }]);
    return editPanel(env, chatId, msgId, `🌈 <b>彩名单 · 白名单</b>（${ids.length} 人）\n\n${lines.join('\n') || '暂无'}`, rows);
  }
  // more
  return editPanel(env, chatId, msgId,
    `⚙️ <b>更多设置</b>\n\n机器人简介：${esc(pm.botDescriptionText || pm.welcomeText || '（未设置）')}`,
    [[{ text: '✏️ 改机器人简介', callback_data: 'adm:set:botdesc' }], [{ text: '🖼 换面板图', callback_data: 'adm:set:panelimg' }], [ ]]);
}

const PROMPTS = {
  addkw: '✏️ 发送要添加的屏蔽词', delkw: '✏️ 发送要删除的屏蔽词', welcome: '✏️ 发送新的欢迎语',
  autoreply: '✏️ 发送新的自动回复内容', vmins: '✏️ 发送免验证分钟数', vtimeout: '✏️ 发送验证超时分钟数',
  maxfail: '✏️ 发送最多失败次数', vpassdel: '✏️ 发送验证通过提示自动删除秒数（0=不删）', ardel: '✏️ 发送自动回复删除秒数（0=不删）', arcd: '✏️ 发送自动回复间隔分钟（0=每条都回）',
  botdesc: '✏️ 发送新的机器人简介', addtrust: '✏️ 发送要加入白名单的 ID', bannotice: '✏️ 发送新的封禁提示', unban: '✏️ 发送要解封的 ID', welcomeimg: '🖼 直接发访客欢迎图给我', panelimg: '🖼 直接发面板图给我',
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
    case 'delkw': { const drop = new Set(parseKeywords(text)); pm.blockedKeywords = parseKeywords(pm.blockedKeywords).filter((w) => !drop.has(w)).join('、'); break; }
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
      break; // 少了 break 会掉进数字校验，文字简介保存不了
    case 'vmins': case 'vtimeout': case 'maxfail': case 'vpassdel': case 'ardel': case 'arcd': {
      const min = ['vpassdel', 'ardel', 'arcd'].includes(action) ? 0 : 1;
      const max = { vmins: 43200, vtimeout: 1440, maxfail: 100, vpassdel: 86400, ardel: 86400, arcd: 10080 }[action];
      if (!text || !Number.isFinite(num) || num < min || num > max) return '⚠️ 请输入有效数字';
      if (action === 'vmins') pm.verifiedDays = num / 1440;
      if (action === 'vtimeout') pm.verifyTimeoutMinutes = num;
      if (action === 'maxfail') pm.maxVerifyFailures = Math.floor(num);
      if (action === 'vpassdel') pm.verifyPassedDeleteSec = num;
      if (action === 'ardel') pm.autoReplyDeleteSec = num;
      if (action === 'arcd') pm.autoReplyCooldownMinutes = num;
      break;
    }
    case 'addtrust': { if (!/^\d{1,15}$/.test(text)) return '⚠️ 请输入有效 ID'; const was = await trustUser(env, text); return was ? '✅ 已解封并加入白名单' : '✅ 已加入白名单'; }
    case 'unban': { if (!/^\d{1,15}$/.test(text)) return '⚠️ 请输入有效 ID'; await unbanUser(env, text); return '✅ 已解封'; } // 只解当前选中机器人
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
  const saved = await saveConfig(env, raw, pm);
  return saved ? '✅ 已保存' : '⚠️ 保存失败，请重试';
}

// ---------- 转发 ----------
// 两个机器人的访客消息都集中转发到子一的管理员聊天，表头标明来源机器人。
// dm:last = {uid, tag}（管理员直接打字回复最新访客）；
// fwd:<投递机器人tag>:<转发消息id> = {uid, tag}（管理员引用回复时找回访客）。
// 消息 id 只在单个机器人聊天里唯一，不带投递 tag 会和另一个机器人的面板消息撞号误发。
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

// 跨机器人没法 copy 的特殊消息（清单/游戏/发票）：发文字版，内容不丢
function specialText(msg) {
  if (msg.checklist) {
    const tasks = (msg.checklist.tasks || []).map((t) => `☐ ${t.text || ''}`).join('\n');
    return `📋 ${msg.checklist.title || '清单'}${tasks ? `\n${tasks}` : ''}`;
  }
  if (msg.game) return `🎮 ${msg.game.title || ''}${msg.game.description ? `\n${msg.game.description}` : ''}`;
  if (msg.invoice) return `🧾 ${msg.invoice.title || ''}${msg.invoice.description ? `\n${msg.invoice.description}` : ''}`;
  return null;
}

async function rememberForward(env, msgId, uid, tag, candText) {
  await put(env, `fwd:1:${msgId}`, { uid, tag }, 30 * 86400); // 转发都投递到子一聊天
  // 加入屏蔽池按钮按这条转发消息记候选文案，别被访客后发的消息覆盖加错词
  if (candText !== undefined) await put(env, `blockcandmsg:${msgId}`, { text: candText, tag, uid, at: Date.now() }, 30 * 86400);
}
async function lookupForward(env, arrivalTag, msgId) {
  const hit = await getJSON(env, `fwd:${arrivalTag}:${msgId}`);
  if (hit?.uid) return hit;
  if (arrivalTag === '1') return getJSON(env, `fwd:${msgId}`); // 旧转发映射无 tag，只在子一聊天里认
  return null;
}

async function forwardToAdmins(env, msg) {
  const uid = String(msg.from.id);
  const tag = env.BOT_TOKEN2 && env.BOT_TAG === '2' ? '2' : '1';
  const fwdEnv = env.BOT_TOKEN2 ? envForTag(env, '1') : env; // 集中到子一
  await put(env, 'dm:last', { uid, tag }); // 全局最新访客，tag 在值里
  const prevAct = Number(await get(env, scopedKey(env, 'lastact', uid))) || 0;
  const firstInSession = !prevAct || Date.now() - prevAct > 10 * 60000; // 第一条带表头+按钮，后面正常显示
  await put(env, scopedKey(env, 'lastact', uid), String(Date.now()));
  await put(env, scopedKey(env, 'blockcand', uid), { text: String(msg.text || msg.caption || '').slice(0, 100), tag, at: Date.now() }, 86400);
  const name = `${cleanName(msg.from.first_name)}${msg.from.username ? ` @${msg.from.username}` : ''} (${uid})`;
  const header = `🤖 ${botNameForTag(env, tag)}\n👤 ${esc(name)}`;
  let delivered = false;
  for (const adminId of adminIds(env)) {
    const admin = Number(adminId);
    if (msg.text) {
      const sent = await tg(fwdEnv, 'sendMessage', { chat_id: admin, text: firstInSession ? `${header}\n${esc(msg.text.slice(0, 3800))}` : esc(msg.text.slice(0, 3800)), parse_mode: 'HTML', ...(firstInSession ? { reply_markup: { inline_keyboard: [[{ text: '🔨 封禁', callback_data: `adm:ban:${tag}:${uid}` }, { text: '🚫 加入屏蔽池', callback_data: `adm:block:${tag}:${uid}` }, { text: '🤝 信任', callback_data: `adm:trust:${tag}:${uid}` }]] } } : {}) });
      if (sent?.ok && sent?.result?.message_id) { delivered = true; await rememberForward(env, sent.result.message_id, uid, tag, firstInSession ? String(msg.text || '').slice(0, 100) : undefined); }
    } else {
      const sent = firstInSession ? await tg(fwdEnv, 'sendMessage', { chat_id: admin, text: header, parse_mode: 'HTML', reply_markup: { inline_keyboard: [[{ text: '🔨 封禁', callback_data: `adm:ban:${tag}:${uid}` }, { text: '🚫 加入屏蔽池', callback_data: `adm:block:${tag}:${uid}` }, { text: '🤝 信任', callback_data: `adm:trust:${tag}:${uid}` }]] } }) : null;
      if (sent?.ok && sent?.result?.message_id) { delivered = true; await rememberForward(env, sent.result.message_id, uid, tag, String(msg.caption || '').slice(0, 100)); }
      // 同机器人直接 copy；子二的媒体要下载后用子一上传，才能进子一聊天
      let copied = null;
      if (tag === '1') {
        copied = await tg(fwdEnv, 'copyMessage', { chat_id: admin, from_chat_id: msg.chat.id, message_id: msg.message_id });
      } else if (msg.location) {
        copied = await tg(fwdEnv, 'sendLocation', { chat_id: admin, latitude: msg.location.latitude, longitude: msg.location.longitude });
      } else if (msg.venue) {
        copied = await tg(fwdEnv, 'sendVenue', { chat_id: admin, latitude: msg.venue.location.latitude, longitude: msg.venue.location.longitude, title: msg.venue.title, address: msg.venue.address });
      } else if (msg.contact) {
        copied = await tg(fwdEnv, 'sendContact', { chat_id: admin, phone_number: msg.contact.phone_number, first_name: msg.contact.first_name, last_name: msg.contact.last_name });
      } else if (msg.dice) {
        copied = await tg(fwdEnv, 'sendDice', { chat_id: admin, emoji: msg.dice.emoji });
      } else if (msg.poll) {
        copied = await tg(fwdEnv, 'sendPoll', {
          chat_id: admin, question: msg.poll.question,
          options: (msg.poll.options || []).map((o) => ({ text: o.text })),
          is_anonymous: msg.poll.is_anonymous !== false, type: msg.poll.type || 'regular',
          allows_multiple_answers: !!msg.poll.allows_multiple_answers,
          ...(Number.isInteger(msg.poll.correct_option_id) ? { correct_option_id: msg.poll.correct_option_id } : {}),
          ...(msg.poll.explanation ? { explanation: msg.poll.explanation } : {}),
        });
      } else if (specialText(msg)) {
        copied = await tg(fwdEnv, 'sendMessage', { chat_id: admin, text: specialText(msg).slice(0, 3800) });
      } else {
        copied = await relayMedia(env, fwdEnv, msg, admin);
      }
      if (copied?.ok && copied?.result?.message_id) { delivered = true; await rememberForward(env, copied.result.message_id, uid, tag); }
      else {
        await tg(fwdEnv, 'sendMessage', { chat_id: admin, text: '⚠️ 访客媒体转发失败' });
      }
    }
  }
  if (!delivered) {
    // 转发失败提示管理员（尽力而为），调用方据此不自动回复访客
    for (const adminId of adminIds(env)) {
      await tg(fwdEnv, 'sendMessage', { chat_id: Number(adminId), text: `⚠️ 访客 ${uid} 的消息转发失败` });
    }
  }
  return delivered;
}

async function autoReply(env, pm, uid, replyToMsgId) {
  if (!pm.autoReplyEnabled || !pm.autoReplyText) return;
  if (pm.autoReplyCooldownMinutes > 0) {
    const last = Number(await get(env, scopedKey(env, 'ar', uid))) || 0;
    if (Date.now() - last < pm.autoReplyCooldownMinutes * 60000) return;
    await put(env, scopedKey(env, 'ar', uid), String(Date.now()), pm.autoReplyCooldownMinutes * 60 + 60);
  }
  await expireSend(env, Number(uid), esc(pm.autoReplyText), pm.autoReplyDeleteSec, replyToMsgId ? { reply_to_message_id: replyToMsgId } : {});
}

// 引用回复只认 fwd 映射，不从表头文字抠 id：访客能把正文写成一模一样的
// 🤖/👤 表头，映射过期后靠文字解析会把管理员回复/封禁送到伪造的 id 上。
// 命令解析：/start@机器人名、/START 都认；带别的机器人名不算本机器人的命令
function parseCommand(text) {
  const t = String(text || '').trim();
  const m = t.match(/^\/([a-zA-Z][a-zA-Z0-9_]*)(?:@([A-Za-z0-9_]+))?(?:\s+([\s\S]*))?$/);
  if (m) return { cmd: m[1].toLowerCase(), bot: m[2] || '', arg: (m[3] || '').trim() };
  if (t.startsWith('/')) return { cmd: t.slice(1).split(/\s/)[0].toLowerCase(), bot: '', arg: '' }; // /123、/笑 等也算命令
  return null;
}
function isOurCommand(env, arrivalTag, parsed) {
  if (!parsed) return false;
  if (!parsed.bot) return true;
  const ours = arrivalTag === '2' ? env.BOT_USERNAME2 : env.BOT_USERNAME;
  return !!ours && parsed.bot.toLowerCase() === String(ours).replace(/^@/, '').toLowerCase();
}
// 滑动窗口频率限制，超限返回 true（固定窗口在边界能连发两倍）
async function rateLimited(env, key, limit, windowMs) {
  const now = Date.now();
  const cur = await getJSON(env, key);
  // 兼容旧固定窗口格式 {start,count}，旧键最多活一个窗口
  const stamps = (Array.isArray(cur?.stamps) ? cur.stamps : (cur?.start ? [cur.start] : []))
    .filter((t) => now - t < windowMs);
  if (stamps.length >= limit) return true; // 超限不写 KV：刷屏不耗写配额，窗口也不被丢弃消息延长
  stamps.push(now);
  await put(env, key, { stamps }, Math.ceil(windowMs / 1000) + 60);
  return false;
}

// ---------- 入口 ----------
export async function handleUpdate(env, update) {
  // update 实际从哪个机器人进来（管理员选中机器人只影响面板/配置，不影响回复路由）
  const arrivalTag = env.BOT_TOKEN2 && env.BOT_TAG === '2' ? '2' : '1';
  if (env.BOT_TOKEN2) {
    const actorId = update.callback_query?.from?.id || update.message?.from?.id || update.edited_message?.from?.id;
    const data = String(update.callback_query?.data || '');
    if (actorId && isAdmin(env, actorId) && !data.startsWith('adm:bot')) {
      const sel = await get(env, `adm_selected_bot:${actorId}`);
      if (sel === '1' || sel === '2') env = { ...env, BOT_TAG: sel };
    }
  }
  const { raw, pm, loadError } = await loadConfig(env);
  if (loadError) return; // 配置读失败拒绝处理：默认屏蔽池为空，放行等于关过滤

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
    if (!data.startsWith('adm:unban:') && !data.startsWith('adm:ban:') && !data.startsWith('adm:trust:') && !data.startsWith('adm:untrust:') && data !== 'adm:cancelinput') await tg(env, 'answerCallbackQuery', { callback_query_id: cq.id });
    const chatId = cq.message?.chat?.id;
    const msgId = cq.message?.message_id;
    // 点了别的按钮（返回/翻页/封禁等）就清掉悬着的设置输入，
    // 免得管理员下一条回复访客的话被当设置吞掉甚至改错配置
    if (data.startsWith('adm:') && !data.startsWith('adm:set:') && data !== 'adm:cancelinput') {
      await del(env, `adm_input:${cq.from.id}`);
    }
    if (data.startsWith('adm:ban:')) {
      const [, , banTag, banUid] = data.split(':');
      if (!/^\d{1,15}$/.test(banUid || '')) return;
      const banEnv = env.BOT_TOKEN2 ? envForTag(env, banTag) : env;
      const { pm: banPm } = await loadConfig(banEnv);
      await ban(banEnv, { id: banUid }, '手动封禁', '', banPm.banNoticeText);
      await tg(env, 'answerCallbackQuery', { callback_query_id: cq.id, text: '✅ 已封禁', show_alert: true });
      await tg(env, 'deleteMessage', { chat_id: chatId, message_id: msgId });
      return;
    }
    if (data.startsWith('adm:trust:')) {
      const [, , trustTag, trustUid] = data.split(':');
      if (!/^\d{1,15}$/.test(trustUid || '')) return;
      const trustEnv = env.BOT_TOKEN2 ? envForTag(env, trustTag) : env;
      const wasBanned = await trustUser(trustEnv, trustUid); // 永久信任，不被免验证覆盖；还在黑名单先解封
      await tg(env, 'answerCallbackQuery', { callback_query_id: cq.id, text: wasBanned ? '✅ 已解封并设为永久信任' : '✅ 已设为永久信任', show_alert: true });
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
      const unbanParts = data.slice(10).split(':'); // 新格式带页码 adm:unban:<page>:<id>，旧按钮只有 id
      const unbanId = unbanParts[unbanParts.length - 1];
      const unbanPage = unbanParts.length > 1 ? Number(unbanParts[0]) || 0 : 0;
      if (!/^\d{1,15}$/.test(unbanId)) return;
      await unbanUser(env, unbanId); // 只解当前选中机器人，索引同步移除
      // 反馈必须看得见：show_alert 弹窗，且整个回调只 answer 这一次
      //（上面已跳过通用 answerCallbackQuery，否则第二次会被 Telegram 忽略）。
      await tg(env, 'answerCallbackQuery', { callback_query_id: cq.id, text: '✅ 已解封', show_alert: true });
      return section(env, pm, chatId, msgId, 'banned', unbanPage);
    }
    if (data.startsWith('adm:block:')) {
      const rest = data.slice(10).split(':');
      let uid = rest[rest.length - 1];
      const btnTag = rest.length === 2 ? (rest[0] === '2' ? '2' : '1') : null;
      if (!/^\d{1,15}$/.test(uid || '')) return;
      // 先按这条转发消息取候选文案（访客后发的消息不能覆盖），旧按钮再退回按人取
      let cand = msgId ? await getJSON(env, `blockcandmsg:${msgId}`) : null;
      if (cand && String(cand.uid) !== String(uid)) cand = null;
      if (!cand && env.BOT_TOKEN2 && btnTag) {
        cand = await getJSON(env, scopedKey(envForTag(env, btnTag), 'blockcand', uid));
      } else if (!cand && env.BOT_TOKEN2) {
        // 旧转发消息的按钮没带 tag：两个机器人的候选里取最新一条
        const c1 = await getJSON(env, scopedKey(envForTag(env, '1'), 'blockcand', uid));
        const c2 = await getJSON(env, scopedKey(envForTag(env, '2'), 'blockcand', uid));
        cand = (c2?.at || 0) > (c1?.at || 0) ? c2 : c1;
      } else if (!cand) {
        cand = await getJSON(env, scopedKey(env, 'blockcand', uid));
      }
      // 屏蔽词加进访客来源机器人的配置（面板当前选的可能是另一个），
      // 封禁通知也用来源机器人发；确认消息回当前聊天（子一）。
      // 候选过期时用按钮自带的 tag，别默认封到子一。
      const tag = cand?.tag === '2' ? '2' : (cand?.tag === '1' ? '1' : (btnTag || '1'));
      let cfgEnv = env; let cfgRaw = raw; let cfgPm = pm;
      if (env.BOT_TOKEN2 && tag !== env.BOT_TAG) {
        cfgEnv = envForTag(env, tag);
        ({ raw: cfgRaw, pm: cfgPm } = await loadConfig(cfgEnv));
      }
      // 候选文案里的分隔符（逗号/顿号等）换成空格：不然存进屏蔽池后会被
      // parseKeywords 拆成几个短词，一句「你好，世界」变成两个屏蔽词乱封人
      const candText = String(cand?.text || '').replace(/[\n,，;；、]+/g, ' ').trim();
      if (candText) {
        const words = parseKeywords(cfgPm.blockedKeywords);
        if (!words.includes(candText)) { words.push(candText); cfgPm.blockedKeywords = words.join('、'); await saveConfig(cfgEnv, cfgRaw, cfgPm); }
      }
      await ban(env.BOT_TOKEN2 ? envForTag(env, tag) : env, { id: uid }, '疑似人机', cand?.text || '', cfgPm.banNoticeText);
      await tg(env, 'sendMessage', { chat_id: chatId, text: candText ? '✅ 已加入屏蔽池并封禁' : '✅ 已封禁（无文字，未加入屏蔽池）' });
      return;
    }
    if (data.startsWith('adm:mode:')) {
      if (!MODES.some(([m]) => m === data.slice(9))) return;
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
      if (!PROMPTS[action]) return; // 未知设置动作不挂 pending，免得下一条消息被吞
      // pending 绑面板所在聊天+到达机器人：管理员在另一个机器人聊天里打字
      // 不能被当设置吞掉，更不能拿这边的 panelMsgId 去改那边同号的消息
      await put(env, `adm_input:${cq.from.id}`, { action, panelMsgId: msgId, chatId, arrivalTag }, 600);
      return editPanel(env, chatId, msgId, PROMPTS[action] || '✏️ 请发送内容', [[{ text: '❌ 取消', callback_data: 'adm:cancelinput' }]], action === 'welcomeimg' ? pm.welcomeImageUrl : action === 'panelimg' ? pm.panelImageUrl : undefined);
    }
    if (data.startsWith('adm:banned:')) return section(env, pm, chatId, msgId, 'banned', Number(data.slice(11)) || 0);
    if (data.startsWith('adm:stats:')) return section(env, pm, chatId, msgId, 'stats', Number(data.slice(10)) || 0);
    if (data.startsWith('adm:trusted:')) return section(env, pm, chatId, msgId, 'trusted', Number(data.slice(12)) || 0);
    if (data.startsWith('adm:untrust:')) { const up = data.slice(12).split(':'); const untrustId = up[up.length - 1]; const untrustPage = up.length > 1 ? Number(up[0]) || 0 : 0; if (!/^\d{1,15}$/.test(untrustId)) return; await setTrusted(env, untrustId, false); await tg(env, 'answerCallbackQuery', { callback_query_id: cq.id, text: '✅ 已移除白名单', show_alert: true }); return section(env, pm, chatId, msgId, 'trusted', untrustPage); }
    const sec = { 'adm:banned': 'banned', 'adm:stats': 'stats', 'adm:keywords': 'keywords', 'adm:verify': 'verify', 'adm:welcome': 'welcome', 'adm:autoreply': 'autoreply', 'adm:more': 'more', 'adm:trusted': 'trusted' }[data];
    if (sec) return section(env, pm, chatId, msgId, sec);
    return;
  }

  // 编辑守卫：先发干净文本再编辑成广告/屏蔽词，封禁并告警管理员
  if (update.edited_message) {
    const em = update.edited_message;
    if (em.chat?.type !== 'private' || !em.from || em.from.is_bot || isAdmin(env, em.from.id)) return;
    if ((await get(env, bannedKey(envForTag(env, arrivalTag), String(em.from.id)))) === '1') return;
    const emParsed = parseCommand(String(em.text || em.caption || '').trim());
    const emBody = String(em.text || em.caption || '').trim();
    const emTrusted = (await get(env, scopedKey(env, 'trusted', String(em.from.id)))) === '1';
    const hit = (emParsed && !(emParsed.cmd === 'start' && isOurCommand(env, arrivalTag, emParsed)) ? `/${emParsed.cmd}` : null)
      || matchBlocked(messageText(em), pm.blockedKeywords, { checkPure: false })
      || (/^[A-Za-z]+$/.test(emBody) || /^[0-9]$/.test(emBody) ? emBody : null)
      || (!emTrusted ? (em.contact ? '联系方式' : matchLinkContact(messageText(em))) : null);
    if (hit) {
      await ban(env, em.from, '违禁词', String(em.text || em.caption || ''), pm.banNoticeText, hit);
      const fwdEnv = env.BOT_TOKEN2 ? envForTag(env, '1') : env;
      for (const adminId of adminIds(env)) {
        await tg(fwdEnv, 'sendMessage', { chat_id: Number(adminId), text: `⚠️ 访客 ${em.from.id} 编辑消息触发拦截（${esc(hit)}），已封禁` });
      }
    }
    return;
  }

  const msg = update.message;
  if (!msg || msg.chat?.type !== 'private' || !msg.from || msg.from.is_bot) return;
  const uid = String(msg.from.id);
  const text = String(msg.text || '').trim();

  if (isAdmin(env, uid)) {
    // 设置输入优先，绝不转发（只认面板所在聊天发的；旧 pending 无 chatId 时照旧认）
    const pending = await getJSON(env, `adm_input:${uid}`);
    if (pending?.action && (pending.chatId == null || (String(pending.chatId) === String(msg.chat.id) && (pending.arrivalTag || arrivalTag) === arrivalTag))) {
      const isImgAction = pending.action === 'welcomeimg' || pending.action === 'panelimg';
      if (isImgAction && !msg.photo?.length) { await tg(env, 'sendMessage', { chat_id: msg.chat.id, text: '🖼 请直接发图片，或点面板取消' }); return; }
      if (!isImgAction && !text) { await tg(env, 'sendMessage', { chat_id: msg.chat.id, text: '✏️ 请发送文字内容，或点面板取消' }); return; }
      await del(env, `adm_input:${uid}`);
      const done = await applyInput(env, raw, pm, pending.action, msg);
      await tg(env, 'deleteMessage', { chat_id: msg.chat.id, message_id: msg.message_id });
      if (pending.panelMsgId) await editPanel(env, msg.chat.id, pending.panelMsgId, done || '✅ 已保存', [], pending.action === 'welcomeimg' ? pm.welcomeImageUrl : pending.action === 'panelimg' ? pm.panelImageUrl : undefined);
      return;
    }
    const parsed = parseCommand(text);
    if (parsed && isOurCommand(env, arrivalTag, parsed) && parsed.cmd === 'start') {
      await del(env, `adm_input:${uid}`); // 重新打开面板，旧设置输入作废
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
    if (parsed && parsed.bot && !isOurCommand(env, arrivalTag, parsed)) {
      await tg(env, 'sendMessage', { chat_id: msg.chat.id, text: `这是别的机器人的命令，未发送` });
      return;
    }
    if (parsed && isOurCommand(env, arrivalTag, parsed)) {
      if (['ban', 'unban', 'trust', 'untrust'].includes(parsed.cmd)) {
        let target = null; let quoted = false;
        if (msg.reply_to_message?.message_id) {
          target = await lookupForward(env, arrivalTag, msg.reply_to_message.message_id);
        }
        if (!target?.uid && /^\d+$/.test(parsed.arg)) target = { uid: parsed.arg, tag: arrivalTag };
        if (!target?.uid) { await tg(env, 'sendMessage', { chat_id: msg.chat.id, text: '引用一条访客转发消息，或带访客 ID' }); return; }
        const tag = target.tag === '2' ? '2' : '1';
        const cmdEnv = env.BOT_TOKEN2 ? envForTag(env, tag) : env;
        if (parsed.cmd === 'ban') {
          const { pm: banPm } = await loadConfig(cmdEnv);
          await ban(cmdEnv, { id: target.uid }, '手动封禁', '', banPm.banNoticeText);
          await tg(env, 'sendMessage', { chat_id: msg.chat.id, text: `✅ 已封禁 ${target.uid}` });
        } else if (parsed.cmd === 'unban') {
          await unbanUser(cmdEnv, target.uid);
          await tg(env, 'sendMessage', { chat_id: msg.chat.id, text: `✅ 已解封 ${target.uid}` });
        } else if (parsed.cmd === 'trust') {
          const wasBanned = await trustUser(cmdEnv, target.uid);
          await tg(env, 'sendMessage', { chat_id: msg.chat.id, text: wasBanned ? `✅ 已解封并设为永久信任 ${target.uid}` : `✅ 已设为永久信任 ${target.uid}` });
        } else {
          await setTrusted(cmdEnv, target.uid, false);
          await del(env, scopedKey(cmdEnv, 'visitor', target.uid)); // 取消信任后重新观察
          await tg(env, 'sendMessage', { chat_id: msg.chat.id, text: `✅ 已取消信任 ${target.uid}` });
        }
        return;
      }
      // 未知命令不转发给访客
      await tg(env, 'sendMessage', { chat_id: msg.chat.id, text: `未知命令 /${parsed.cmd}，未发送` });
      return;
    }
    // 回复访客：引用某条转发消息 -> 回那个访客；直接打字 -> 回最新访客。
    // 都用访客来源机器人的 token 发，访客在哪个机器人聊就收到哪个机器人的回复。
    let target = null; let quoted = false;
    if (msg.reply_to_message?.message_id) {
      target = await lookupForward(env, arrivalTag, msg.reply_to_message.message_id);
    }
    if (target?.uid) quoted = true;
    else if (msg.reply_to_message?.message_id) { await tg(env, 'sendMessage', { chat_id: msg.chat.id, text: '这条不是访客消息，引用访客的转发消息才能回复他' }); return; }
    if (!target?.uid) target = await getJSON(env, 'dm:last');
    if (!target?.uid) { await tg(env, 'sendMessage', { chat_id: msg.chat.id, text: '还没有访客消息可回复' }); return; }
    const tag = target.tag === '2' ? '2' : '1';
    const replyEnv = env.BOT_TOKEN2 ? envForTag(env, tag) : env;
    // 超过 10 分钟没往来就不再发给访客，提示管理员（防误发给旧访客）
    const lastAct = Number(await get(env, scopedKey(replyEnv, 'lastact', target.uid))) || 0;
    if (!quoted && (!lastAct || Date.now() - lastAct > 10 * 60000)) { // 引用选中某人时不受10分钟限制
      await tg(env, 'deleteMessage', { chat_id: msg.chat.id, message_id: msg.message_id });
      await expireSend(env, msg.chat.id, '已超过10分钟未往来，消息未发送', 5);
      return;
    }
    await put(env, scopedKey(replyEnv, 'lastact', target.uid), String(Date.now())); // 管理员回复也算往来
    let sent = null;
    if (tag === arrivalTag) {
      // 同机器人 copyMessage 保留加粗/链接/自定义表情等格式
      sent = await tg(replyEnv, 'copyMessage', { chat_id: Number(target.uid), from_chat_id: msg.chat.id, message_id: msg.message_id });
    } else if (msg.text) {
      // 跨机器人带 entities 保留格式
      sent = await tg(replyEnv, 'sendMessage', { chat_id: Number(target.uid), text: msg.text, ...(msg.entities ? { entities: msg.entities } : {}) });
    } else if (msg.location) {
      sent = await tg(replyEnv, 'sendLocation', { chat_id: Number(target.uid), latitude: msg.location.latitude, longitude: msg.location.longitude });
    } else if (msg.venue) {
      sent = await tg(replyEnv, 'sendVenue', { chat_id: Number(target.uid), latitude: msg.venue.location.latitude, longitude: msg.venue.location.longitude, title: msg.venue.title, address: msg.venue.address });
    } else if (msg.contact) {
      sent = await tg(replyEnv, 'sendContact', { chat_id: Number(target.uid), phone_number: msg.contact.phone_number, first_name: msg.contact.first_name, last_name: msg.contact.last_name });
    } else if (msg.dice) {
      sent = await tg(replyEnv, 'sendDice', { chat_id: Number(target.uid), emoji: msg.dice.emoji });
    } else if (msg.poll) {
      sent = await tg(replyEnv, 'sendPoll', {
        chat_id: Number(target.uid), question: msg.poll.question,
        options: (msg.poll.options || []).map((o) => ({ text: o.text })),
        is_anonymous: msg.poll.is_anonymous !== false, type: msg.poll.type || 'regular',
        allows_multiple_answers: !!msg.poll.allows_multiple_answers,
        ...(Number.isInteger(msg.poll.correct_option_id) ? { correct_option_id: msg.poll.correct_option_id } : {}),
        ...(msg.poll.explanation ? { explanation: msg.poll.explanation } : {}),
      });
    } else if (specialText(msg)) {
      sent = await tg(replyEnv, 'sendMessage', { chat_id: Number(target.uid), text: specialText(msg).slice(0, 3800) });
    } else {
      // 管理员在子一发的媒体要回给子二访客：下载后用子二上传
      sent = await relayMedia(envForTag(env, arrivalTag), replyEnv, msg, Number(target.uid));
    }
    if (!sent?.ok) await tg(env, 'sendMessage', { chat_id: msg.chat.id, text: `⚠️ 发送失败${sent?.description ? `：${sent.description}` : ''}` });
    return;
  }

  // 访客
  if ((await get(env, bannedKey(envForTag(env, arrivalTag), uid))) === '1') return; // 只查访客所在机器人
  const trusted = (await get(env, scopedKey(env, 'trusted', uid))) === '1';
  const parsed = parseCommand(text);
  if (parsed && isOurCommand(env, arrivalTag, parsed) && parsed.cmd === 'start') {
    // 昵称命中屏蔽词 /start 就封，别等验证后发消息才查（纯字母昵称不算）
    const nameHit = matchBlocked(`${msg.from.first_name || ''} ${msg.from.last_name || ''} ${msg.from.username || ''}`, pm.blockedKeywords, { checkPure: false });
    if (nameHit) { await ban(env, msg.from, '违禁词', '', pm.banNoticeText, nameHit); return; }
    // /start 频率限制 5 次/分钟，超限静默
    if (await rateLimited(env, scopedKey(env, 'startrate', uid), 5, 60000)) return;
    await put(env, scopedKey(env, 'startuser', uid), { name: msg.from.first_name || '', username: msg.from.username || '', at: Date.now() });
    // 访客 /start 先弹欢迎图/欢迎语，跟验证通过提示一起删（verifyPassedDeleteSec，默认 60 秒，0=不删）
    const welcomeDelSec = pm.verifyPassedDeleteSec ?? 60;
    let welcomeSent = false;
    if (pm.welcomeImageUrl) {
      const img = await displayImage(env, await imageForDisplay(env, pm.welcomeImageUrl, arrivalTag), arrivalTag, msg.chat.id);
      const sent = img ? await tg(env, 'sendPhoto', { chat_id: msg.chat.id, photo: img, caption: pm.welcomeText || undefined }) : null;
      if (sent?.ok && sent?.result?.message_id) {
        welcomeSent = true;
        if (welcomeDelSec > 0) await scheduleDelete(env, msg.chat.id, sent.result.message_id, welcomeDelSec);
      }
    }
    if (!welcomeSent && pm.welcomeText) {
      // 走定时删除别 sleep：欢迎语等删完才发验证题会拖住访客（图片版一直是定时删）
      const sent = await tg(env, 'sendMessage', { chat_id: msg.chat.id, text: pm.welcomeText });
      if (sent?.result?.message_id && welcomeDelSec > 0) await scheduleDelete(env, msg.chat.id, sent.result.message_id, welcomeDelSec);
    }
    if (trusted || pm.verificationMode === 'off' || (await get(env, scopedKey(env, 'verified', uid)))) {
      await expireSend(env, msg.chat.id, '✅ 已验证，直接发消息即可。', 5);
      await scheduleDelete(env, msg.chat.id, msg.message_id, 5);
      return;
    }
    await startChallenge(env, pm, msg, { remind: true });
    return;
  }
  // 图片说明里的命令同样封禁（正文没命令时看 caption）
  const captionParsed = !parsed ? parseCommand(String(msg.caption || '').trim()) : null;
  if (captionParsed && !(captionParsed.cmd === 'start' && isOurCommand(env, arrivalTag, captionParsed))) {
    await ban(env, msg.from, '违禁命令', String(msg.caption || ''), pm.banNoticeText, `/${captionParsed.cmd}`);
    return;
  }
  // 访客除 /start 外发任何命令直接封禁
  if (parsed) {
    await ban(env, msg.from, '违禁命令', text, pm.banNoticeText, `/${parsed.cmd}`);
    return;
  }

  const auditText = messageText(msg);
  const body = String(msg.text || msg.caption || '').trim();
  const pureHit = /^[A-Za-z]+$/.test(body) || /^[0-9]$/.test(body) ? body : null;
  const hit = pureHit || matchBlocked(auditText, pm.blockedKeywords, { checkPure: false }) || (isForwarded(msg) ? matchLinkContact(auditText) : null);
  if (hit) {
    await ban(env, msg.from, '违禁词', String(msg.text || msg.caption || auditText), pm.banNoticeText, hit);
    return;
  }

  // 无观察期：访客带链接/转发/联系方式直接封禁（信任访客除外）。
  // 放在验证门和限流前面：未验证先发链接探路、或连发 3 条干净话再塞链接，都不能绕过封禁。
  if (!trusted) {
    const risky = isForwarded(msg) ? '转发' : (msg.contact ? '联系方式' : matchLinkContact(auditText)); // 联系卡不论号码格式都算联系方式
    if (risky) {
      await ban(env, msg.from, '违规内容', messageText(msg), pm.banNoticeText, risky);
      return;
    }
  }

  if (!trusted && pm.verificationMode !== 'off' && !(await get(env, scopedKey(env, 'verified', uid)))) {
    // 未验证刷消息限流：超限静默丢弃，别让刷屏把 KV 读放大
    if (await rateLimited(env, scopedKey(env, 'chalrate', uid), 10, 60000)) return;
    await startChallenge(env, pm, msg); // 验证前消息丢弃，已有挑战不重置不刷屏
    return;
  }
  // 已验证访客频率限制 5 秒 3 条，超限丢弃
  if (await rateLimited(env, scopedKey(env, 'msgrate', uid), 3, 5000)) return;

  if (!trusted) {
    // 动态免验证：只按访客消息间隔刷新（信任名单独立，不被覆盖）
    const ttl = Math.max(60, Math.round(pm.verifiedDays * 86400));
    await put(env, scopedKey(env, 'verified', uid), '1', ttl);
  }
  const delivered = await forwardToAdmins(env, msg);
  if (delivered) await autoReply(env, pm, uid, msg.message_id);
}

// ---------- 定时任务：自动删除 + 验证超时封禁 ----------
export async function handleScheduled(env) {
  await ensureTables(env);
  const now = Date.now();
  if (!env.DB) {
    const dels = await getJSON(env, 'delindex');
    if (Array.isArray(dels) && dels.length) {
      const keep = [];
      for (const d of dels) {
        if (d.at <= now) await tg(env.BOT_TOKEN2 ? envForTag(env, d.tag === '2' ? '2' : '1') : env, 'deleteMessage', { chat_id: Number(d.chatId), message_id: d.msgId });
        else keep.push(d);
      }
      await put(env, 'delindex', keep);
    }
    const chals = await getJSON(env, 'chalindex');
    if (Array.isArray(chals) && chals.length) {
      const keep = [];
      for (const c of chals) {
        if (c.expiresAt > now) { keep.push(c); continue; }
        const chalEnv = env.BOT_TOKEN2 ? envForTag(env, c.tag === '2' ? '2' : '1') : env;
        const verified = await get(env, scopedKey(chalEnv, 'verified', c.uid));
        const alreadyBanned = (await get(env, bannedKey(chalEnv, c.uid))) === '1';
        const trustedNow = (await get(env, scopedKey(chalEnv, 'trusted', c.uid))) === '1';
        const current = await get(env, scopedKey(chalEnv, 'chaluser', c.uid));
        // 只封当前挑战：已换新题/已信任/已解封（chaluser 已清）都不误封。
        // 题目本体 KV 可能先过期，不要求它还在，chaluser 认领当前挑战就够。
        if (!verified && !alreadyBanned && !trustedNow && current === c.dbId) {
          await ban(chalEnv, { id: c.uid }, '验证超时', '', '🚫 验证超时，已封禁');
        }
        await del(env, `chal:${c.dbId}`);
        if (current === c.dbId) await del(env, scopedKey(chalEnv, 'chaluser', c.uid));
      }
      await put(env, 'chalindex', keep);
    }
    return;
  }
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
      // 题目本体可能已过期，tag 从 verify_id 前缀认（双机器人 dbId 带 tag）
      const chalTag = chal?.tag === '2' || (env.BOT_TOKEN2 && String(r.verify_id).startsWith('2:')) ? '2' : '1';
      const alreadyVerified = await get(env, scopedKey(env.BOT_TOKEN2 ? envForTag(env, chalTag) : env, 'verified', r.user_id));
      const alreadyBanned = (await get(env, bannedKey(env.BOT_TOKEN2 ? envForTag(env, chalTag) : env, r.user_id))) === '1';
      const trustedNow = (await get(env, scopedKey(env.BOT_TOKEN2 ? envForTag(env, chalTag) : env, 'trusted', r.user_id))) === '1';
      const current = await get(env, scopedKey(env.BOT_TOKEN2 ? envForTag(env, chalTag) : env, 'chaluser', r.user_id));
      if (!alreadyVerified && !alreadyBanned && !trustedNow && current === r.verify_id) {
        await ban(env.BOT_TOKEN2 ? envForTag(env, chalTag) : env, { id: r.user_id }, '验证超时', '', '🚫 验证超时，已封禁');
      }
      await del(env, `chal:${r.verify_id}`);
      if (current === r.verify_id) await del(env, scopedKey(env.BOT_TOKEN2 ? envForTag(env, chalTag) : env, 'chaluser', r.user_id));
      await d1(env, 'DELETE FROM chal_index WHERE verify_id=?', r.verify_id);
    }
  }
}
