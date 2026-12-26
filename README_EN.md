# QQ Two-Way Bot

[中文](README.md) | English


Personal Telegram two-way bot on Cloudflare Workers.

- Visitor verification (3-minute sliding pass, timeout = auto-ban)
- Blockwords / letters-only blocking with auto-ban notice
- Local learning filter, intercept = ban
- Admin button panel: blacklist / visitor stats / blockwords / verification / welcome / auto-reply, all editable in TG
- One-tap add forwarded message to blocklist
- Auto-reply to every message, deletes after 5s

## One-click install

```bash
git clone https://github.com/huewei-mate-60-pro/QQ-two-way-bot.git
cd QQ-two-way-bot
bash install.sh
```

Follow the prompts for BOT_TOKEN, your numeric TG ID, and bot username.

## Settings

- Blockwords, welcome text, auto-reply, verification mode/minutes, learning toggle, unban: all in the admin panel
- Settings live in Cloudflare KV, not in this repo
