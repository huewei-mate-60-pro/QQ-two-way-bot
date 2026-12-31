// 流程模拟测试：mock KV + Telegram fetch，不联网。
// 覆盖：访客 /start（子一 sticker_quiz / 子二 curve_drag）、答对验证、
// 访客消息转发、管理员选机器人面板、/webhook?bot=2 路由与 /setup2 的 webhook 地址。
import assert from 'node:assert';
import { handleUpdate } from '../src/bot.js';
import worker from '../src/index.js';

const ADMIN = 900000001;
const VISITOR = 111222333;

function makeEnv() {
  const store = new Map();
  const base = {
    verifiedDays: 0.0020833333333333333, verifyTimeoutMinutes: 3, maxVerifyFailures: 2,
    blockedKeywords: '广告、推广', welcomeText: 'hi',
    welcomeImageUrl: 'https://example.workers.dev/welcome-xmsl.webp',
    panelImageUrl: 'https://example.workers.dev/panel.webp',
    autoReplyEnabled: true, autoReplyText: '收到', autoReplyDeleteSec: 0, autoReplyCooldownMinutes: 0,
  };
  store.set('config:panel:1', JSON.stringify({ pmBot: { ...base, verificationMode: 'sticker_quiz' } }));
  store.set('config:panel:2', JSON.stringify({ pmBot: { ...base, verificationMode: 'curve_drag', blockedKeywords: '子二词' } }));
  const calls = [];
  globalThis.fetch = async (url, opts) => {
    const u = String(url);
    if (u.includes('/file/bot')) { // 跨机器人媒体下载
      calls.push({ url: u, method: 'download', body: null });
      return { ok: true, status: 200, headers: { get: () => 'image/jpeg' }, arrayBuffer: async () => new TextEncoder().encode('x').buffer, blob: async () => new Blob(['x']), json: async () => ({}) };
    }
    if (opts.body instanceof FormData) { // multipart 上传
      const body = Object.fromEntries([...opts.body.entries()].map(([k, v]) => [k, typeof v === 'string' ? v : '<file>']));
      calls.push({ url: u, method: u.split('/').pop(), body });
      return { status: 200, json: async () => ({ ok: true, result: { message_id: 900 + calls.length } }) };
    }
    const body = JSON.parse(opts.body);
    calls.push({ url: u, method: u.split('/').pop(), body });
    if (u.endsWith('/getFile')) {
      if (body.file_id === 'legacyimg' && u.includes('/bottok2/')) {
        return { status: 200, json: async () => ({ ok: false, description: 'wrong bot file_id' }) };
      }
      return { status: 200, json: async () => ({ ok: true, result: { file_path: 'photos/file_1.jpg' } }) };
    }
    return { status: 200, json: async () => ({ ok: true, result: { message_id: 900 + calls.length } }) };
  };
  const env = {
    BOT_TOKEN: 'tok1', BOT_TOKEN1: 'tok1', BOT_TOKEN2: 'tok2', BOT_USERNAME: 'bot_one', BOT_USERNAME2: 'bot_two',
    ADMIN_IDS: String(ADMIN), WEBHOOK_SECRET: 's3cret',
    TOPIC_MAP: {
      get: async (k, o) => { const v = store.get(k); if (v == null) return null; return o?.type === 'json' ? JSON.parse(v) : v; },
      put: async (k, v, o) => {
        if (o?.expirationTtl !== undefined && (!Number.isInteger(o.expirationTtl) || o.expirationTtl < 60)) {
          throw new Error(`KV expirationTtl invalid: ${o.expirationTtl}`);
        }
        store.set(k, v);
      },
      delete: async (k) => { store.delete(k); },
      getWithMetadata: async (k) => ({ value: store.get(k) ?? null, metadata: { ct: 'image/jpeg' } }),
      list: async ({ prefix }) => ({ keys: [...store.keys()].filter((k) => k.startsWith(prefix)).map((name) => ({ name })) }),
    },
  };
  return { env, calls, store };
}

const msg = (from, text, id = 5) => ({
  message: { message_id: id, from: { id: from, first_name: 'T' }, chat: { id: from, type: 'private' }, text },
});
const sendsTo = (calls, chatId) => calls.filter((c) => c.method === 'sendMessage' && c.body.chat_id === chatId);

// 1) 访客 /start：子一 sticker_quiz / 子二 curve_drag 都应发出验证题
for (const [tag, tok] of [['1', 'tok1'], ['2', 'tok2']]) {
  const { env, calls, store } = makeEnv();
  await handleUpdate({ ...env, BOT_TAG: tag, BOT_TOKEN: tok }, msg(VISITOR, '/start'));
  const challenge = sendsTo(calls, VISITOR);
  assert.equal(challenge.length, 1, `bot${tag} visitor /start should send 1 challenge, got ${JSON.stringify(calls)}`);
  assert.match(challenge[0].body.text, /请完成验证/);
  assert.ok(challenge[0].url.includes(`/bot${tok}/`), `bot${tag} must use its own token`);
  const buttons = challenge[0].body.reply_markup.inline_keyboard[0];
  assert.equal(buttons.length, tag === '2' ? 3 : 4); // 曲线拖动是 1→2→3 三个按钮
  assert.equal(new Set(buttons.map((b) => b.callback_data)).size, buttons.length, 'options must be unique');
  assert.ok([...store.keys()].some((k) => k.startsWith('chal:')), 'challenge stored');
  assert.ok(store.has(`startuser:${tag}:${VISITOR}`), 'startuser scoped by bot tag');
  assert.ok([...store.keys()].some((k) => k.startsWith(`chal:${tag}:`)), 'chal scoped by bot tag');
  console.log(`visitor /start bot${tag} ok:`, challenge[0].body.text.split('\n')[1]);
}

// 2) 答对验证 -> verified 写入、验证消息删除、通过提示
{
  const { env, calls, store } = makeEnv();
  const env1 = { ...env, BOT_TAG: '1' };
  await handleUpdate(env1, msg(VISITOR, '/start'));
  const chalKey = [...store.keys()].find((k) => k.startsWith('chal:'));
  const state = JSON.parse(store.get(chalKey));
  calls.length = 0;
  await handleUpdate(env1, {
    callback_query: {
      id: 'cq1', from: { id: VISITOR, first_name: 'T' },
      message: { message_id: 901, chat: { id: VISITOR, type: 'private' } },
      data: `v:${chalKey.slice(5)}:${state.options.indexOf(state.answer)}`,
    },
  });
  assert.equal(store.get(`verified:1:${VISITOR}`), '1');
  assert.ok(!store.has(`verified:2:${VISITOR}`) && !store.has(`verified:${VISITOR}`), 'verified only for bot1');
  assert.ok(!store.has(chalKey), 'challenge consumed');
  assert.ok(calls.some((c) => c.method === 'deleteMessage'));
  assert.ok(sendsTo(calls, VISITOR).some((c) => /验证通过/.test(c.body.text)));
  console.log('verification answer ok');
}

