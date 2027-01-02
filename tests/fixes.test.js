// 重写遗漏修复回归测试：mock KV + Telegram fetch，不联网，只用假 ID。
import assert from 'node:assert';
import { handleUpdate, handleScheduled } from '../src/bot.js';
import worker from '../src/index.js';
import { matchBlocked, matchLinkContact, matchAd, messageText } from '../src/filter.js';

const ADMIN = 900000001;
const VISITOR = 111222333;

function makeEnv(overrides = {}) {
  const store = new Map();
  const pm = {
    verificationMode: 'quiz', verifiedDays: 3 / 1440, verifyTimeoutMinutes: 3,
    verifyPassedDeleteSec: 0, maxVerifyFailures: 2,
    blockedKeywords: '广告、推广、购买', welcomeText: '欢迎语文本',
    welcomeImageUrl: 'https://example.workers.dev/w.webp', panelImageUrl: '',
    autoReplyEnabled: true, autoReplyText: '收到', autoReplyDeleteSec: 0, autoReplyCooldownMinutes: 0,
    ...overrides,
  };
  store.set('config:panel', JSON.stringify({ pmBot: pm }));
  const calls = [];
  const flags = { failAdminSend: false, failPhoto: false, failCopy: false };
  globalThis.fetch = async (url, opts) => {
    const u = String(url);
    if (opts.body instanceof FormData) {
      calls.push({ url: u, method: u.split('/').pop(), body: {} });
      return { status: 200, json: async () => ({ ok: true, result: { message_id: 900 + calls.length } }) };
    }
    const body = JSON.parse(opts.body);
    const method = u.split('/').pop();
    calls.push({ url: u, method, body });
    if (flags.failAdminSend && method === 'sendMessage' && body.chat_id === ADMIN) {
      return { status: 200, json: async () => ({ ok: false, description: 'blocked' }) };
    }
    if (flags.failPhoto && method === 'sendPhoto') {
      return { status: 200, json: async () => ({ ok: false, description: 'bad photo' }) };
    }
    if (flags.failCopy && method === 'copyMessage') {
      return { status: 200, json: async () => ({ ok: false, description: 'copy failed' }) };
    }
    return { status: 200, json: async () => ({ ok: true, result: { message_id: 900 + calls.length } }) };
  };
  const env = {
    BOT_TOKEN: 'tok1', BOT_USERNAME: 'bot_one', ADMIN_IDS: String(ADMIN), WEBHOOK_SECRET: 's3cret',
    TOPIC_MAP: {
      get: async (k, o) => { const v = store.get(k); if (v == null) return null; return o?.type === 'json' ? JSON.parse(v) : v; },
      put: async (k, v) => { store.set(k, v); },
      delete: async (k) => { store.delete(k); },
      getWithMetadata: async (k) => ({ value: store.get(k) ?? null, metadata: { ct: 'image/jpeg' } }),
      list: async ({ prefix }) => ({ keys: [...store.keys()].filter((k) => k.startsWith(prefix)).map((name) => ({ name })) }),
    },
  };
  return { env, calls, store, flags };
}
const msg = (from, text, id = 5, extra = {}) => ({
  message: { message_id: id, from: { id: from, first_name: 'T' }, chat: { id: from, type: 'private' }, text, ...extra },
});
const sendsTo = (calls, chatId) => calls.filter((c) => c.method === 'sendMessage' && c.body.chat_id === chatId);
const challenges = (calls) => sendsTo(calls, VISITOR).filter((c) => /请完成验证/.test(c.body.text));

// 1+2+3) callback 只带下标；答错换题且失败不清零；重复发消息不重置不刷屏
{
  const { env, calls, store } = makeEnv();
  await handleUpdate(env, msg(VISITOR, '/start'));
  assert.equal(challenges(calls).length, 1);
  const buttons = challenges(calls)[0].body.reply_markup.inline_keyboard[0];
  for (const b of buttons) assert.match(b.callback_data, /^v:[^:]+:\d+$/, 'callback only index');
  const chalKey = [...store.keys()].find((k) => k.startsWith('chal:'));
  const dbId = chalKey.slice(5);
  let state = JSON.parse(store.get(chalKey));
  assert.ok(Array.isArray(state.options) && state.options.includes(state.answer), 'options+answer server-side');
  const expiresAt = state.expiresAt;
  const wrongIdx = state.options.findIndex((o) => o !== state.answer);
  calls.length = 0;
  await handleUpdate(env, {
    callback_query: { id: 'c1', from: { id: VISITOR }, message: { message_id: 901, chat: { id: VISITOR, type: 'private' } }, data: `v:${dbId}:${wrongIdx}` },
  });
  state = JSON.parse(store.get(chalKey));
  assert.equal(state.failures, 1);
  assert.equal(store.get(`vfail:${VISITOR}`), '1', 'failure persisted separately');
  assert.equal(state.expiresAt, expiresAt, 'timeout not reset on wrong answer');
  assert.ok(calls.some((c) => c.method === 'editMessageText'), 'new question after wrong answer');
  // 未验证重复发消息：不新建挑战、不刷屏、超时不变、失败不清零
  calls.length = 0;
  await handleUpdate(env, msg(VISITOR, '在吗', 6));
  await handleUpdate(env, msg(VISITOR, '人呢', 7));
  assert.equal(challenges(calls).length, 0, 'no new challenge spam');
  assert.equal(JSON.parse(store.get(chalKey)).expiresAt, expiresAt);
  assert.equal(store.get(`vfail:${VISITOR}`), '1');
  // 再答错一次达到上限封禁
  state = JSON.parse(store.get(chalKey));
  const wrong2 = state.options.findIndex((o) => o !== state.answer);
  await handleUpdate(env, {
    callback_query: { id: 'c2', from: { id: VISITOR }, message: { message_id: 901, chat: { id: VISITOR, type: 'private' } }, data: `v:${dbId}:${wrong2}` },
  });
  assert.equal(store.get(`banned:${VISITOR}`), '1', 'max failures -> ban');
  console.log('challenge index/failure/no-spam ok');
}

// 4) 广告组合命中封禁，正常聊天不误伤
{
  assert.ok(matchAd('代 | shou dai | 付 24H在线 | 不间断运营 随时响应，稳定服务'));
  assert.ok(matchAd('大成代收代付 | 日量200万+ | 5000+客户的选择'));
  assert.equal(matchAd('我想咨询一下，价格多少'), null);
  assert.equal(matchAd('我们公司稳定运营很多年了'), null, 'single family not ad');
  const { env, calls, store } = makeEnv();
  store.set(`verified:${VISITOR}`, '1');
  await handleUpdate(env, msg(VISITOR, '代收代付，日量200万，稳定运营随时响应', 11));
  assert.equal(store.get(`banned:${VISITOR}`), '1');
  assert.equal(sendsTo(calls, ADMIN).length, 0, 'ad not forwarded');
  console.log('ad detection ok');
}

