# QQ 双向机器人

中文 | [English](README_EN.md)

个人 Telegram 双向机器人，部署在 Cloudflare Workers。

- 访客验证（3 分钟滑动免验证，超时未验证自动封禁）
- 屏蔽词 / 纯字母数字拦截，触发自动封禁并通知
- 管理员按钮面板：黑名单 / 访客统计 / 屏蔽词 / 验证设置 / 欢迎语 / 自动回复，二级操作都在 TG 里改
- 转发消息一键加入屏蔽池
- 自动回复每条都回，5 秒自动删除

## 一键安装

先把仓库下载下来，进目录再运行：

```bash
git clone https://github.com/huewei-mate-60-pro/QQ-two-way-bot.git
cd QQ-two-way-bot
bash install.sh
```

按提示填 BOT_TOKEN、你的 TG 数字 ID、机器人用户名，剩下的照脚本最后的提示做完就行。

## 设置说明

- 屏蔽词、欢迎语、自动回复、验证方式/分钟数、黑名单解封：都在管理员面板里改
- 设置数据保存在 Cloudflare KV，不在仓库里


## 默认配置

默认：问答验证、3 分钟免验证、自动回复开。欢迎语、屏蔽词、欢迎图默认为空/通用文案，自己在面板里改。