// 3) 已验证访客（子二）发消息 -> 集中转发到子一管理员聊天（带来源机器人表头
//    带封禁/屏蔽池/信任按钮）+ 自动回复仍由子二发；dm:last / fwd 映射落 KV
{
  const { env, calls, store } = makeEnv();
  store.set(`verified:2:${VISITOR}`, '1');
  await handleUpdate({ ...env, BOT_TAG: '2', BOT_TOKEN: 'tok2' }, msg(VISITOR, '你好，想咨询一下', 7));
  const fwd = sendsTo(calls, ADMIN);
  assert.equal(fwd.length, 1);
  assert.match(fwd[0].body.text, /@bot_two/);
  assert.match(fwd[0].body.text, new RegExp(`\\(${VISITOR}\\)`));
  assert.match(fwd[0].body.text, /你好，想咨询一下/);
  assert.deepEqual(fwd[0].body.reply_markup.inline_keyboard[0].map((b) => b.callback_data),
    [`adm:ban:2:${VISITOR}`, `adm:block:2:${VISITOR}`, `adm:trust:2:${VISITOR}`], 'forward has ban/block/trust buttons');
  assert.ok(fwd[0].url.includes('/bottok1/'), 'forward must go into bot1 admin chat');
  const auto = sendsTo(calls, VISITOR).find((c) => c.body.text === '收到');
  assert.ok(auto && auto.url.includes('/bottok2/'), 'auto-reply via visitor bot');
  assert.deepEqual(JSON.parse(store.get('dm:last')), { uid: String(VISITOR), tag: '2' });
  assert.ok(!store.has('dm:last_header'), 'legacy dm:last_header no longer written');
  const fwdKeys = [...store.keys()].filter((k) => k.startsWith('fwd:'));
  assert.equal(fwdKeys.length, 1);
  assert.deepEqual(JSON.parse(store.get(fwdKeys[0])), { uid: String(VISITOR), tag: '2' });
  console.log('visitor forwarding ok');
}

// 4) 管理员 /start -> 选机器人大面板；选子二 -> 原地编辑为主面板且标题是子二；
//    之后进屏蔽词读的是子二独立配置
{
  const { env, calls, store } = makeEnv();
  const env1 = { ...env, BOT_TAG: '1' };
  await handleUpdate(env1, msg(ADMIN, '/start'));
  const selector = calls.find((c) => c.method === 'sendPhoto');
  assert.ok(selector, 'selector panel with image');
  assert.deepEqual(
    selector.body.reply_markup.inline_keyboard.map((r) => r[0].callback_data),
    ['adm:bot:1', 'adm:bot:2'],
  );
  calls.length = 0;
  await handleUpdate(env1, {
    callback_query: {
      id: 'cq2', from: { id: ADMIN }, message: { message_id: 901, chat: { id: ADMIN, type: 'private' } },
      data: 'adm:bot:2',
    },
  });
  assert.equal(store.get(`adm_selected_bot:${ADMIN}`), '2');
  const panel = calls.find((c) => c.method === 'editMessageMedia');
  assert.ok(panel && panel.body.media.caption.includes('@bot_two'), 'main panel titled bot2');
  assert.ok(panel.body.reply_markup.inline_keyboard.flat().some((b) => b.callback_data === 'adm:bots'));
  calls.length = 0;
  await handleUpdate(env1, {
    callback_query: {
      id: 'cq3', from: { id: ADMIN }, message: { message_id: 901, chat: { id: ADMIN, type: 'private' } },
      data: 'adm:keywords',
    },
  });
  const kw = calls.find((c) => c.method === 'editMessageCaption');
  assert.ok(kw.body.caption.includes('子二词'), `per-bot config expected, got: ${kw.body.caption}`);
  console.log('admin selector ok');
}

// 5) 路由回归：/setup2 必须把子二 webhook 设到 /webhook?bot=2
//    （部署 assets run_worker_first 不含 /webhook2，POST 会被 SPA 兜底吞掉，访客无反应）；
//    POST /webhook?bot=2 必须用子二 token 处理访客 /start。
{
  const { env, calls } = makeEnv();
  const ctx = { waitUntil: (p) => { ctx.p = p; } };
  const res = await worker.fetch(new Request('https://example.workers.dev/setup2?secret=s3cret'), env, ctx);
  assert.equal(res.status, 200);
  const setHook = calls.find((c) => c.method === 'setWebhook');
  assert.ok(setHook.url.includes('/bottok2/'));
  assert.equal(setHook.body.url, 'https://example.workers.dev/webhook?bot=2');
  calls.length = 0;
  const res2 = await worker.fetch(new Request('https://example.workers.dev/webhook?bot=2', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-telegram-bot-api-secret-token': 's3cret' },
    body: JSON.stringify(msg(VISITOR, '/start')),
  }), env, ctx);
  assert.equal(res2.status, 200);
  await ctx.p;
  const challenge = sendsTo(calls, VISITOR);
  assert.equal(challenge.length, 1, 'bot2 visitor /start via /webhook?bot=2 must reply');
  assert.ok(challenge[0].url.includes('/bottok2/'));
  console.log('webhook?bot=2 routing ok');
}

// 6) 集中转发 + 回复路由：子一访客 A、子二访客 B 先后发消息，都进子一管理员聊天；
//    管理员直接打字 -> 回最新访客 B（用子二 token）；
//    管理员引用 A 的转发消息 -> 回 A（用子一 token）
{
  const { env, calls, store } = makeEnv();
  const A = 100000001; const B = 100000002;
  store.set(`verified:1:${A}`, '1'); store.set(`verified:2:${B}`, '1');
  await handleUpdate({ ...env, BOT_TAG: '1' }, msg(A, '我是A', 11));
  await handleUpdate({ ...env, BOT_TAG: '2', BOT_TOKEN: 'tok2' }, msg(B, '我是B', 12));
  const fwds = sendsTo(calls, ADMIN);
  assert.equal(fwds.length, 2);
  assert.ok(fwds.every((c) => c.url.includes('/bottok1/')), 'both forwards into bot1');
  assert.match(fwds[0].body.text, /@bot_one/);
  assert.match(fwds[1].body.text, /@bot_two/);
  assert.deepEqual(JSON.parse(store.get('dm:last')), { uid: String(B), tag: '2' });
  const fwdIdOf = (uid) => Number([...store.keys()]
    .find((k) => k.startsWith('fwd:') && JSON.parse(store.get(k)).uid === String(uid)).split(':').pop());

  calls.length = 0;
  await handleUpdate({ ...env, BOT_TAG: '1' }, msg(ADMIN, '回复最新', 21));
  let reply = sendsTo(calls, B);
  assert.equal(reply.length, 1);
  assert.ok(reply[0].url.includes('/bottok2/'), 'plain reply to latest via bot2 token');

  calls.length = 0;
  const quote = msg(ADMIN, '回复A', 22);
  quote.message.reply_to_message = { message_id: fwdIdOf(A), text: fwds[0].body.text };
  await handleUpdate({ ...env, BOT_TAG: '1' }, quote);
  reply = calls.filter((c) => c.method === 'copyMessage' && c.body.chat_id === A);
  assert.equal(reply.length, 1, 'quote reply to A via copyMessage (keeps formatting)');
  assert.ok(reply[0].url.includes('/bottok1/'), 'quote reply to A via bot1 token');
  console.log('centralized forward + reply routing ok');
}