// 5+6) 新访客观察扣留链接/转发；链接类型扩展
{
  assert.equal(matchLinkContact('看 example.com 好'), '链接');
  assert.equal(matchLinkContact('https://wa.me/123'), 'WhatsApp链接');
  assert.equal(matchLinkContact('bit.ly/abc'), '短链');
  assert.equal(matchLinkContact('1.2.3.4:8080'), '裸IP');
  assert.equal(matchLinkContact('电话 13800138000'), '电话');
  assert.equal(matchLinkContact('微信: abcdef123'), '微信号');
  assert.equal(matchBlocked('telegram.dog/abc', ''), '群组链接');
  const { env, calls, store } = makeEnv();
  store.set(`verified:${VISITOR}`, '1');
  store.set(`visitor:${VISITOR}`, JSON.stringify({ firstAt: Date.now(), count: 0 }));
  await handleUpdate(env, msg(VISITOR, '看这个 example.com', 12));
  assert.ok(store.has(`banned:${VISITOR}`), 'new visitor link banned');
  assert.equal(sendsTo(calls, VISITOR).filter((c) => c.body.text === '收到').length, 0, 'no auto-reply when held');
  calls.length = 0;
  await handleUpdate(env, {
    message: {
      message_id: 13, from: { id: VISITOR, first_name: 'T' }, chat: { id: VISITOR, type: 'private' },
      text: '转发内容', forward_origin: { type: 'channel', chat: { title: '新闻' } },
    },
  });
  assert.ok(store.has(`banned:${VISITOR}`), 'forwarded banned in observation');
  console.log('new visitor observation ok');
}

// 7) 抗混淆 + 昵称/按钮匹配面
{
  assert.equal(matchBlocked('廣告來了', '广告'), '广告', 'traditional');
  assert.equal(matchBlocked('购💰买', '购买'), '购买', 'emoji split');
  assert.equal(matchBlocked('广​告', '广告'), '广告', 'zero width');
  assert.equal(matchBlocked('ＴＲＸ', 'trx'), 'trx', 'fullwidth');
  const { env, store } = makeEnv();
  store.set(`verified:${VISITOR}`, '1');
  const m = msg(VISITOR, '你好', 14);
  m.message.from.first_name = '广告小王';
  await handleUpdate(env, m);
  assert.equal(store.get(`banned:${VISITOR}`), '1', 'nickname hit bans');
  console.log('obfuscation ok');
}

// 8) edited_message 守卫
{
  const { env, calls, store } = makeEnv();
  store.set(`verified:${VISITOR}`, '1');
  await handleUpdate(env, {
    edited_message: { message_id: 15, from: { id: VISITOR, first_name: 'T' }, chat: { id: VISITOR, type: 'private' }, text: '改成广告了' },
  });
  assert.equal(store.get(`banned:${VISITOR}`), '1');
  assert.ok(sendsTo(calls, ADMIN).some((c) => /编辑消息触发拦截/.test(c.body.text)), 'admin alerted');
  console.log('edited guard ok');
}

// 9) 频率限制 3/5秒
{
  const { env, calls, store } = makeEnv({ autoReplyEnabled: false });
  store.set(`verified:${VISITOR}`, '1');
  for (let i = 0; i < 4; i++) await handleUpdate(env, msg(VISITOR, `消息${i}`, 100 + i));
  assert.equal(sendsTo(calls, ADMIN).length, 3, '4th dropped');
  console.log('rate limit ok');
}

// 10+11) /START@bot 识别、未知命令丢弃、管理员命令
{
  const { env, calls, store } = makeEnv();
  await handleUpdate(env, msg(VISITOR, '/START@bot_one'));
  assert.equal(challenges(calls).length, 1, '/START@bot_one recognized');
  assert.ok(!store.has(`banned:${VISITOR}`), 'not banned by @ rule');
  calls.length = 0;
  await handleUpdate(env, msg(VISITOR, '/help'));
  await handleUpdate(env, msg(VISITOR, '/start@other_bot'));
  assert.ok(store.has(`banned:${VISITOR}`), 'visitor non-start command banned'); store.delete(`banned:${VISITOR}`);
  // 管理员未知命令不转发
  store.set('dm:last', JSON.stringify({ uid: String(VISITOR), tag: '1' }));
  store.set(`lastact:${VISITOR}`, String(Date.now()));
  calls.length = 0;
  await handleUpdate(env, msg(ADMIN, '/panel', 21));
  assert.equal(sendsTo(calls, VISITOR).length, 0, 'admin unknown command not sent to visitor');
  assert.ok(sendsTo(calls, ADMIN).some((c) => /未知命令/.test(c.body.text)));
  // 管理员 /ban 引用 + /unban 带 ID
  store.set('fwd:555', JSON.stringify({ uid: String(VISITOR), tag: '1' }));
  const banMsg = msg(ADMIN, '/ban', 22, { reply_to_message: { message_id: 555, text: 'x' } });
  await handleUpdate(env, banMsg);
  assert.equal(store.get(`banned:${VISITOR}`), '1', 'admin /ban by quote');
  await handleUpdate(env, msg(ADMIN, `/unban ${VISITOR}`, 23));
  assert.ok(!store.has(`banned:${VISITOR}`), 'admin /unban by id');
  console.log('commands ok');
}

// 12) /setup2 鉴权 + 清菜单 + edited_message
{
  const { env, calls } = makeEnv();
  env.BOT_TOKEN2 = 'tok2'; env.BOT_USERNAME2 = 'bot_two';
  const ctx = { waitUntil: () => {} };
  let res = await worker.fetch(new Request('https://example.workers.dev/setup2'), env, ctx);
  assert.equal(res.status, 403, 'setup2 without secret rejected');
  res = await worker.fetch(new Request('https://example.workers.dev/setup2?secret=s3cret'), env, ctx);
  assert.equal(res.status, 200);
  const hook = calls.find((c) => c.method === 'setWebhook');
  assert.ok(hook.body.allowed_updates.includes('edited_message'));
  assert.ok(calls.some((c) => c.method === 'deleteMyCommands' && c.url.includes('/bottok2/')), 'bot2 commands cleared');
  console.log('setup2 auth ok');
}

// 13) 永久信任
{
  const { env, calls, store } = makeEnv();
  store.set(`trusted:${VISITOR}`, '1');
  await handleUpdate(env, msg(VISITOR, '你好', 31));
  assert.equal(sendsTo(calls, ADMIN).length, 1, 'trusted forwarded without verification');
  assert.ok(!store.has(`verified:${VISITOR}`), 'trusted not overwritten by verified');
  assert.equal(store.get(`trusted:${VISITOR}`), '1');
  console.log('trusted ok');
}

// 15+18) 转发失败不自动回复；成功时自动回复引用原消息
{
  const { env, calls, store, flags } = makeEnv();
  store.set(`verified:${VISITOR}`, '1');
  flags.failAdminSend = true;
  await handleUpdate(env, msg(VISITOR, '你好', 41));
  assert.equal(sendsTo(calls, VISITOR).filter((c) => c.body.text === '收到').length, 0, 'no auto-reply on forward failure');
  assert.ok(sendsTo(calls, ADMIN).length >= 2, 'failure warning attempted');
  flags.failAdminSend = false;
  calls.length = 0;
  await handleUpdate(env, msg(VISITOR, '再来', 42));
  const auto = sendsTo(calls, VISITOR).find((c) => c.body.text === '收到');
  assert.equal(auto.body.reply_to_message_id, 42, 'auto-reply quotes visitor message');
  console.log('forward failure + auto-reply quote ok');
}

