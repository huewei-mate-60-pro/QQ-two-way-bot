// QQ 双向机器人 — Worker 入口
import { handleUpdate, handleScheduled } from './bot.js';
import { tg } from './telegram.js';
import { adminIds, loadConfig } from './config.js';

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.pathname === '/welcome-img' || url.pathname === '/welcome-img.jpg') {
      const tag = ['1', '2', 'selector'].includes(url.searchParams.get('bot')) ? url.searchParams.get('bot') : '1';
      const kind = url.searchParams.get('kind') === 'panel' ? 'panel' : 'welcome';
      const got = await env.TOPIC_MAP.getWithMetadata(`${kind}_img:${tag}`, { type: 'arrayBuffer' }).catch(() => null);
      if (!got?.value) return new Response('not found', { status: 404 });
      return new Response(got.value, { headers: { 'Content-Type': (got.metadata?.ct && got.metadata.ct !== 'application/octet-stream') ? got.metadata.ct : 'image/jpeg', 'Cache-Control': 'public, max-age=86400', 'Content-Length': String(got.value.byteLength) } });
    }
    if (url.pathname === '/health') {
      return Response.json({ ok: true, service: 'qq-two-way-bot', hasToken: !!env.BOT_TOKEN, hasKv: !!env.TOPIC_MAP, hasD1: !!env.DB });
    }
    if (url.pathname === '/setup') {
      if (!env.WEBHOOK_SECRET || url.searchParams.get('secret') !== env.WEBHOOK_SECRET) {
        return Response.json({ ok: false, error: 'WEBHOOK_SECRET 未配置或不正确' }, { status: 403 });
      }
      const { pm } = await loadConfig(env);
      const results = {};
      results.setWebhook = await tg(env, 'setWebhook', {
        url: `${url.origin}/webhook`,
        secret_token: env.WEBHOOK_SECRET,
        allowed_updates: ['message', 'callback_query'],
      });
      const desc = pm.botDescriptionText || pm.welcomeText;
      if (desc) results.description = await tg(env, 'setMyDescription', { description: desc.slice(0, 512) });
      // 访客无菜单；管理员只有 /start
      await tg(env, 'deleteMyCommands', { scope: { type: 'all_private_chats' } });
      await tg(env, 'deleteMyCommands', { scope: { type: 'all_group_chats' } });
      await tg(env, 'setChatMenuButton', { menu_button: { type: 'default' } });
      for (const id of adminIds(env)) {
        await tg(env, 'setMyCommands', { scope: { type: 'chat', chat_id: Number(id) }, commands: [{ command: 'start', description: '开始使用' }] });
        await tg(env, 'setChatMenuButton', { chat_id: Number(id), menu_button: { type: 'default' } });
      }
      return Response.json({ ok: true, results });
    }
    if (url.pathname === '/setup2') {
      if (!env.BOT_TOKEN2) return Response.json({ ok: false, error: 'BOT_TOKEN2 未配置' }, { status: 400 });
      const env2 = { ...env, BOT_TOKEN: env.BOT_TOKEN2, BOT_USERNAME: env.BOT_USERNAME2 || env.BOT_USERNAME, BOT_TAG: '2' };
      const result = await tg(env2, 'setWebhook', {
        // 注意：部署的 assets run_worker_first 只含 /webhook，不含 /webhook2，
        // POST /webhook2 会被静态资源 SPA 兜底吞掉（返回 index.html，Worker 不执行）。
        // 故子二 webhook 走 /webhook?bot=2，靠 query 区分。
        url: `${url.origin}/webhook?bot=2`,
        secret_token: env.WEBHOOK_SECRET,
        allowed_updates: ['message', 'callback_query'],
      });
      return Response.json(result || { ok: false });
    }
    if ((url.pathname === '/webhook' || url.pathname === '/webhook2') && request.method === 'POST') {
      if (env.WEBHOOK_SECRET && request.headers.get('x-telegram-bot-api-secret-token') !== env.WEBHOOK_SECRET) {
        return new Response('forbidden', { status: 403 });
      }
      const update = await request.json().catch(() => null);
      const isBot2 = url.pathname === '/webhook2' || url.searchParams.get('bot') === '2';
      // BOT_TOKEN1 保留子一 token：子二访客消息要集中转发到子一管理员聊天，
      // 而 BOT_TOKEN 会被换成当前机器人的 token，不保留就找不回子一。
      const envUse = isBot2 && env.BOT_TOKEN2
        ? { ...env, BOT_TOKEN1: env.BOT_TOKEN, BOT_TOKEN: env.BOT_TOKEN2, BOT_USERNAME: env.BOT_USERNAME2 || env.BOT_USERNAME, BOT_TAG: '2', WORKER_ORIGIN: url.origin }
        : { ...env, BOT_TOKEN1: env.BOT_TOKEN, BOT_TAG: '1', WORKER_ORIGIN: url.origin };
      if (update) ctx.waitUntil(handleUpdate(envUse, update).catch((e) => console.error('handleUpdate failed', e)));
      return Response.json({ ok: true });
    }
    return new Response('QQ 双向机器人', { headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
  },
  async scheduled(event, env, ctx) {
    ctx.waitUntil(handleScheduled(env).catch((e) => console.error('handleScheduled failed', e)));
  },
};