// 7) 加入屏蔽池按钮（子二访客的转发消息上）：屏蔽词进子二配置、
//    封禁通知用子二发、确认消息回子一管理员聊天
{
  const { env, calls, store } = makeEnv();
  store.set(`verified:2:${VISITOR}`, '1');
  await handleUpdate({ ...env, BOT_TAG: '2', BOT_TOKEN: 'tok2' }, msg(VISITOR, '推广文案xyz', 31));
  calls.length = 0;
  await handleUpdate({ ...env, BOT_TAG: '1' }, {
    callback_query: {
      id: 'cq9', from: { id: ADMIN }, message: { message_id: 901, chat: { id: ADMIN, type: 'private' } },
      data: `adm:block:2:${VISITOR}`,
    },
  });
  const cfg1 = JSON.parse(store.get('config:panel:1')).pmBot;
  const cfg2 = JSON.parse(store.get('config:panel:2')).pmBot;
  assert.ok(cfg2.blockedKeywords.includes('推广文案xyz'), 'keyword into bot2 config');
  assert.ok(!cfg1.blockedKeywords.includes('推广文案xyz'), 'bot1 config untouched');
  assert.equal(store.get(`banned:2:${VISITOR}`), '1', 'block pool bans in source bot (bot2) only');
  assert.ok(!store.has(`banned:1:${VISITOR}`), 'bot1 blacklist untouched');
  assert.ok(!store.has(`banned:${VISITOR}`), 'no legacy shared banned key written');
  const notice = sendsTo(calls, VISITOR).find((c) => /封禁/.test(c.body.text));
  assert.ok(notice && notice.url.includes('/bottok2/'), 'ban notice via bot2');
  const confirm = sendsTo(calls, ADMIN).find((c) => /已加入屏蔽池/.test(c.body.text));
  assert.ok(confirm && confirm.url.includes('/bottok1/'), 'confirm in bot1 admin chat');
  console.log('block pool button ok');
}

// 8) 跨机器人媒体：子二访客发图片 -> 表头 + 图片都进子一（下载后用子一上传）；
//    管理员引用表头发图片回复 -> 用子二上传给访客
{
  const { env, calls, store } = makeEnv();
  store.set(`verified:2:${VISITOR}`, '1');
  await handleUpdate({ ...env, BOT_TAG: '2', BOT_TOKEN: 'tok2' }, {
    message: {
      message_id: 41, from: { id: VISITOR, first_name: 'T' }, chat: { id: VISITOR, type: 'private' },
      photo: [{ file_id: 'ph1' }], caption: '看图',
    },
  });
  const header = sendsTo(calls, ADMIN)[0];
  assert.ok(header && header.url.includes('/bottok1/') && /@bot_two/.test(header.body.text));
  const photo = calls.find((c) => c.method === 'sendPhoto');
  assert.ok(photo && photo.url.includes('/bottok1/') && photo.body.chat_id === String(ADMIN), 'photo uploaded via bot1');
  assert.ok(calls.some((c) => c.method === 'getFile' && c.url.includes('/bottok2/')), 'download via bot2');
  const fwdKeys = [...store.keys()].filter((k) => k.startsWith('fwd:'));
  assert.equal(fwdKeys.length, 2, 'header + photo both mapped');

  calls.length = 0;
  const headerId = Number(fwdKeys[0].slice(4));
  await handleUpdate({ ...env, BOT_TAG: '1' }, {
    message: {
      message_id: 42, from: { id: ADMIN, first_name: 'A' }, chat: { id: ADMIN, type: 'private' },
      photo: [{ file_id: 'ph2' }], reply_to_message: { message_id: headerId, text: header.body.text },
    },
  });
  const back = calls.find((c) => c.method === 'sendPhoto');
  assert.ok(back && back.url.includes('/bottok2/') && back.body.chat_id === String(VISITOR), 'admin photo reply via bot2');
  console.log('cross-bot media ok');
}


// 9) 黑名单按机器人分开：子一封禁不影响子二；旧 banned:<uid> 双机器人模式下忽略；
//    列表/解封按钮/输入 ID 解封都只作用于当前选中机器人；单机器人仍用 banned:<uid>
{
  const { env, calls, store } = makeEnv();
  const env1 = { ...env, BOT_TAG: '1' };
  const env2 = { ...env, BOT_TAG: '2', BOT_TOKEN: 'tok2' };
  // 子一屏蔽词（广告）触发封禁 -> 只进子一黑名单
  await handleUpdate(env1, msg(VISITOR, '广告服务', 51));
  assert.equal(store.get(`banned:1:${VISITOR}`), '1');
  assert.ok(!store.has(`banned:2:${VISITOR}`) && !store.has(`banned:${VISITOR}`));
  // 同一访客在子一 /start 无反应，在子二 /start 正常出验证题
  calls.length = 0;
  await handleUpdate(env1, msg(VISITOR, '/start', 52));
  assert.equal(sendsTo(calls, VISITOR).length, 0, 'banned in bot1: no reply there');
  await handleUpdate(env2, msg(VISITOR, '/start', 53));
  assert.equal(sendsTo(calls, VISITOR).length, 1, 'not banned in bot2: challenge sent');
  // 旧的共享键 banned:<uid> 不再当作封禁（不迁移）
  const OLD = 100000009;
  store.set(`banned:${OLD}`, '1');
  calls.length = 0;
  await handleUpdate(env1, msg(OLD, '/start', 54));
  assert.equal(sendsTo(calls, OLD).length, 1, 'legacy banned:<uid> ignored in two-bot mode');

  // 列表只看选中机器人
  const A = 100000011; const B = 100000012;
  store.set(`banned:1:${A}`, '1'); store.set(`banned:2:${B}`, '1');
  // 面板读 bannedindex 索引（ban() 会同步维护），夹具也要带上索引
  store.set('bannedindex:1', JSON.stringify([String(VISITOR), String(A)]));
  store.set('bannedindex:2', JSON.stringify([String(B)]));
  const listCaption = async (sel) => {
    store.set(`adm_selected_bot:${ADMIN}`, sel);
    calls.length = 0;
    await handleUpdate(env1, {
      callback_query: {
        id: `cq-list-${sel}`, from: { id: ADMIN }, message: { message_id: 901, chat: { id: ADMIN, type: 'private' } },
        data: 'adm:banned',
      },
    });
    return calls.find((c) => c.method === 'editMessageCaption').body.caption;
  };
  const cap1 = await listCaption('1');
  assert.ok(cap1.includes(String(A)) && !cap1.includes(String(B)) && !cap1.includes(String(OLD)), `bot1 list scoped: ${cap1}`);
  const cap2 = await listCaption('2');
  assert.ok(cap2.includes(String(B)) && !cap2.includes(String(A)) && !cap2.includes(String(OLD)), `bot2 list scoped: ${cap2}`);

  // 解封按钮只解选中机器人（选中子一解 VISITOR，子二的同 ID 保留）
  store.set(`banned:2:${VISITOR}`, '1');
  store.set(`adm_selected_bot:${ADMIN}`, '1');
  await handleUpdate(env1, {
    callback_query: {
      id: 'cq-unban-btn', from: { id: ADMIN }, message: { message_id: 901, chat: { id: ADMIN, type: 'private' } },
      data: `adm:unban:${VISITOR}`,
    },
  });
  assert.ok(!store.has(`banned:1:${VISITOR}`), 'unban button removes bot1 entry');
  assert.equal(store.get(`banned:2:${VISITOR}`), '1', 'bot2 entry kept');

  // 输入 ID 解封只解选中机器人（选中子二解 VISITOR，子一的同 ID 保留）
  store.set(`banned:1:${VISITOR}`, '1');
  store.set(`adm_selected_bot:${ADMIN}`, '2');
  store.set(`adm_input:${ADMIN}`, JSON.stringify({ action: 'unban', panelMsgId: 901 }));
  await handleUpdate(env1, msg(ADMIN, String(VISITOR), 55));
  assert.ok(!store.has(`banned:2:${VISITOR}`), 'unban input removes bot2 entry');
  assert.equal(store.get(`banned:1:${VISITOR}`), '1', 'bot1 entry kept');
  console.log('per-bot blacklist ok');
}