// 16) 管理员回复失败反馈
{
  const { env, calls, store, flags } = makeEnv();
  store.set('dm:last', JSON.stringify({ uid: String(VISITOR), tag: '1' }));
  store.set(`lastact:${VISITOR}`, String(Date.now()));
  flags.failCopy = true;
  await handleUpdate(env, msg(ADMIN, '回复', 51));
  assert.ok(sendsTo(calls, ADMIN).some((c) => /发送失败/.test(c.body.text)), 'admin told reply failed');
  console.log('admin reply failure ok');
}

// 17) 批量删除、数字校验、欢迎图失败兜底
{
  const { env, calls, store, flags } = makeEnv();
  store.set(`adm_input:${ADMIN}`, JSON.stringify({ action: 'delkw', panelMsgId: 901 }));
  await handleUpdate(env, msg(ADMIN, '广告、推广', 61));
  assert.equal(JSON.parse(store.get('config:panel')).pmBot.blockedKeywords, '购买', 'batch delete');
  store.set(`adm_input:${ADMIN}`, JSON.stringify({ action: 'vtimeout', panelMsgId: 901 }));
  calls.length = 0;
  await handleUpdate(env, msg(ADMIN, 'abc', 62));
  assert.ok(calls.some((c) => /请输入有效数字/.test(c.body.caption || '')), 'invalid number prompted');
  assert.notEqual(JSON.parse(store.get('config:panel')).pmBot.verifyTimeoutMinutes, 'abc');
  flags.failPhoto = true;
  calls.length = 0;
  await handleUpdate(env, msg(VISITOR, '/start', 63));
  assert.equal(sendsTo(calls, VISITOR).filter((c) => c.body.text === '欢迎语文本').length, 1, 'welcome text fallback once');
  console.log('batch delete/number/welcome fallback ok');
}



// 自查修复：纯字母不被昵称稀释、下划线命令、全角@、空格链接、夹汉字不误伤
{
  const { env, store } = makeEnv();
  store.set(`verified:${VISITOR}`, '1');
  await handleUpdate(env, msg(VISITOR, 'hello', 70));
  assert.equal(store.get(`banned:${VISITOR}`), '1', 'pure letters banned despite nickname');
  const e2 = makeEnv();
  await handleUpdate(e2.env, msg(VISITOR, '/help_me', 71));
  assert.equal(e2.store.get(`banned:${VISITOR}`), '1', 'underscore command banned');
  assert.equal(matchBlocked('＠someuser', ''), '@用户名', 'fullwidth @');
  assert.equal(matchBlocked('@ someuser', ''), '@用户名', 'spaced @');
  assert.equal(matchBlocked('t . me / abc', ''), '群组链接', 'spaced t.me');
  assert.equal(matchBlocked('广阔天空告诉你', '广告'), null, 'CJK gap not false positive');
  assert.equal(matchBlocked('广abc告', '广告'), '广告', 'letter gap still hits');
  assert.equal(matchBlocked('代shou付', '代付'), '代付', 'pinyin gap hits');
  assert.equal(matchBlocked('去茶馆喝茶', ''), null, 'benign word not banned');
  assert.ok(matchBlocked('seqing', ''), 'pinyin porn banned');
  console.log('self-audit filter ok');
}

// 自查修复：过期挑战不能抢答；无 D1 定时任务封超时+删消息
{
  const { env, calls, store } = makeEnv();
  await handleUpdate(env, msg(VISITOR, '/start', 72));
  const chalKey = [...store.keys()].find((k) => k.startsWith('chal:'));
  const dbId = chalKey.slice(5);
  const state = JSON.parse(store.get(chalKey));
  state.expiresAt = Date.now() - 1000;
  store.set(chalKey, JSON.stringify(state));
  const idx = JSON.parse(store.get('chalindex'));
  idx[0].expiresAt = Date.now() - 1000;
  store.set('chalindex', JSON.stringify(idx));
  store.set('delindex', JSON.stringify([{ chatId: String(VISITOR), msgId: 555, at: Date.now() - 1, tag: '1' }]));
  const rightIdx = state.options.indexOf(state.answer);
  await handleUpdate(env, { callback_query: { id: 'cx', from: { id: VISITOR }, message: { message_id: 901, chat: { id: VISITOR, type: 'private' } }, data: `v:${dbId}:${rightIdx}` } });
  assert.ok(!store.has(`verified:${VISITOR}`), 'expired challenge cannot pass');
  calls.length = 0;
  await handleScheduled(env);
  assert.equal(store.get(`banned:${VISITOR}`), '1', 'KV scheduled timeout ban');
  assert.ok(calls.some((c) => c.method === 'deleteMessage' && c.body.message_id === 555), 'KV scheduled delete');
  console.log('self-audit scheduled ok');
}

// 自查修复：cancelinput 只 answer 一次；非法 mode 不保存；pending 类型不对不消费
{
  const { env, calls, store } = makeEnv();
  store.set(`adm_input:${ADMIN}`, JSON.stringify({ action: 'welcome', panelMsgId: 901 }));
  await handleUpdate(env, { callback_query: { id: 'cc', from: { id: ADMIN }, message: { message_id: 901, chat: { id: ADMIN, type: 'private' } }, data: 'adm:cancelinput' } });
  assert.equal(calls.filter((c) => c.method === 'answerCallbackQuery').length, 1, 'cancel answers once');
  calls.length = 0;
  await handleUpdate(env, { callback_query: { id: 'cm', from: { id: ADMIN }, message: { message_id: 901, chat: { id: ADMIN, type: 'private' } }, data: 'adm:mode:<b>x</b>' } });
  assert.equal(JSON.parse(store.get('config:panel')).pmBot.verificationMode, 'quiz', 'invalid mode not saved');
  store.set(`adm_input:${ADMIN}`, JSON.stringify({ action: 'welcome', panelMsgId: 901 }));
  await handleUpdate(env, { message: { message_id: 73, from: { id: ADMIN, first_name: 'A' }, chat: { id: ADMIN, type: 'private' }, sticker: { file_id: 'st1' } } });
  assert.ok(store.has(`adm_input:${ADMIN}`), 'pending kept on wrong type');
  assert.equal(JSON.parse(store.get('config:panel')).pmBot.welcomeText, '欢迎语文本', 'welcome not blanked');
  console.log('self-audit panel ok');
}

// 自查修复：编辑成命令封禁；webhook 无 secret 拒绝；长转发截断
{
  const { env, store } = makeEnv();
  store.set(`verified:${VISITOR}`, '1');
  await handleUpdate(env, { edited_message: { message_id: 74, from: { id: VISITOR, first_name: 'T' }, chat: { id: VISITOR, type: 'private' }, text: '/help' } });
  assert.equal(store.get(`banned:${VISITOR}`), '1', 'edited to command banned');
  const res = await worker.fetch(new Request('https://example.workers.dev/webhook', { method: 'POST', body: '{}' }), { ...env, WEBHOOK_SECRET: '' }, { waitUntil() {} });
  assert.equal(res.status, 403, 'webhook without secret rejected');
  const e2 = makeEnv();
  e2.store.set(`verified:${VISITOR}`, '1');
  await handleUpdate(e2.env, msg(VISITOR, '你'.repeat(4000), 75));
  const fwd = sendsTo(e2.calls, ADMIN)[0];
  assert.ok(fwd && fwd.body.text.length <= 4096, 'long forward truncated');
  console.log('self-audit misc ok');
}

