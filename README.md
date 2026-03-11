# Seeker dApp Store Monitor

Polls `dappstore.solanamobile.com/graphql` every 30 minutes and sends a Telegram alert (with icon photo) when new apps are listed on the Solana Seeker dApp Store.

## Environment Variables

| Variable | Required | Default | Description |
|---|---|---|---|
| `TELEGRAM_BOT_TOKEN` | ✅ | — | Telegram bot token |
| `TELEGRAM_CHAT_ID` | ❌ | `-1003892347300` | Telegram chat/group ID |
| `POLL_INTERVAL_MS` | ❌ | `1800000` | Poll interval in ms (default 30 min) |
| `STATE_FILE` | ❌ | `/data/known-apps.json` | Path to state JSON (use Railway volume at `/data`) |

## Railway Deploy

1. Connect this repo to a new Railway service
2. Add a **Volume** mounted at `/data` (for state persistence)
3. Set `TELEGRAM_BOT_TOKEN` env var
4. Deploy — it runs immediately on boot, then every 30 min

## How it works

- Queries the Solana dApp Store GraphQL directly (same query as seekertracker.com)
- Paginates through all 12 categories with `first: 20` per page
- Compares against known state — sends 1 Telegram message per new app
- Downloads app icon and sends as photo with full details card
- State persists to `/data/known-apps.json` (Railway volume)