// 10) 单机器人模式：仍用 banned:<uid>（无 tag），封禁后 /start 无反应
{
  const { env, calls, store } = makeEnv();
  store.set('config:panel', JSON.stringify({ pmBot: { verificationMode: 'quiz', blockedKeywords: '广告' } }));
  const single = { ...env };
  delete single.BOT_TOKEN2;
  await handleUpdate(single, msg(VISITOR, '广告服务', 61));
  assert.equal(store.get(`banned:${VISITOR}`), '1', 'single-bot banned key has no tag');
  assert.ok(![...store.keys()].some((k) => /^banned:[12]:/.test(k)), 'no tagged keys in single-bot mode');
  calls.length = 0;
  await handleUpdate(single, msg(VISITOR, '/start', 62));
  assert.equal(sendsTo(calls, VISITOR).length, 0, 'single-bot banned visitor gets no reply');
  console.log('single-bot blacklist ok');
}

// 11) 其余访客状态也按机器人分开：verified / startuser+访客统计 / chal /
//     blockcand；消息仍集中转发到子一
{
  const { env, calls, store } = makeEnv();
  const env1 = { ...env, BOT_TAG: '1' };
  const env2 = { ...env, BOT_TAG: '2', BOT_TOKEN: 'tok2' };
  // 只在子一验证过：子一发消息转发，子二发消息仍要验证（不转发）
  store.set(`verified:1:${VISITOR}`, '1');
  await handleUpdate(env1, msg(VISITOR, '子一的消息', 71));
  assert.equal(sendsTo(calls, ADMIN).length, 1, 'bot1 verified: forwarded to bot1 admin');
  calls.length = 0;
  await handleUpdate(env2, msg(VISITOR, '子二的消息', 72));
  assert.equal(sendsTo(calls, ADMIN).length, 0, 'bot2 not verified: not forwarded');
  assert.ok(sendsTo(calls, VISITOR).some((c) => /请完成验证/.test(c.body.text)), 'bot2 asks verification');
  assert.ok([...store.keys()].some((k) => k.startsWith('chal:2:')), 'bot2 challenge stored under chal:2:');
  assert.ok(!store.has(`verified:2:${VISITOR}`));

  // startuser + 访客统计只看选中机器人
  const A = 100000021; const B = 100000022;
  await handleUpdate(env1, msg(A, '/start', 73));
  await handleUpdate(env2, msg(B, '/start', 74));
  assert.ok(store.has(`startuser:1:${A}`) && store.has(`startuser:2:${B}`));
  assert.ok(!store.has(`startuser:2:${A}`) && !store.has(`startuser:1:${B}`) && !store.has(`startuser:${A}`));
  const statsCaption = async (sel) => {
    store.set(`adm_selected_bot:${ADMIN}`, sel);
    calls.length = 0;
    await handleUpdate(env1, {
      callback_query: {
        id: `cq-stats-${sel}`, from: { id: ADMIN }, message: { message_id: 901, chat: { id: ADMIN, type: 'private' } },
        data: 'adm:stats',
      },
    });
    return calls.find((c) => c.method === 'editMessageCaption').body.caption;
  };
  const st1 = await statsCaption('1');
  assert.ok(st1.includes(String(A)) && !st1.includes(String(B)), `bot1 stats scoped: ${st1}`);
  const st2 = await statsCaption('2');
  assert.ok(st2.includes(String(B)) && !st2.includes(String(A)), `bot2 stats scoped: ${st2}`);

  // blockcand 分开：同一访客两边发不同文案，点子一那条的按钮只加子一文案/只封子一
  store.set(`verified:2:${VISITOR}`, '1');
  store.delete(`lastact:1:${VISITOR}`); // 新一轮首条才带加入屏蔽池按钮
  await handleUpdate(env1, msg(VISITOR, '子一文案甲', 75));
  await handleUpdate(env2, msg(VISITOR, '子二文案乙', 76));
  assert.equal(JSON.parse(store.get(`blockcand:1:${VISITOR}`)).text, '子一文案甲');
  assert.equal(JSON.parse(store.get(`blockcand:2:${VISITOR}`)).text, '子二文案乙');
  assert.ok(!store.has(`blockcand:${VISITOR}`));
  const blockMsgId = Number([...store.keys()]
    .find((k) => k.startsWith('blockcandmsg:') && JSON.parse(store.get(k)).text === '子一文案甲').split(':').pop());
  await handleUpdate(env1, {
    callback_query: {
      id: 'cq-block1', from: { id: ADMIN }, message: { message_id: blockMsgId, chat: { id: ADMIN, type: 'private' } },
      data: `adm:block:1:${VISITOR}`,
    },
  });
  const cfg1 = JSON.parse(store.get('config:panel:1')).pmBot;
  const cfg2 = JSON.parse(store.get('config:panel:2')).pmBot;
  assert.ok(cfg1.blockedKeywords.includes('子一文案甲') && !cfg1.blockedKeywords.includes('子二文案乙'));
  assert.ok(!cfg2.blockedKeywords.includes('子一文案甲'));
  assert.equal(store.get(`banned:1:${VISITOR}`), '1');
  assert.ok(!store.has(`banned:2:${VISITOR}`), 'block pool bans source bot only');
  console.log('per-bot verified/startuser/chal/blockcand ok');
}

// 12) 自动回复冷却按机器人分开：子一回过不挡子二，子一间隔内不重复回
{
  const { env, calls, store } = makeEnv();
  for (const tag of ['1', '2']) {
    const cfg = JSON.parse(store.get(`config:panel:${tag}`));
    cfg.pmBot.autoReplyCooldownMinutes = 10;
    store.set(`config:panel:${tag}`, JSON.stringify(cfg));
    store.set(`verified:${tag}:${VISITOR}`, '1');
  }
  const env1 = { ...env, BOT_TAG: '1' };
  const env2 = { ...env, BOT_TAG: '2', BOT_TOKEN: 'tok2' };
  await handleUpdate(env1, msg(VISITOR, '你好一', 81));
  await handleUpdate(env2, msg(VISITOR, '你好二', 82));
  await handleUpdate(env1, msg(VISITOR, '你好三', 83));
  const autos = sendsTo(calls, VISITOR).filter((c) => c.body.text === '收到');
  assert.equal(autos.length, 2, 'one auto-reply per bot within cooldown');
  assert.ok(autos[0].url.includes('/bottok1/') && autos[1].url.includes('/bottok2/'));
  assert.ok(store.has(`ar:1:${VISITOR}`) && store.has(`ar:2:${VISITOR}`) && !store.has(`ar:${VISITOR}`));
  console.log('per-bot auto-reply cooldown ok');
}