// 2026-12-30 自检修复：链接后缀/外国号码/说明命令/逐字空格@、纯字母昵称、
// 旧挑战误封、白名单越界页、伪造表头、KV TTL 小数、黑名单播种分页
{
  assert.equal(matchLinkContact('看 https://example.museum/x'), '链接', 'scheme any TLD');
  assert.equal(matchLinkContact('看 www.example.museum'), '链接', 'www any TLD');
  assert.equal(matchLinkContact('John +1 415-555-0132'), '电话', 'foreign contact number');
  assert.equal(matchBlocked('@ u s e r n a m e', ''), '@用户名', 'per-char spaced @');
  assert.equal(matchBlocked('John', '', { checkPure: false }), null, 'pure nickname not body');
  // 无正文图片 + 纯字母昵称不误封（已验证访客转发）
  const e1 = makeEnv(); e1.store.set(`verified:${VISITOR}`, '1');
  await handleUpdate(e1.env, { message: { message_id: 80, from: { id: VISITOR, first_name: 'John' }, chat: { id: VISITOR, type: 'private' }, photo: [{ file_id: 'p1' }] } });
  assert.ok(!e1.store.has(`banned:${VISITOR}`), 'photo with letter nickname not banned');
  // 图片说明命令封禁
  const e2 = makeEnv(); e2.store.set(`verified:${VISITOR}`, '1');
  await handleUpdate(e2.env, { message: { message_id: 81, from: { id: VISITOR, first_name: 'T' }, chat: { id: VISITOR, type: 'private' }, photo: [{ file_id: 'p1' }], caption: '/help' } });
  assert.equal(e2.store.get(`banned:${VISITOR}`), '1', 'caption command banned');
  // 外国号码联系卡封禁
  const e3 = makeEnv(); e3.store.set(`verified:${VISITOR}`, '1');
  await handleUpdate(e3.env, { message: { message_id: 82, from: { id: VISITOR, first_name: 'T' }, chat: { id: VISITOR, type: 'private' }, contact: { phone_number: '+44 20 7946 0958', first_name: 'John' } } });
  assert.equal(e3.store.get(`banned:${VISITOR}`), '1', 'foreign contact card banned');
  console.log('audit1230 filter ok');
}
{
  // 旧挑战已过期：再发消息按超时封禁（2026-12-31 改，防换题绕过）；已信任/已解封不误封
  const { env, store } = makeEnv();
  await handleUpdate(env, msg(VISITOR, '/start', 83));
  const oldKey = [...store.keys()].find((k) => k.startsWith('chal:'));
  const oldState = JSON.parse(store.get(oldKey)); oldState.expiresAt = Date.now() - 1000;
  store.set(oldKey, JSON.stringify(oldState));
  const idx = JSON.parse(store.get('chalindex')); idx[0].expiresAt = Date.now() - 1000;
  store.set('chalindex', JSON.stringify(idx));
  await handleUpdate(env, msg(VISITOR, '在吗', 84)); // 已超时：直接封禁，不能换新题绕过
  assert.ok(!store.has(oldKey), 'old challenge cleared');
  assert.equal(store.get(`banned:${VISITOR}`), '1', 'expired challenge message -> timeout ban');
  // 已信任/已解封：旧挑战定时不封
  for (const mode of ['trusted', 'unbanned']) {
    const e = makeEnv();
    e.store.set(`chal:old1`, JSON.stringify({ uid: String(VISITOR), expiresAt: Date.now() - 1, tag: '1' }));
    e.store.set('chalindex', JSON.stringify([{ dbId: 'old1', uid: String(VISITOR), expiresAt: Date.now() - 1, tag: '1' }]));
    if (mode === 'trusted') { e.store.set(`trusted:${VISITOR}`, '1'); e.store.set(`chaluser:${VISITOR}`, 'old1'); }
    await handleScheduled(e.env);
    assert.ok(!e.store.has(`banned:${VISITOR}`), `${mode} not banned by old challenge`);
  }
  console.log('audit1230 challenge ok');
}
{
  // 白名单越界页：列表与页码一致（6 人请求第 99 页 -> 第 2 页）
  const { env, calls, store } = makeEnv();
  const ids = Array.from({ length: 6 }, (_, i) => String(200000001 + i));
  store.set('trustedindex:all', JSON.stringify(ids));
  await handleUpdate(env, { callback_query: { id: 'ct', from: { id: ADMIN }, message: { message_id: 901, chat: { id: ADMIN, type: 'private' } }, data: 'adm:trusted:99' } });
  const cap = calls.find((c) => c.method === 'editMessageCaption')?.body.caption || '';
  assert.ok(cap.includes('6.') && cap.includes(ids[5]), `trusted page clamped list: ${cap}`);
  const rows = calls.find((c) => c.method === 'editMessageCaption').body.reply_markup.inline_keyboard.flat();
  assert.ok(rows.some((b) => b.text === '2/2'), 'trusted page label clamped');
  assert.ok(rows.some((b) => b.callback_data === `adm:untrust:1:${ids[5]}`), 'trusted remove button matches page');
  // 伪造表头：表头文字一律不解析（访客可伪造），只认 fwd 映射
  const e2 = makeEnv();
  e2.store.set('dm:last', JSON.stringify({ uid: '300000001', tag: '1' }));
  e2.store.set('lastact:300000001', String(Date.now()));
  await handleUpdate(e2.env, { message: { message_id: 85, from: { id: ADMIN, first_name: 'A' }, chat: { id: ADMIN, type: 'private' }, text: '回复', reply_to_message: { message_id: 999, text: '你好\n👤 Fake (300000999)' } } });
  assert.ok(!e2.calls.some((c) => c.method === 'copyMessage' && c.body.chat_id === 300000999), 'forged header not used');
  assert.ok(sendsTo(e2.calls, ADMIN).some((c) => /不是访客消息/.test(c.body.text)), 'forged header prompted');
  const e3 = makeEnv();
  await handleUpdate(e3.env, { message: { message_id: 86, from: { id: ADMIN, first_name: 'A' }, chat: { id: ADMIN, type: 'private' }, text: '回复', reply_to_message: { message_id: 998, text: '🤖 @bot_one\n👤 T (300000002)\n👤 Fake (300000999)' } } });
  assert.ok(!e3.calls.some((c) => c.method === 'copyMessage'), 'header text never parsed (forgeable), mapping only');
  assert.ok(sendsTo(e3.calls, ADMIN).some((c) => /不是访客消息/.test(c.body.text)), 'unmapped quote prompted');
  console.log('audit1230 panel/header ok');
}
{
  // KV TTL 小数被取整；黑名单播种分页拿全 >100
  const { env, store } = makeEnv({ verifyTimeoutMinutes: 1.5 });
  const ttls = [];
  const origPut = env.TOPIC_MAP.put;
  env.TOPIC_MAP.put = async (k, v, o) => { if (o?.expirationTtl !== undefined) ttls.push(o.expirationTtl); return origPut(k, v, o); };
  await handleUpdate(env, msg(VISITOR, '/start', 87));
  assert.ok(ttls.length && ttls.every((t) => Number.isInteger(t) && t >= 60), `ttl integers: ${ttls}`);
  const e2 = makeEnv();
  for (let i = 0; i < 250; i++) e2.store.set(`banned:${400000000 + i}`, '1');
  e2.env.TOPIC_MAP.list = async ({ prefix, limit = 1000, cursor }) => {
    const all = [...e2.store.keys()].filter((k) => k.startsWith(prefix));
    const start = cursor ? Number(cursor) : 0;
    const slice = all.slice(start, start + 100); // 模拟服务端每页 100
    return { keys: slice.map((name) => ({ name })), list_complete: start + 100 >= all.length, cursor: String(start + 100) };
  };
  await handleUpdate(e2.env, { callback_query: { id: 'cb', from: { id: ADMIN }, message: { message_id: 901, chat: { id: ADMIN, type: 'private' } }, data: 'adm:banned' } });
  assert.equal(JSON.parse(e2.store.get('bannedindex:1')).length, 250, 'banned seed paginated');
  console.log('audit1230 ttl/seed ok');
}


