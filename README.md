# Seeker dApp Store Monitor

Polls `dappstore.solanamobile.com/graphql` every **30 minutes** and sends Telegram alerts when new apps are listed.

## Cloudflare Workers (production)

- Worker: https://dappstore-bot.gm-4e8.workers.dev
- Cron: `*/30 * * * *`
- State: KV `STATE`

```bash
npx wrangler secret put TELEGRAM_BOT_TOKEN
npx wrangler secret put TELEGRAM_CHAT_ID
npx wrangler secret put RUN_SECRET
npm run deploy

# manual poll
curl -X POST https://dappstore-bot.gm-4e8.workers.dev/poll \
  -H "Authorization: Bearer $RUN_SECRET"
```

First poll **bootstraps** known apps (no spam). Later polls alert only on net-new packages.
