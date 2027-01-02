# QQ-Bot 双向机器人

作者：QQDaD

中文 | [English](README_EN.md)

一个部署在 Cloudflare Workers 上的 Telegram 双向私聊机器人。访客先验证再留言，消息集中转发到管理员聊天，管理员直接打字就能回复。所有设置都在机器人面板里改，不用碰代码。

## 功能

- **访客验证**：问答、表情、贴纸、图片数字、曲线拖动五种方式可选，也可关闭；超时未验证自动封禁
- **屏蔽词拦截**：命中屏蔽词立即封禁，转发内容和评论也一并审核；纯字母、单个数字消息同样拦截
- **黑名单管理**：面板里查看封禁原因和原文，一键解封，解封立即生效
- **管理员面板**：黑名单、访客统计、屏蔽词、验证设置、欢迎语、自动回复、更多设置，全部按钮操作，单面板内切换
- **自动回复**：内容、删除秒数、间隔分钟都可调
- **双机器人模式**：两个机器人共用一个面板，配置和黑名单各自独立，访客消息集中到第一个机器人，回复自动走来源机器人
- **防误发**：超过 10 分钟没往来的访客，管理员消息不再发出并自动删除

## 安装

```bash
git clone https://github.com/huewei-mate-60-pro/QQ-two-way-bot.git
cd QQ-two-way-bot
```

1. 创建默认 KV 和 D1，把 ID 填进 `wrangler.toml`：

```bash
npx wrangler kv namespace create QQ-Bot-TOPIC_MAP
npx wrangler d1 create qq-bot
```
2. 在 `wrangler.toml` 填 `ADMIN_IDS`（你的 Telegram 数字 ID）和 `BOT_USERNAME`（机器人用户名）
3. 设置密钥并部署：

```bash
npx wrangler secret put BOT_TOKEN
npx wrangler secret put WEBHOOK_SECRET
npx wrangler deploy
```

4. 打开 `https://你的域名/setup?secret=你设的WEBHOOK_SECRET`，完成 webhook 设置
5. 在 Telegram 里给机器人发 `/start`，打开管理员面板

双机器人模式：再设置 `BOT_TOKEN2` 和 `BOT_USERNAME2`，然后打开 `/setup2?secret=...`。

## 自动同步与自检

Fork 后先到你自己仓库的 Actions 页启用工作流（GitHub 默认关掉 Fork 的定时任务），并给上游仓库点 Star，每天才会自动同步更新和自检；没点 Star 不自动同步。

## 默认配置

问答验证、3 分钟动态免验证、验证超时 3 分钟封禁、自动回复开启。欢迎语、屏蔽词、欢迎图、机器人简介默认为空，在面板里自己填。所有设置保存在 Cloudflare KV，不在仓库里，仓库不含任何个人数据。

## 许可证

[MIT](LICENSE) © QQDaD，使用请保留署名。