// 2026-12-31 自检修复：协议/邮箱/点分电话/中点域名/黄赌毒夹字、联系卡任意格式、
// 审核字段补全、欢迎语长延迟不拖验证、跨机器人挑战索引、屏蔽池候选按消息、
// fwd 撞号、滑动限流、白名单播种、面板编辑失败兜底、子二投票转发
{
  assert.equal(matchLinkContact('tg://resolve?domain=spamchannel'), '群组链接', 'tg resolve link');
  assert.equal(matchBlocked('tg://resolve?domain=spamchannel', ''), '群组链接');
  assert.equal(matchLinkContact('联系 a@b.co'), '邮箱', 'short email');
  assert.equal(matchLinkContact('电话 138.0013.8000'), '电话', 'dotted phone');
  assert.equal(matchLinkContact('spam.bet'), '链接', 'bet TLD');
  assert.equal(matchLinkContact('spam.co'), '链接', 'co TLD');
  assert.equal(matchBlocked('t·me/spam', ''), '群组链接', 'middle dot t.me');
  assert.equal(matchLinkContact('example·com'), '链接', 'middle dot domain');
  assert.equal(matchLinkContact('qq 1 2 3 4 5 6'), 'QQ号', 'spaced qq');
  assert.ok(matchAd('色a情'), 'porn interposed letter');
  assert.ok(matchAd('赌1博'), 'gambling interposed digit');
  assert.equal(matchAd('今天天气不错'), null, 'benign not ad');
  assert.ok(messageText({ contact: { first_name: 'A', vcard: 'URL:https://spam.example' } }).includes('spam.example'), 'vcard audited');
  assert.ok(messageText({ poll: { question: 'q', options: [], explanation: '广告词' } }).includes('广告词'), 'poll explanation audited');
  assert.ok(messageText({ text: '点我', entities: [{ type: 'text_mention', user: { username: 'spamchannel' } }] }).includes('@spamchannel'), 'text_mention audited');
  assert.ok(messageText({ checklist: { title: '清单', tasks: [{ text: '广告任务' }] } }).includes('广告任务'), 'checklist audited');
  // 外国号码无 + 号联系卡也封
  const e1 = makeEnv(); e1.store.set(`verified:${VISITOR}`, '1');
  await handleUpdate(e1.env, { message: { message_id: 90, from: { id: VISITOR, first_name: 'T' }, chat: { id: VISITOR, type: 'private' }, contact: { phone_number: '447911123456', first_name: 'John' } } });
  assert.equal(e1.store.get(`banned:${VISITOR}`), '1', 'contact card any format banned');
  console.log('audit1231 filter ok');
}
{
  // 欢迎图失败 + 欢迎语 60 秒删除：验证题立即发，不被 sleep 拖住；删除走定时索引
  const { env, calls, store, flags } = makeEnv({ verifyPassedDeleteSec: 60 });
  flags.failPhoto = true;
  const t0 = Date.now();
  await handleUpdate(env, msg(VISITOR, '/start', 91));
  assert.ok(Date.now() - t0 < 10000, 'welcome long delete does not block challenge');
  assert.equal(challenges(calls).length, 1, 'challenge sent immediately');
  assert.ok(JSON.parse(store.get('delindex') || '[]').length >= 1, 'welcome delete scheduled');
  console.log('audit1231 welcome ok');
}
{
  // 双机器人：同一人在子一答对验证，不能删掉子二挑战的定时索引
  const { env, store } = makeEnv();
  env.BOT_TOKEN2 = 'tok2'; env.BOT_USERNAME2 = 'bot_two';
  store.set('config:panel:1', store.get('config:panel'));
  store.set('config:panel:2', store.get('config:panel'));
  const env1 = { ...env, BOT_TAG: '1', BOT_TOKEN1: 'tok1' };
  await handleUpdate(env1, msg(VISITOR, '/start', 92));
  const chalKey = [...store.keys()].find((k) => k.startsWith('chal:'));
  const dbId = chalKey.slice(5);
  const state = JSON.parse(store.get(chalKey));
  store.set('chalindex', JSON.stringify([
    { dbId, uid: String(VISITOR), expiresAt: state.expiresAt, tag: '1' },
    { dbId: '2:otherchal', uid: String(VISITOR), expiresAt: state.expiresAt, tag: '2' },
  ]));
  const rightIdx = state.options.indexOf(state.answer);
  await handleUpdate(env1, { callback_query: { id: 'c9', from: { id: VISITOR }, message: { message_id: 901, chat: { id: VISITOR, type: 'private' } }, data: `v:${dbId}:${rightIdx}` } });
  const idx = JSON.parse(store.get('chalindex'));
  assert.deepEqual(idx.map((x) => x.dbId), ['2:otherchal'], 'other bot challenge index kept');
  console.log('audit1231 cross-bot challenge ok');
}
{
  // 屏蔽池候选按转发消息记：访客后发正常话，点第一条按钮仍加第一条文案
  const { env, calls, store } = makeEnv({ autoReplyEnabled: false });
  store.set(`verified:${VISITOR}`, '1');
  await handleUpdate(env, msg(VISITOR, '第一条文案甲', 93));
  const fwdKey = [...store.keys()].find((k) => k.startsWith('fwd:'));
  const fwdId = Number(fwdKey.split(':').pop());
  store.delete(`msgrate:${VISITOR}`);
  await handleUpdate(env, msg(VISITOR, '第二条正常话', 94));
  await handleUpdate(env, { callback_query: { id: 'cb9', from: { id: ADMIN }, message: { message_id: fwdId, chat: { id: ADMIN, type: 'private' } }, data: `adm:block:1:${VISITOR}` } });
  const kw = JSON.parse(store.get('config:panel')).pmBot.blockedKeywords;
  assert.ok(kw.includes('第一条文案甲'), `block candidate per message: ${kw}`);
  assert.ok(!kw.includes('第二条正常话'), 'later message not added to pool');
  assert.equal(store.get(`banned:${VISITOR}`), '1');
  console.log('audit1231 blockcand ok');
}
{
  // fwd 映射带投递 tag：子二聊天引用同号消息不误发；滑动窗口限流；白名单播种
  const { env, calls, store } = makeEnv();
  env.BOT_TOKEN2 = 'tok2'; env.BOT_USERNAME2 = 'bot_two';
  store.set('config:panel:1', store.get('config:panel'));
  store.set('config:panel:2', store.get('config:panel'));
  store.set('fwd:1:777', JSON.stringify({ uid: String(VISITOR), tag: '1' }));
  store.set('adm_selected_bot:' + ADMIN, '1');
  await handleUpdate({ ...env, BOT_TAG: '2', BOT_TOKEN: 'tok2', BOT_TOKEN1: 'tok1' },
    { message: { message_id: 95, from: { id: ADMIN, first_name: 'A' }, chat: { id: ADMIN, type: 'private' }, text: '回复', reply_to_message: { message_id: 777, text: '面板' } } });
  assert.ok(!calls.some((c) => c.method === 'copyMessage' && c.body.chat_id === VISITOR), 'bot2 quote same msg id not misrouted');
  assert.ok(sendsTo(calls, ADMIN).some((c) => /不是访客消息/.test(c.body.text)), 'bot2 quote prompted');
  // 滑动窗口：窗口内已有 3 条时间戳，第 4 条丢弃
  const e2 = makeEnv({ autoReplyEnabled: false });
  e2.store.set(`verified:${VISITOR}`, '1');
  const now = Date.now();
  e2.store.set(`msgrate:${VISITOR}`, JSON.stringify({ stamps: [now - 4000, now - 3000, now - 2000] }));
  await handleUpdate(e2.env, msg(VISITOR, '你好呀', 96));
  assert.equal(sendsTo(e2.calls, ADMIN).length, 0, 'sliding window 4th dropped');
  // 白名单索引缺失时封禁不抹旧白名单
  const e3 = makeEnv();
  e3.store.set('trusted:300000777', '1');
  e3.store.set(`verified:${VISITOR}`, '1');
  await handleUpdate(e3.env, msg(VISITOR, '广告来了', 97));
  assert.equal(e3.store.get(`banned:${VISITOR}`), '1');
  assert.ok(JSON.parse(e3.store.get('trustedindex:all')).includes('300000777'), 'trusted index seeded on ban');
  console.log('audit1231 routing/rate/trusted ok');
}
{
  // 面板编辑失败发新面板；子二投票转发到子一
  const { env, calls, store } = makeEnv();
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url, opts) => {
    const method = String(url).split('/').pop();
    if (method.startsWith('editMessage')) {
      calls.push({ url: String(url), method, body: JSON.parse(opts.body) });
      return { status: 200, json: async () => ({ ok: false, description: 'message to edit not found' }) };
    }
    return origFetch(url, opts);
  };
  await handleUpdate(env, { callback_query: { id: 'cp9', from: { id: ADMIN }, message: { message_id: 901, chat: { id: ADMIN, type: 'private' } }, data: 'adm:keywords' } });
  globalThis.fetch = origFetch;
  assert.ok(sendsTo(calls, ADMIN).some((c) => /屏蔽词/.test(c.body.text || '')), 'panel fallback sends new panel');
  const e2 = makeEnv({ autoReplyEnabled: false });
  e2.env.BOT_TOKEN2 = 'tok2'; e2.env.BOT_USERNAME2 = 'bot_two';
  e2.store.set('config:panel:2', e2.store.get('config:panel'));
  e2.store.set(`verified:2:${VISITOR}`, '1');
  await handleUpdate({ ...e2.env, BOT_TAG: '2', BOT_TOKEN: 'tok2', BOT_TOKEN1: 'tok1' },
    { message: { message_id: 98, from: { id: VISITOR, first_name: 'T' }, chat: { id: VISITOR, type: 'private' }, poll: { question: '选哪个', options: [{ text: '甲' }, { text: '乙' }], is_anonymous: true, type: 'regular' } } });
  const poll = e2.calls.find((c) => c.method === 'sendPoll');
  assert.ok(poll && poll.body.chat_id === ADMIN && poll.url.includes('/bottok1/'), 'bot2 poll relayed to admin via bot1');
  console.log('audit1231 panel/poll ok');
}

