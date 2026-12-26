#!/usr/bin/env bash
set -e
echo "QQ 双向机器人一键安装"
read -p "BOT_TOKEN: " BOT_TOKEN
read -p "你的 TG 数字 ID: " ADMIN_IDS
read -p "机器人用户名(不带@): " BOT_USERNAME
npm ci
npm run build
npx esbuild src/worker/index.js --bundle --format=esm --platform=neutral --outfile=/tmp/rose-worker.js
echo "把 BOT_TOKEN / ADMIN_IDS / BOT_USERNAME 填到 Cloudflare Worker 的变量和密钥里"
echo "绑定 KV(TOPIC_MAP) 和 D1(DB)，然后运行 python3 deploy_worker.py"
echo "最后打开 https://<worker域名>/setup?secret=<WEBHOOK_SECRET> 激活"
