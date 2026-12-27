# QQ 双向机器人

中文 | [English](README_EN.md)

Telegram 双向机器人，部署在 Cloudflare Workers。

- 访客验证、屏蔽词拦截、自动封禁
- 管理员按钮面板，设置都在 TG 里改
- 自动回复

## 安装

```bash
git clone https://github.com/huewei-mate-60-pro/QQ-two-way-bot.git
cd QQ-two-way-bot
```

在 Cloudflare 建一个 KV 命名空间，把 ID 填进 `wrangler.toml`，填好 `ADMIN_IDS`（你的 TG 数字 ID）和 `BOT_USERNAME`（机器人用户名），然后：

```bash
npx wrangler secret put BOT_TOKEN
npx wrangler secret put WEBHOOK_SECRET
npx wrangler deploy
```

部署后打开 `https://你的域名/setup?secret=你设的WEBHOOK_SECRET` 完成 webhook 设置。

## 默认配置

问答验证、3 分钟免验证、自动回复开。欢迎语、屏蔽词、欢迎图默认为空，自己在面板里改。设置保存在 Cloudflare KV，不在仓库里。