// ---- audit 2027-01-01 ----
{
  // 过滤绕过：繁体黄赌毒/同形字/声调拼音/括号点/逗号点/空格邮箱/裸 t.me/点分隔 @/QQ 点分/微信数字号/钱包
  assert.equal(matchBlocked('黃片', ''), '黄片', 'traditional huangpian');
  assert.equal(matchBlocked('賭博', ''), '赌博', 'traditional dubo');
  assert.equal(matchBlocked('guǎnggào', '广告'), '广告', 'tone pinyin');
  assert.equal(matchBlocked('guаnggao', '广告'), '广告', 'cyrillic homoglyph');
  assert.equal(matchBlocked('广©告', '广告'), '广告', 'symbol interposed');
  assert.equal(matchBlocked('t[.]me/abc', ''), '群组链接', 'bracket dot t.me');
  assert.equal(matchBlocked('t.me', ''), '群组链接', 'bare t.me');
  assert.equal(matchBlocked('@ab.cd', ''), '@用户名', 'dot separated handle');
  assert.equal(matchLinkContact('example(.)com'), '链接', 'paren dot domain');
  assert.equal(matchLinkContact('example,com'), '链接', 'comma dot domain');
  assert.equal(matchLinkContact('name @ gmail . com'), '邮箱', 'spaced email');
  assert.equal(matchLinkContact('QQ:1.2.3.4.5.6'), '裸IP', 'dotted qq digits');
  assert.equal(matchLinkContact('扣扣123456'), 'QQ号', 'koukou qq');
  assert.equal(matchLinkContact('微信123456'), '微信号', 'wechat numeric id');
  assert.equal(matchLinkContact('加v: abc12345'), '微信号', 'jia v wechat');
  assert.equal(matchLinkContact('example.abc/path'), '链接', 'unknown suffix with path');
  assert.ok(messageText({ text: 'hi', via_bot: { username: 'gifbot' } }).includes('@gifbot'), 'via_bot audited');
  assert.ok(messageText({ text: 'hi', reply_markup: { inline_keyboard: [[{ text: '开', web_app: { url: 'https://example.com/app' } }]] } }).includes('example.com'), 'web_app url audited');
  assert.equal(matchBlocked('你好呀，今天天气不错', '广告'), null, 'normal chat ok');
  assert.equal(matchBlocked('hello, world', '广告'), null, 'english comma ok');
  console.log('audit0101 filter ok');
}
{
  // 改机器人简介：文字简介要保存（旧版少 break 掉进数字校验保存不了）
  const { env, calls, store } = makeEnv();
  store.set(`adm_input:${ADMIN}`, JSON.stringify({ action: 'botdesc', panelMsgId: 901 }));
  await handleUpdate(env, msg(ADMIN, '新的简介文字', 201));
  assert.equal(JSON.parse(store.get('config:panel')).pmBot.botDescriptionText, '新的简介文字', 'botdesc saved');
  assert.ok(calls.some((c) => c.method === 'setMyDescription'), 'botdesc applied');
  console.log('audit0101 botdesc ok');
}
{
  // 面板导航清悬着的设置输入，管理员下一句正常回复访客
  const { env, calls, store } = makeEnv();
  store.set(`adm_input:${ADMIN}`, JSON.stringify({ action: 'welcome', panelMsgId: 901 }));
  store.set('dm:last', JSON.stringify({ uid: String(VISITOR), tag: '1' }));
  store.set(`lastact:${VISITOR}`, String(Date.now()));
  await handleUpdate(env, { callback_query: { id: 'ch1', from: { id: ADMIN }, message: { message_id: 901, chat: { id: ADMIN, type: 'private' } }, data: 'adm:home' } });
  assert.ok(!store.has(`adm_input:${ADMIN}`), 'pending cleared on navigation');
  calls.length = 0;
  await handleUpdate(env, msg(ADMIN, '你好呀', 202));
  assert.ok(calls.some((c) => c.method === 'copyMessage' && c.body.chat_id === VISITOR), 'admin reply not swallowed as setting');
  // 别的机器人的命令不转发给访客
  calls.length = 0;
  await handleUpdate(env, msg(ADMIN, '/start@other_bot', 203));
  assert.ok(!calls.some((c) => c.method === 'copyMessage'), 'other bot command not forwarded');
  console.log('audit0101 pending/otherbot ok');
}
{
  // 未验证发链接直接封；连发干净话后塞链接也不能靠限流绕过
  const e1 = makeEnv();
  await handleUpdate(e1.env, msg(VISITOR, '看 example.com 好', 211));
  assert.equal(e1.store.get(`banned:${VISITOR}`), '1', 'unverified link banned');
  assert.equal(challenges(e1.calls).length, 0, 'no challenge for link spammer');
  const e2 = makeEnv();
  e2.store.set(`verified:${VISITOR}`, '1');
  const now = Date.now();
  e2.store.set(`msgrate:${VISITOR}`, JSON.stringify({ stamps: [now - 3000, now - 2000, now - 1000] }));
  await handleUpdate(e2.env, msg(VISITOR, '看 example.com 好', 212));
  assert.equal(e2.store.get(`banned:${VISITOR}`), '1', 'link after rate limit still banned');
  // 昵称命中屏蔽词 /start 就封
  const e3 = makeEnv();
  await handleUpdate(e3.env, { message: { message_id: 213, from: { id: VISITOR, first_name: '广告人' }, chat: { id: VISITOR, type: 'private' }, text: '/start' } });
  assert.equal(e3.store.get(`banned:${VISITOR}`), '1', 'blocked nickname banned on start');
  console.log('audit0101 risky/name ok');
}
{
  // 黑名单里的人加白名单：先解封再信任
  const { env, store } = makeEnv();
  store.set(`banned:${VISITOR}`, '1');
  store.set('bannedindex:1', JSON.stringify([String(VISITOR)]));
  store.set(`adm_input:${ADMIN}`, JSON.stringify({ action: 'addtrust', panelMsgId: 901 }));
  await handleUpdate(env, msg(ADMIN, String(VISITOR), 221));
  assert.ok(!store.has(`banned:${VISITOR}`), 'trust unbans first');
  assert.equal(store.get(`trusted:${VISITOR}`), '1', 'trusted after unban');
  console.log('audit0101 trust-banned ok');
}
{
  // 配置读失败拒绝处理，不用空屏蔽池放行；保存也不冲掉真实配置
  const { env, calls, store } = makeEnv();
  const origGet = env.TOPIC_MAP.get;
  env.TOPIC_MAP.get = async (k, o) => { if (k === 'config:panel') throw new Error('kv down'); return origGet(k, o); };
  store.set(`verified:${VISITOR}`, '1');
  await handleUpdate(env, msg(VISITOR, '广告来了', 231));
  assert.equal(sendsTo(calls, ADMIN).length, 0, 'load error drops update');
  assert.ok(!store.has(`banned:${VISITOR}`), 'load error no half processing');
  const { saveConfig } = await import('../src/config.js');
  const before = store.get('config:panel');
  assert.equal(await saveConfig(env, { __loadError: true }, { blockedKeywords: '' }), null, 'save refused on load error');
  assert.equal(store.get('config:panel'), before, 'config not overwritten');
  console.log('audit0101 loaderror ok');
}
{
  // 面板图地址要签名，猜地址拿不到
  const { env, store } = makeEnv();
  env.WEBHOOK_SECRET = 'test-secret';
  store.set('panel_img:1', new Uint8Array([137, 80, 78, 71]).buffer);
  const ctx = { waitUntil() {} };
  const noSig = await worker.fetch(new Request('https://x.workers.dev/welcome-img?bot=1&kind=panel'), env, ctx);
  assert.equal(noSig.status, 403, 'panel image unsigned forbidden');
  const { panelImageSig } = await import('../src/config.js');
  const sig = await panelImageSig(env, '1');
  const withSig = await worker.fetch(new Request(`https://x.workers.dev/welcome-img?bot=1&kind=panel&s=${sig}`), env, ctx);
  assert.equal(withSig.status, 200, 'panel image signed ok');
  console.log('audit0101 panelimg sig ok');
}
{
  // 解封保留页码；欢迎语文字走定时删除不拖验证题；跨机器人回复位置
  const e1 = makeEnv();
  const ids = Array.from({ length: 11 }, (_, i) => String(200000001 + i));
  e1.store.set('bannedindex:1', JSON.stringify(ids));
  await handleUpdate(e1.env, { callback_query: { id: 'cu1', from: { id: ADMIN }, message: { message_id: 901, chat: { id: ADMIN, type: 'private' } }, data: `adm:unban:1:${ids[5]}` } });
  const cap = e1.calls.find((c) => c.method === 'editMessageCaption')?.body.caption || '';
  assert.ok(cap.includes('6.'), `unban keeps page: ${cap}`);
  const e2 = makeEnv({ welcomeImageUrl: '', verifyPassedDeleteSec: 5 });
  await handleUpdate(e2.env, msg(VISITOR, '/start', 241));
  assert.equal(challenges(e2.calls).length, 1, 'challenge after welcome text');
  assert.ok(JSON.parse(e2.store.get('delindex') || '[]').length >= 1, 'welcome text scheduled delete');
  const e3 = makeEnv();
  e3.env.BOT_TOKEN2 = 'tok2'; e3.env.BOT_USERNAME2 = 'bot_two';
  e3.store.set('config:panel:1', e3.store.get('config:panel'));
  e3.store.set('config:panel:2', e3.store.get('config:panel'));
  e3.store.set('dm:last', JSON.stringify({ uid: String(VISITOR), tag: '2' }));
  e3.store.set(`lastact:2:${VISITOR}`, String(Date.now()));
  await handleUpdate({ ...e3.env, BOT_TAG: '1', BOT_TOKEN: 'tok1', BOT_TOKEN1: 'tok1' },
    { message: { message_id: 242, from: { id: ADMIN, first_name: 'A' }, chat: { id: ADMIN, type: 'private' }, location: { latitude: 1.5, longitude: 2.5 } } });
  const loc = e3.calls.find((c) => c.method === 'sendLocation');
  assert.ok(loc && loc.body.chat_id === VISITOR && loc.url.includes('/bottok2/'), 'cross-bot location reply');
  console.log('audit0101 page/welcome/location ok');
}