// 13) 单机器人模式：verified/startuser/chal 仍是无 tag 键
{
  const { env, store } = makeEnv();
  store.set('config:panel', JSON.stringify({ pmBot: { verificationMode: 'quiz', blockedKeywords: '' } }));
  const single = { ...env };
  delete single.BOT_TOKEN2;
  await handleUpdate(single, msg(VISITOR, '/start', 91));
  assert.ok(store.has(`startuser:${VISITOR}`));
  const chalKey = [...store.keys()].find((k) => k.startsWith('chal:'));
  assert.ok(chalKey && !/^chal:[12]:/.test(chalKey), `single-bot chal unscoped: ${chalKey}`);
  const state = JSON.parse(store.get(chalKey));
  await handleUpdate(single, {
    callback_query: {
      id: 'cq-single', from: { id: VISITOR }, message: { message_id: 901, chat: { id: VISITOR, type: 'private' } },
      data: `v:${chalKey.slice(5)}:${state.options.indexOf(state.answer)}`,
    },
  });
  assert.equal(store.get(`verified:${VISITOR}`), '1', 'single-bot verified unscoped');
  assert.ok(![...store.keys()].some((k) => /^(verified|startuser):[12]:/.test(k)));
  console.log('single-bot state keys ok');
}

// 14) 验证通过提示删除秒数：面板可改（只改选中机器人），通过提示按设定秒数删
{
  const { env, calls, store } = makeEnv();
  const env1 = { ...env, BOT_TAG: '1' };
  // 子一设为 1 秒，答对后通过提示约 1 秒被删
  const cfg1 = JSON.parse(store.get('config:panel:1'));
  cfg1.pmBot.verifyPassedDeleteSec = 1;
  store.set('config:panel:1', JSON.stringify(cfg1));
  await handleUpdate(env1, msg(VISITOR, '/start', 95));
  const chalKey = [...store.keys()].find((k) => k.startsWith('chal:1:'));
  const state = JSON.parse(store.get(chalKey));
  calls.length = 0;
  const t0 = Date.now();
  await handleUpdate(env1, {
    callback_query: {
      id: 'cq-vpass', from: { id: VISITOR }, message: { message_id: 901, chat: { id: VISITOR, type: 'private' } },
      data: `v:${chalKey.slice(5)}:${state.options.indexOf(state.answer)}`,
    },
  });
  const elapsed = Date.now() - t0;
  const passed = sendsTo(calls, VISITOR).find((c) => /验证通过/.test(c.body.text));
  assert.ok(passed, 'passed message sent');
  assert.ok(elapsed >= 900 && elapsed < 10000, `deleted after ~1s, elapsed=${elapsed}ms`);
  const passedId = 900 + calls.indexOf(passed) + 1; // mock 的 message_id 生成规则
  assert.ok(calls.some((c) => c.method === 'deleteMessage' && c.body.message_id === passedId),
    'passed message deleted after configured seconds');

  // 面板：选中子二进验证设置，显示默认 60 秒 + 修改按钮；改成 30 只影响子二
  store.set(`adm_selected_bot:${ADMIN}`, '2');
  calls.length = 0;
  await handleUpdate(env1, {
    callback_query: {
      id: 'cq-verify', from: { id: ADMIN }, message: { message_id: 901, chat: { id: ADMIN, type: 'private' } },
      data: 'adm:verify',
    },
  });
  const panel = calls.find((c) => c.method === 'editMessageCaption');
  assert.ok(panel.body.caption.includes('通过提示：60 秒后删除'), `default shown: ${panel.body.caption}`);
  assert.ok(panel.body.reply_markup.inline_keyboard.flat()
    .some((b) => b.callback_data === 'adm:set:vpassdel'), 'edit button present');
  await handleUpdate(env1, {
    callback_query: {
      id: 'cq-vpassdel', from: { id: ADMIN }, message: { message_id: 901, chat: { id: ADMIN, type: 'private' } },
      data: 'adm:set:vpassdel',
    },
  });
  assert.equal(JSON.parse(store.get(`adm_input:${ADMIN}`)).action, 'vpassdel');
  calls.length = 0;
  await handleUpdate(env1, msg(ADMIN, '30', 96));
  assert.equal(JSON.parse(store.get('config:panel:2')).pmBot.verifyPassedDeleteSec, 30, 'bot2 updated');
  assert.equal(JSON.parse(store.get('config:panel:1')).pmBot.verifyPassedDeleteSec, 1, 'bot1 untouched');
  assert.equal(sendsTo(calls, VISITOR).length, 0, 'setting input not forwarded to visitor');
  console.log('verifyPassedDeleteSec setting ok');
}

// 15) 封禁原因记录（KV，无 D1）：只记录命中词不存原文，黑名单面板显示原因；
//     按机器人分开；解封清记录；单机器人无 tag 键
{
  const { env, calls, store } = makeEnv();
  const env1 = { ...env, BOT_TAG: '1' };
  await handleUpdate(env1, msg(VISITOR, '原推广团队招人', 101));
  assert.equal(store.get(`banned:1:${VISITOR}`), '1');
  const log = JSON.parse(store.get(`blockedlog:1:${VISITOR}`));
  assert.equal(log.reason, '违禁词');
  assert.equal(log.hit, '推广', 'hit word recorded');
  assert.equal(log.preview, '', 'preview not stored');
  assert.ok(!store.has(`blockedlog:2:${VISITOR}`) && !store.has(`blockedlog:${VISITOR}`), 'log scoped by bot');

  // 黑名单面板（选中子一）显示 id + 原因 + 命中词，不显示原文；子二列表没有他
  const listCaption = async (sel) => {
    store.set(`adm_selected_bot:${ADMIN}`, sel);
    calls.length = 0;
    await handleUpdate(env1, {
      callback_query: {
        id: `cq-log-${sel}`, from: { id: ADMIN }, message: { message_id: 901, chat: { id: ADMIN, type: 'private' } },
        data: 'adm:banned',
      },
    });
    return calls.find((c) => c.method === 'editMessageCaption').body.caption;
  };
  const cap1 = await listCaption('1');
  assert.ok(cap1.includes(`T <code>${VISITOR}</code> 触发屏蔽词（命中：推广）`) && !cap1.includes('原推广团队招人'), `panel shows name+reason+hit, no preview: ${cap1}`);
  const cap2 = await listCaption('2');
  assert.ok(!cap2.includes(String(VISITOR)), 'bot2 blacklist does not show bot1 ban');

  // 验证超时/失败等无命中词的封禁也记录原因
  const V2 = 100000031;
  store.set(`banned:1:${V2}`, '1');
  store.set('bannedindex:1', JSON.stringify([String(VISITOR), String(V2)])); // 面板读索引
  store.set(`blockedlog:1:${V2}`, JSON.stringify({ reason: '验证超时', hit: '', preview: '' }));
  const cap3 = await listCaption('1');
  assert.ok(cap3.includes(`${V2}</code> 验证超时`), `reason shown: ${cap3}`);

  // 解封按钮清掉记录
  store.set(`adm_selected_bot:${ADMIN}`, '1');
  await handleUpdate(env1, {
    callback_query: {
      id: 'cq-unban-log', from: { id: ADMIN }, message: { message_id: 901, chat: { id: ADMIN, type: 'private' } },
      data: `adm:unban:${VISITOR}`,
    },
  });
  assert.ok(!store.has(`banned:1:${VISITOR}`) && !store.has(`blockedlog:1:${VISITOR}`), 'unban clears log');

  // 单机器人：blockedlog:<uid> 无 tag，面板同样显示
  const single = { ...env };
  delete single.BOT_TOKEN2;
  store.set('config:panel', JSON.stringify({ pmBot: { verificationMode: 'quiz', blockedKeywords: '推广' } }));
  await handleUpdate(single, msg(VISITOR, '推广来了', 102));
  assert.equal(JSON.parse(store.get(`blockedlog:${VISITOR}`)).hit, '推广');
  calls.length = 0;
  await handleUpdate(single, {
    callback_query: {
      id: 'cq-log-single', from: { id: ADMIN }, message: { message_id: 901, chat: { id: ADMIN, type: 'private' } },
      data: 'adm:banned',
    },
  });
  const capS = calls.find((c) => c.method === 'editMessageCaption').body.caption;
  assert.ok(capS.includes('触发屏蔽词（命中：推广）') && !capS.includes('推广来了'), `single-bot panel no preview: ${capS}`);
  console.log('blockedlog KV record ok');
}

