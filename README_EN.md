# QQ Two-Way Bot

A Telegram two-way bot deployed on Cloudflare Workers.

- Visitor verification, blocked-word filtering, auto-ban
- Admin button panel, all settings editable in Telegram
- Auto-reply

## Install

```bash
git clone https://github.com/huewei-mate-60-pro/QQ-two-way-bot.git
cd QQ-two-way-bot
```

Create a KV namespace in Cloudflare, put its ID in `wrangler.toml`, fill in `ADMIN_IDS` (your Telegram numeric ID) and `BOT_USERNAME` (your bot username), then:

```bash
npx wrangler secret put BOT_TOKEN
npx wrangler secret put WEBHOOK_SECRET
npx wrangler deploy
```

After deploying, open `https://your-domain/setup?secret=your-WEBHOOK_SECRET` to set up the webhook.

## Default configuration

Quiz verification, 3-minute verification-free window, auto-reply on. Welcome text, blocked words and welcome image are empty by default; edit them in the panel. Settings are stored in Cloudflare KV, not in the repository.