{
  // audit0102 过滤：点号混淆/中文数字联系方式/混写拼音/leet，不误伤英文
  assert.equal(matchBlocked('t点me/abc', ''), '群组链接', 'dian t.me');
  assert.equal(matchLinkContact('example点com'), '链接', 'dian domain');
  assert.equal(matchLinkContact('example (dot) com'), '链接', 'paren dot word');
  assert.equal(matchLinkContact('name(at)gmail(dot)com'), '邮箱', 'paren at/dot email');
  assert.equal(matchLinkContact('一三八零零一三八零零零'), '电话', 'chinese numeral phone');
  assert.equal(matchLinkContact('扣扣一二三四五六七'), 'QQ号', 'chinese numeral qq');
  assert.equal(matchBlocked('广gao来了', '广告'), '广告', 'mixed char+pinyin');
  assert.equal(matchBlocked('guang告来了', '广告'), '广告', 'mixed pinyin+char');
  assert.equal(matchBlocked('色qing直播', ''), '色情', 'ad mixed pinyin');
  assert.equal(matchBlocked('赌bo网站', ''), '赌博', 'ad mixed pinyin 2');
  assert.equal(matchBlocked('s3qing', ''), '色情', 'leet pinyin');
  assert.equal(matchBlocked('gu4nggao', '广告'), '广告', 'leet blocked pinyin');
  assert.equal(matchBlocked('the damage is bad', '广告'), null, 'damage not dama');
  assert.equal(matchBlocked('may i ask you', '蚂蚁'), null, 'may i not mayi');
  assert.equal(matchBlocked('大market不错', ''), null, 'code-switch not dama');
  assert.equal(matchBlocked('下午3点meet你', ''), null, 'time dian ok');
  console.log('audit0102 filter ok');
}
{
  // audit0102 设置输入绑聊天：在别的聊天打字不被当设置吞，pending 保留
  const { env, calls, store } = makeEnv();
  store.set(`adm_input:${ADMIN}`, JSON.stringify({ action: 'welcome', panelMsgId: 901, chatId: 424242, arrivalTag: '1' }));
  store.set('dm:last', JSON.stringify({ uid: String(VISITOR), tag: '1' }));
  store.set(`lastact:${VISITOR}`, String(Date.now()));
  await handleUpdate(env, msg(ADMIN, '你好呀', 251));
  assert.ok(store.has(`adm_input:${ADMIN}`), 'pending kept for its own chat');
  assert.ok(calls.some((c) => c.method === 'copyMessage' && c.body.chat_id === VISITOR), 'other-chat typing replies visitor');
  assert.notEqual(JSON.parse(store.get('config:panel')).pmBot.welcomeText, '你好呀', 'setting not overwritten');
  console.log('audit0102 pending chat ok');
}
{
  // audit0102 加入屏蔽池：候选含逗号不拆词
  const { env, store } = makeEnv();
  store.set('blockcandmsg:777', JSON.stringify({ text: '你好，世界', tag: '1', uid: String(VISITOR), at: Date.now() }));
  await handleUpdate(env, { callback_query: { id: 'cb1', from: { id: ADMIN }, message: { message_id: 777, chat: { id: ADMIN, type: 'private' } }, data: `adm:block:1:${VISITOR}` } });
  const words = JSON.parse(store.get('config:panel')).pmBot.blockedKeywords;
  assert.ok(words.includes('你好 世界'), `candidate kept whole: ${words}`);
  assert.equal(store.get(`banned:${VISITOR}`), '1', 'block button bans');
  console.log('audit0102 blockcand ok');
}
{
  // audit0102 限流超限不写 KV；名单索引播种失败不写死
  const e1 = makeEnv();
  e1.store.set(`verified:${VISITOR}`, '1');
  const now = Date.now();
  const stamps = [now - 3000, now - 2000, now - 1000];
  e1.store.set(`msgrate:${VISITOR}`, JSON.stringify({ stamps }));
  await handleUpdate(e1.env, msg(VISITOR, '在吗在吗', 261));
  assert.deepEqual(JSON.parse(e1.store.get(`msgrate:${VISITOR}`)).stamps, stamps, 'over-limit no kv write');
  assert.equal(sendsTo(e1.calls, ADMIN).length, 0, 'over-limit dropped');
  const e2 = makeEnv();
  e2.env.TOPIC_MAP.list = async () => { throw new Error('list down'); };
  await handleUpdate(e2.env, msg(VISITOR, '广告来了', 262));
  assert.equal(e2.store.get(`banned:${VISITOR}`), '1', 'ban still recorded');
  assert.ok(!e2.store.has('bannedindex:1'), 'banned index not frozen on seed failure');
  assert.ok(!e2.store.has('trustedindex:all'), 'trusted index not frozen on seed failure');
  console.log('audit0102 rate/index ok');
}
{
  // audit0102 跨机器人清单转发文字版；配置类型兜底
  const { env, calls, store } = makeEnv();
  env.BOT_TOKEN2 = 'tok2'; env.BOT_USERNAME2 = 'bot_two';
  store.set('config:panel:1', store.get('config:panel'));
  store.set('config:panel:2', store.get('config:panel'));
  store.set(`verified:2:${VISITOR}`, '1');
  await handleUpdate({ ...env, BOT_TAG: '2', BOT_TOKEN: 'tok2', BOT_TOKEN1: 'tok1' },
    { message: { message_id: 271, from: { id: VISITOR, first_name: 'T' }, chat: { id: VISITOR, type: 'private' }, checklist: { title: '购物清单', tasks: [{ id: 1, text: '买菜' }] } } });
  assert.ok(sendsTo(calls, ADMIN).some((c) => c.body.text.includes('购物清单') && c.body.text.includes('买菜')), 'cross-bot checklist text forwarded');
  assert.ok(!sendsTo(calls, ADMIN).some((c) => c.body.text.includes('转发失败')), 'no forward failure for checklist');
  const { normalize } = await import('../src/config.js');
  const pm = normalize({ pmBot: { welcomeText: 123, botDescriptionText: 456, autoReplyEnabled: 'false' } });
  assert.equal(pm.welcomeText, '123', 'welcome coerced');
  assert.equal(pm.botDescriptionText.slice(0, 3), '456', 'description coerced');
  assert.equal(pm.autoReplyEnabled, false, 'autoreply string false');
  console.log('audit0102 checklist/config ok');
}

console.log('all fixes tests passed');