// 16) 黑名单面板读 bannedindex:<tag> 索引，不读 KV list（list 最终一致，
//     刚解封的人还会留在 list 里）。模拟 list 延迟：list 永远返回旧快照
//     （含已解封的人 + 一个幽灵），面板仍应立马消失；解封反馈只 answer
//     一次且 show_alert 弹窗。
{
  const { env, calls, store } = makeEnv();
  const env1 = { ...env, BOT_TAG: '1' };
  const GHOST = 100000099;
  await handleUpdate(env1, msg(VISITOR, '原推广团队招人', 111));
  assert.deepEqual(JSON.parse(store.get('bannedindex:1')), [String(VISITOR)], 'ban updates index');
  assert.ok(!store.has('bannedindex:2'), 'bot2 index untouched');

  // list 延迟：永远返回封禁时的旧快照，还多一个早就没了的幽灵
  let bannedListCalls = 0;
  env.TOPIC_MAP.list = async ({ prefix }) => {
    if (prefix.startsWith('banned:')) bannedListCalls++;
    const stale = [{ name: `banned:1:${VISITOR}` }, { name: `banned:1:${GHOST}` }];
    return { keys: stale.filter((k) => k.name.startsWith(prefix)) };
  };
  const bannedCaption = async () => {
    store.set(`adm_selected_bot:${ADMIN}`, '1');
    calls.length = 0;
    await handleUpdate(env1, {
      callback_query: {
        id: 'cq-idx-list', from: { id: ADMIN }, message: { message_id: 901, chat: { id: ADMIN, type: 'private' } },
        data: 'adm:banned',
      },
    });
    return calls.find((c) => c.method === 'editMessageCaption').body.caption;
  };
  let cap = await bannedCaption();
  assert.ok(cap.includes(String(VISITOR)) && !cap.includes(String(GHOST)), `panel reads index, not stale list: ${cap}`);
  assert.equal(bannedListCalls, 0, 'panel must not call KV list for banned when index exists');

  // 解封按钮：反馈弹窗只 answer 一次，面板原地刷新立马消失（list 还含他）
  store.set(`adm_selected_bot:${ADMIN}`, '1');
  calls.length = 0;
  await handleUpdate(env1, {
    callback_query: {
      id: 'cq-idx-unban', from: { id: ADMIN }, message: { message_id: 901, chat: { id: ADMIN, type: 'private' } },
      data: `adm:unban:${VISITOR}`,
    },
  });
  const answers = calls.filter((c) => c.method === 'answerCallbackQuery');
  assert.equal(answers.length, 1, `unban answers exactly once: ${JSON.stringify(answers)}`);
  assert.equal(answers[0].body.text, '✅ 已解封');
  assert.equal(answers[0].body.show_alert, true, 'unban feedback must show as alert');
  cap = calls.find((c) => c.method === 'editMessageCaption').body.caption;
  assert.ok(!cap.includes(String(VISITOR)) && cap.includes('（0 人）'), `unbanned person gone immediately despite stale list: ${cap}`);
  assert.deepEqual(JSON.parse(store.get('bannedindex:1')), [], 'unban removes from index');
  assert.ok(!store.has(`banned:1:${VISITOR}`), 'banned key removed');

  // 再次封禁 -> 索引加回；输入 ID 解封 -> 索引移除，面板不再显示
  await handleUpdate(env1, msg(VISITOR, '推广又来了', 112));
  assert.deepEqual(JSON.parse(store.get('bannedindex:1')), [String(VISITOR)], 're-ban re-adds to index');
  store.set(`adm_selected_bot:${ADMIN}`, '1');
  store.set(`adm_input:${ADMIN}`, JSON.stringify({ action: 'unban', panelMsgId: 901 }));
  await handleUpdate(env1, msg(ADMIN, String(VISITOR), 113));
  assert.deepEqual(JSON.parse(store.get('bannedindex:1')), [], 'unban input removes from index');
  cap = await bannedCaption();
  assert.ok(!cap.includes(String(VISITOR)), `panel empty after input unban: ${cap}`);

  // 子二封禁只进 bannedindex:2
  await handleUpdate({ ...env, BOT_TAG: '2', BOT_TOKEN: 'tok2' }, msg(VISITOR, '子二词来了', 114));
  assert.deepEqual(JSON.parse(store.get('bannedindex:2')), [String(VISITOR)], 'bot2 ban updates bot2 index');
  assert.deepEqual(JSON.parse(store.get('bannedindex:1')), [], 'bot1 index untouched by bot2 ban');
  console.log('banned index + stale list ok');
}

// 17) 旧数据（还没有索引）：面板首次用 list 播种索引，之后解封靠索引
//     立马消失，哪怕 list 还延迟返回他。
{
  const { env, calls, store } = makeEnv();
  const env1 = { ...env, BOT_TAG: '1' };
  const OLD = 100000021;
  store.set(`banned:1:${OLD}`, '1'); // 索引上线前封的
  store.set(`adm_selected_bot:${ADMIN}`, '1');
  await handleUpdate(env1, {
    callback_query: {
      id: 'cq-seed', from: { id: ADMIN }, message: { message_id: 901, chat: { id: ADMIN, type: 'private' } },
      data: 'adm:banned',
    },
  });
  let cap = calls.find((c) => c.method === 'editMessageCaption').body.caption;
  assert.ok(cap.includes(String(OLD)), `legacy ban shown: ${cap}`);
  assert.deepEqual(JSON.parse(store.get('bannedindex:1')), [String(OLD)], 'index seeded from list once');

  env.TOPIC_MAP.list = async () => ({ keys: [{ name: `banned:1:${OLD}` }] }); // list 延迟
  calls.length = 0;
  await handleUpdate(env1, {
    callback_query: {
      id: 'cq-seed-unban', from: { id: ADMIN }, message: { message_id: 901, chat: { id: ADMIN, type: 'private' } },
      data: `adm:unban:${OLD}`,
    },
  });
  cap = calls.find((c) => c.method === 'editMessageCaption').body.caption;
  assert.ok(!cap.includes(String(OLD)), `legacy unban gone immediately: ${cap}`);
  assert.deepEqual(JSON.parse(store.get('bannedindex:1')), []);
  console.log('banned index legacy seed ok');
}


