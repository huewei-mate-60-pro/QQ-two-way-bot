# QQ-Bot Two-Way Bot

Author: QQDaD

[中文](README.md) | English

A Telegram two-way private-chat bot running on Cloudflare Workers. Visitors verify first, then their messages are forwarded to the admin chat, where the admin simply types to reply. Every setting is editable from the in-bot panel — no code changes needed.

## Features

- **Visitor verification**: quiz, emoji, sticker, image code, or curve-drag modes, or off; timeout means an automatic ban
- **Blocked-word filtering**: any hit means an instant ban, including forwarded content and comments; pure-letter and single-digit messages are blocked too
- **Blacklist management**: see the ban reason and original message in the panel, unban with one tap, effective immediately
- **Admin panel**: blacklist, visitor stats, blocked words, verification, welcome text, auto-reply and more — all buttons, one single panel
- **Auto-reply**: text, auto-delete delay and cooldown are all adjustable
- **Dual-bot mode**: two bots share one panel with independent configs and blacklists; visitor messages are centralized into the first bot, and replies go out through the source bot
- **Anti-misfire**: if a visitor has been silent for over 10 minutes, admin replies are held back and auto-deleted

## Install

```bash
git clone https://github.com/huewei-mate-60-pro/QQ-two-way-bot.git
cd QQ-two-way-bot
```

1. Create the default KV and D1, put their IDs in `wrangler.toml`:

```bash
npx wrangler kv namespace create QQ-Bot-TOPIC_MAP
npx wrangler d1 create qq-bot
```
2. Fill in `ADMIN_IDS` (your Telegram numeric ID) and `BOT_USERNAME` in `wrangler.toml`
3. Set secrets and deploy:

```bash
npx wrangler secret put BOT_TOKEN
npx wrangler secret put WEBHOOK_SECRET
npx wrangler deploy
```

4. Open `https://your-domain/setup?secret=your-WEBHOOK_SECRET` to set up the webhook
5. Send `/start` to your bot in Telegram to open the admin panel

For dual-bot mode, also set `BOT_TOKEN2` and `BOT_USERNAME2`, then open `/setup2?secret=...`.

## Auto sync and daily check

After forking, enable workflows in your fork's Actions tab first (GitHub disables scheduled workflows in forks by default) and Star the upstream repo; then daily auto-sync and daily check will run. Without a Star, no auto-sync.

## Default configuration

Quiz verification, a 3-minute sliding verification-free window, a 3-minute verification timeout ban, and auto-reply on. Welcome text, blocked words, welcome image and bot description are empty by default — fill them in from the panel. All settings live in Cloudflare KV, not in this repository, which contains no personal data.

## License

[MIT](LICENSE) © QQDaD. Please keep the attribution.