// 18) 封禁提示可改：屏蔽词面板有按钮，输入只改当前选中机器人；
//     触发屏蔽词和疑似人机（加入屏蔽池）都用来源机器人的自定义提示
{
  const { env, calls, store } = makeEnv();
  const env1 = { ...env, BOT_TAG: '1' };
  store.set(`adm_selected_bot:${ADMIN}`, '2'); // 面板当前选子二
  await handleUpdate(env1, {
    callback_query: {
      id: 'cq-kw', from: { id: ADMIN }, message: { message_id: 901, chat: { id: ADMIN, type: 'private' } },
      data: 'adm:keywords',
    },
  });
  let edit = calls.find((c) => c.method === 'editMessageCaption');
  assert.ok(edit.body.caption.includes('封禁提示：🚫 你已触发违禁词遭到封禁'), `default notice shown: ${edit.body.caption}`);
  assert.ok(edit.body.reply_markup.inline_keyboard.flat()
    .some((b) => b.callback_data === 'adm:set:bannotice'), 'ban notice edit button present');

  calls.length = 0;
  await handleUpdate(env1, {
    callback_query: {
      id: 'cq-bn', from: { id: ADMIN }, message: { message_id: 901, chat: { id: ADMIN, type: 'private' } },
      data: 'adm:set:bannotice',
    },
  });
  assert.equal(JSON.parse(store.get(`adm_input:${ADMIN}`)).action, 'bannotice');
  calls.length = 0;
  await handleUpdate(env1, msg(ADMIN, '🚫 自定义封禁提示', 121));
  assert.equal(JSON.parse(store.get('config:panel:2')).pmBot.banNoticeText, '🚫 自定义封禁提示', 'bot2 notice updated');
  assert.ok(!JSON.parse(store.get('config:panel:1')).pmBot.banNoticeText, 'bot1 config untouched');
  assert.equal(sendsTo(calls, VISITOR).length, 0, 'setting input not forwarded to visitor');

  // 子二触发屏蔽词 -> 自定义提示，子二 token 发
  calls.length = 0;
  await handleUpdate({ ...env, BOT_TAG: '2', BOT_TOKEN: 'tok2' }, msg(VISITOR, '子二词来了', 122));
  let notice = sendsTo(calls, VISITOR).find((c) => c.body.text === '🚫 自定义封禁提示');
  assert.ok(notice && notice.url.includes('/bottok2/'), 'keyword ban uses custom notice via bot2');

  // 疑似人机：子二访客转发后点加入屏蔽池，面板选中子一也要用子二的提示
  const B = 222333444;
  store.set(`verified:2:${B}`, '1');
  await handleUpdate({ ...env, BOT_TAG: '2', BOT_TOKEN: 'tok2' }, msg(B, '推广文案abc', 123));
  store.set(`adm_selected_bot:${ADMIN}`, '1');
  calls.length = 0;
  await handleUpdate(env1, {
    callback_query: {
      id: 'cq-block-bn', from: { id: ADMIN }, message: { message_id: 901, chat: { id: ADMIN, type: 'private' } },
      data: `adm:block:2:${B}`,
    },
  });
  notice = sendsTo(calls, B).find((c) => c.body.text === '🚫 自定义封禁提示');
  assert.ok(notice && notice.url.includes('/bottok2/'), '疑似人机 ban uses source bot custom notice');
  console.log('banNoticeText setting ok');
}


// 19) 转发内容审核：转发来源/说明命中屏蔽池 -> 直接封禁+提示，不转发给管理员；
//     干净的转发正常进管理员聊天且带封禁按钮
{
  const { env, calls, store } = makeEnv();
  const env1 = { ...env, BOT_TAG: '1' };
  store.set(`verified:1:${VISITOR}`, '1');
  // 正文干净，但转发来源频道名含屏蔽词（推广）
  await handleUpdate(env1, {
    message: {
      message_id: 131, from: { id: VISITOR, first_name: 'T' }, chat: { id: VISITOR, type: 'private' },
      text: '看看这个', forward_origin: { type: 'channel', chat: { title: '推广团队频道', username: 'jisou' } },
    },
  });
  assert.equal(store.get(`banned:1:${VISITOR}`), '1', 'forwarded origin hit -> banned');
  assert.ok(sendsTo(calls, VISITOR).some((c) => /封禁/.test(c.body.text)), 'ban notice sent');
  assert.equal(sendsTo(calls, ADMIN).length, 0, 'blocked forwarded content not forwarded to admin');

  // 转发图片说明命中屏蔽词（广告）同样拦截
  const B = 222333444;
  store.set(`verified:1:${B}`, '1');
  calls.length = 0;
  await handleUpdate(env1, {
    message: {
      message_id: 132, from: { id: B, first_name: 'T' }, chat: { id: B, type: 'private' },
      photo: [{ file_id: 'ph9' }], caption: '低价广告私聊',
      forward_origin: { type: 'user', sender_user: { first_name: 'X' } },
    },
  });
  assert.equal(store.get(`banned:1:${B}`), '1', 'forwarded caption hit -> banned');
  assert.equal(sendsTo(calls, ADMIN).length, 0, 'blocked forwarded caption not forwarded');

  // 干净转发：非信任访客转发直接封禁（见上）；信任访客的干净转发正常到管理员
  const C = 333444555;
  store.set(`verified:1:${C}`, '1');
  store.set(`trusted:1:${C}`, '1');
  calls.length = 0;
  await handleUpdate(env1, {
    message: {
      message_id: 133, from: { id: C, first_name: 'T' }, chat: { id: C, type: 'private' },
      text: '正常内容分享', forward_origin: { type: 'channel', chat: { title: '新闻频道' } },
    },
  });
  const fwd = sendsTo(calls, ADMIN);
  assert.equal(fwd.length, 1, 'clean forwarded content reaches admin');
  assert.ok(fwd[0].body.reply_markup.inline_keyboard[0].some((b) => b.callback_data === `adm:ban:1:${C}`), 'ban button on forwarded message');
  console.log('forwarded content audit ok');
}


// 20) 10 分钟无往来：管理员再发不送访客，提示管理员；10 分钟内正常，
//     管理员回复刷新往来时间；按机器人分开
{
  const { env, calls, store } = makeEnv();
  store.set(`verified:2:${VISITOR}`, '1');
  await handleUpdate({ ...env, BOT_TAG: '2', BOT_TOKEN: 'tok2' }, msg(VISITOR, '你好在吗', 141));
  assert.ok(store.has(`lastact:2:${VISITOR}`), 'visitor message records lastact for bot2');
  assert.ok(!store.has(`lastact:1:${VISITOR}`), 'lastact scoped per bot');

  // 10 分钟内回复正常送达，并刷新往来时间
  store.set(`lastact:2:${VISITOR}`, String(Date.now() - 9 * 60000));
  calls.length = 0;
  await handleUpdate({ ...env, BOT_TAG: '1' }, msg(ADMIN, '在的', 142));
  assert.equal(sendsTo(calls, VISITOR).filter((c) => c.body.text === '在的').length, 1, 'within 10min reply delivered');
  assert.ok(Date.now() - Number(store.get(`lastact:2:${VISITOR}`)) < 60000, 'admin reply refreshes lastact');

  // 超过 10 分钟：不发访客，提示管理员
  store.set(`lastact:2:${VISITOR}`, String(Date.now() - 11 * 60000));
  calls.length = 0;
  await handleUpdate({ ...env, BOT_TAG: '1' }, msg(ADMIN, '还在吗', 143));
  assert.equal(sendsTo(calls, VISITOR).length, 0, 'stale reply not sent to visitor');
  assert.ok(sendsTo(calls, ADMIN).some((c) => c.body.text === '已超过10分钟未往来，消息未发送'), 'admin prompted');

  // 引用选中访客不受 10 分钟限制（fuun 2026-12-28 定：默认打字 10 分，选中回复不受限制）
  const fwdId = Number([...store.keys()].find((k) => k.startsWith('fwd:')).split(':').pop());
  calls.length = 0;
  const quote = msg(ADMIN, '引用回复', 144);
  quote.message.reply_to_message = { message_id: fwdId };
  await handleUpdate({ ...env, BOT_TAG: '1' }, quote);
  assert.equal(sendsTo(calls, VISITOR).filter((c) => c.body.text === '引用回复').length, 1, 'quoted reply exempt from 10min');
  console.log('10min stale reply guard ok');
}

// 21) 换欢迎图：欢迎语页照片原地换、选择机器人界面用面板图（两图分开），设置图片不发访客
{
  const { env, calls, store } = makeEnv();
  const env1 = { ...env, BOT_TAG: '1', WORKER_ORIGIN: 'https://example.workers.dev' };
  store.set(`adm_selected_bot:${ADMIN}`, '1');
  store.set('dm:last', JSON.stringify({ uid: String(VISITOR), tag: '1' }));
  await handleUpdate(env1, {
    callback_query: {
      id: 'cq-img', from: { id: ADMIN }, message: { message_id: 901, chat: { id: ADMIN, type: 'private' } },
      data: 'adm:set:welcomeimg',
    },
  });
  calls.length = 0;
  await handleUpdate(env1, {
    message: {
      message_id: 151, from: { id: ADMIN, first_name: 'T' }, chat: { id: ADMIN, type: 'private' },
      photo: [{ file_id: 'small' }, { file_id: 'newimg' }],
    },
  });
  assert.match(JSON.parse(store.get('config:panel:1')).pmBot.welcomeImageUrl, /\/welcome-img\?bot=1&kind=welcome&v=/, 'image stored as worker URL (usable by both bots)');
  assert.ok(store.has('welcome_img:1'), 'image bytes stored in KV');
  assert.ok(calls.some((c) => c.method === 'editMessageMedia' && /welcome-img/.test(c.body.media.media)), 'panel photo replaced in place');
  assert.equal(sendsTo(calls, VISITOR).length, 0, 'setting image not sent to visitor');
  calls.length = 0;
  await handleUpdate(env1, {
    callback_query: {
      id: 'cq-bots', from: { id: ADMIN }, message: { message_id: 901, chat: { id: ADMIN, type: 'private' } },
      data: 'adm:bots',
    },
  });
  assert.ok(!calls.some((c) => c.method === 'editMessageMedia' && /welcome-img/.test(c.body.media.media)), 'selector uses panel image, not visitor welcome image');
  assert.ok(calls.some((c) => c.method === 'editMessageMedia' && /选择机器人/.test(c.body.media.caption) && /panel\.webp/.test(c.body.media.media)), 'selector shows panel image');
  console.log('welcome image change ok');
}

// 22) 随便打开哪个机器人都能操作另一个：在子二聊天选子一，改的是子一配置/简介
{
  const { env, calls, store } = makeEnv();
  const env2 = { ...env, BOT_TAG: '2', BOT_TOKEN: 'tok2', BOT_TOKEN1: 'tok1', BOT_TOKEN2: 'tok2', WORKER_ORIGIN: 'https://example.workers.dev' };
  const cfg2 = JSON.parse(store.get('config:panel:2')); cfg2.pmBot.panelImageUrl = 'legacyimg';
  store.set('config:panel:2', JSON.stringify(cfg2)); // 子二的图是子一发的 file_id，子二直接用不了
  await handleUpdate(env2, msg(ADMIN, '/start'));
  assert.match(JSON.parse(store.get('config:panel:2')).pmBot.panelImageUrl, /\/welcome-img\?bot=2&kind=welcome&v=/, 'bot2 selector uses bot2 panel image, converted via bot1 token');
  assert.ok(calls.some((c) => c.method === 'sendPhoto' && c.url.includes('/bottok2/')), 'selector opens in bot2 chat');
  calls.length = 0;
  await handleUpdate(env2, {
    callback_query: {
      id: 'cq-x1', from: { id: ADMIN }, message: { message_id: 901, chat: { id: ADMIN, type: 'private' } },
      data: 'adm:bot:1',
    },
  });
  assert.equal(store.get(`adm_selected_bot:${ADMIN}`), '1');
  assert.ok(calls.some((c) => c.method === 'editMessageMedia' && /@bot_one/.test(c.body.media.caption)), 'bot1 panel shown in bot2 chat');
  // 在子二聊天给子一加屏蔽词
  await handleUpdate(env2, {
    callback_query: {
      id: 'cq-x2', from: { id: ADMIN }, message: { message_id: 901, chat: { id: ADMIN, type: 'private' } },
      data: 'adm:set:addkw',
    },
  });
  calls.length = 0;
  await handleUpdate(env2, msg(ADMIN, '跨机器人词', 161));
  assert.ok(JSON.parse(store.get('config:panel:1')).pmBot.blockedKeywords.includes('跨机器人词'), 'bot1 keywords edited from bot2 chat');
  assert.ok(!JSON.parse(store.get('config:panel:2')).pmBot.blockedKeywords.includes('跨机器人词'), 'bot2 config untouched');
  assert.equal(sendsTo(calls, VISITOR).length, 0, 'setting input not forwarded');
  // 在子二聊天改子一简介：必须用子一 token
  await handleUpdate(env2, {
    callback_query: {
      id: 'cq-x3', from: { id: ADMIN }, message: { message_id: 901, chat: { id: ADMIN, type: 'private' } },
      data: 'adm:set:botdesc',
    },
  });
  calls.length = 0;
  await handleUpdate(env2, msg(ADMIN, '子一新简介', 162));
  const desc = calls.find((c) => c.method === 'setMyDescription' && c.body.description === '子一新简介');
  assert.ok(desc && desc.url.includes('/bottok1/'), 'bot1 description set via bot1 token');
  console.log('operate either bot from either chat ok');
}

console.log('all flow tests passed');
