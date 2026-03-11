#!/usr/bin/env node
// Seeker dApp Store Monitor — Railway service
// Polls dappstore.solanamobile.com/graphql every 30 min, alerts Telegram on new apps

const https = require('https');
const { execFileSync } = require('child_process');
const os = require('os');
const fs = require('fs');
const path = require('path');

// ── Config ──────────────────────────────────────────────────────────────────
const TELEGRAM_BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN;
const TELEGRAM_CHAT_ID   = process.env.TELEGRAM_CHAT_ID || '-1003892347300';
const POLL_INTERVAL_MS   = parseInt(process.env.POLL_INTERVAL_MS || '1800000'); // 30 min
const STATE_FILE         = process.env.STATE_FILE || path.join('/data', 'known-apps.json');

// ── GraphQL ──────────────────────────────────────────────────────────────────
const GRAPHQL_URL = 'https://dappstore.solanamobile.com/graphql';
const SC = '{locale: "en-US", platformSdk: 34, pixelDensity: 480, model: "SEEKER"}';

function getExploreQuery(after) {
  const afterArg = after ? ', after: "' + after + '"' : '';
  return [
    'query {',
    '  explore {',
    '    units(systemContext: ' + SC + ') {',
    '      edges {',
    '        node {',
    '          __typename',
    '          ... on DAppsByCategoryUnit {',
    '            category { id name }',
    '            dApps(systemContext: ' + SC + ', first: 20' + afterArg + ') {',
    '              edges {',
    '                node {',
    '                  androidPackage',
    '                  lastRelease(systemContext: ' + SC + ') {',
    '                    displayName subtitle updatedOn',
    '                    icon { uri }',
    '                    publisherDetails { name }',
    '                    androidDetails { version }',
    '                  }',
    '                }',
    '              }',
    '            }',
    '          }',
    '        }',
    '      }',
    '    }',
    '  }',
    '}',
  ].join('\n');
}

function gql(query) {
  return new Promise((resolve, reject) => {
    const body = JSON.stringify({ query });
    const req = https.request({
      hostname: 'dappstore.solanamobile.com',
      path: '/graphql',
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Accept': 'application/json',
        'Content-Length': Buffer.byteLength(body),
        'User-Agent': 'Mozilla/5.0 (Linux; Android 14; SEEKER Build/UP1A.231005.007) AppleWebKit/537.36 Chrome/120.0.0.0 Mobile Safari/537.36',
        'Origin': 'https://dappstore.solanamobile.com',
      },
    }, (res) => {
      let data = '';
      res.on('data', c => data += c);
      res.on('end', () => {
        try { resolve(JSON.parse(data)); }
        catch (e) { reject(new Error('Parse error: ' + e.message)); }
      });
    });
    req.on('error', reject);
    req.write(body);
    req.end();
  });
}

async function fetchAllDapps() {
  const categoryMap = new Map();
  const exhausted = new Set();

  for (let page = 0; page < 40; page++) {
    const after = page === 0 ? undefined : String(page * 20);
    let data;
    try { data = await gql(getExploreQuery(after)); }
    catch (e) { console.error(`Page ${page} error:`, e.message); break; }

    if (data.errors || !data.data?.explore?.units?.edges) break;

    const units = data.data.explore.units.edges;
    let newAppsThisRound = 0;

    for (const edge of units) {
      const node = edge.node;
      if (node.__typename !== 'DAppsByCategoryUnit') continue;
      const catId = node.category.id;
      if (exhausted.has(catId)) continue;

      const apps = node.dApps.edges;
      if (!categoryMap.has(catId)) categoryMap.set(catId, { category: node.category, apps: [] });

      const existing = categoryMap.get(catId);
      const existingPkgs = new Set(existing.apps.map(a => a.androidPackage));

      for (const appEdge of apps) {
        const app = appEdge.node;
        if (!existingPkgs.has(app.androidPackage)) {
          existing.apps.push(app);
          newAppsThisRound++;
        }
      }

      if (apps.length < 20) exhausted.add(catId);
    }

    if (newAppsThisRound === 0) break;
    if (units.filter(e => e.node.__typename === 'DAppsByCategoryUnit').map(e => e.node.category.id).every(id => exhausted.has(id))) break;
  }

  return categoryMap;
}

// ── Telegram ─────────────────────────────────────────────────────────────────
async function sendTelegram(caption, photoUrl) {
  if (!TELEGRAM_BOT_TOKEN) {
    console.log('[TG skipped - no token]');
    return;
  }

  if (photoUrl) {
    try {
      const tmpFile = path.join(os.tmpdir(), 'dapp-icon-' + Date.now() + '.jpg');
      execFileSync('curl', ['-s', '-L', '-o', tmpFile, photoUrl], { timeout: 10000 });
      const stat = fs.statSync(tmpFile);
      if (stat.size > 1000) {
        const result = JSON.parse(execFileSync('curl', [
          '-s', '-X', 'POST',
          'https://api.telegram.org/bot' + TELEGRAM_BOT_TOKEN + '/sendPhoto',
          '-F', 'chat_id=' + TELEGRAM_CHAT_ID,
          '-F', 'caption=' + caption,
          '-F', 'parse_mode=HTML',
          '-F', 'photo=@' + tmpFile,
        ], { timeout: 15000 }).toString());
        try { fs.unlinkSync(tmpFile); } catch (_) {}
        if (result.ok) return;
        console.error('sendPhoto failed:', result.description);
      }
    } catch (e) { console.error('Photo error:', e.message); }
  }

  // Fallback: text only
  const body = JSON.stringify({
    chat_id: TELEGRAM_CHAT_ID,
    text: caption,
    parse_mode: 'HTML',
    disable_web_page_preview: true,
  });
  return new Promise((resolve, reject) => {
    const req = https.request({
      hostname: 'api.telegram.org',
      path: '/bot' + TELEGRAM_BOT_TOKEN + '/sendMessage',
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) },
    }, res => {
      let d = ''; res.on('data', c => d += c); res.on('end', () => resolve(JSON.parse(d)));
    });
    req.on('error', reject);
    req.write(body);
    req.end();
  });
}

// ── State ─────────────────────────────────────────────────────────────────────
function loadState() {
  // Try volume path first, fall back to local
  const paths = [STATE_FILE, path.join(__dirname, 'data', 'known-apps.json')];
  for (const p of paths) {
    try {
      if (fs.existsSync(p)) return JSON.parse(fs.readFileSync(p, 'utf8'));
    } catch (_) {}
  }
  return {};
}

function saveState(data) {
  const dir = path.dirname(STATE_FILE);
  try {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(STATE_FILE, JSON.stringify(data, null, 2));
  } catch (e) {
    // Volume not mounted — save locally
    const fallback = path.join(__dirname, 'data', 'known-apps.json');
    fs.mkdirSync(path.dirname(fallback), { recursive: true });
    fs.writeFileSync(fallback, JSON.stringify(data, null, 2));
    console.warn('Saved to fallback path:', fallback);
  }
}

// ── Main poll ─────────────────────────────────────────────────────────────────
async function poll() {
  const startedAt = new Date().toISOString();
  console.log(`[${startedAt}] Polling dappstore.solanamobile.com...`);

  let categoryMap;
  try { categoryMap = await fetchAllDapps(); }
  catch (e) { console.error('fetchAllDapps failed:', e.message); return; }

  // Flatten to unique app map
  const current = {};
  for (const [, cat] of categoryMap) {
    for (const app of cat.apps) {
      if (app.androidPackage && !current[app.androidPackage]) {
        current[app.androidPackage] = {
          name: app.lastRelease?.displayName || app.androidPackage,
          subtitle: app.lastRelease?.subtitle || '',
          publisher: app.lastRelease?.publisherDetails?.name || '',
          version: app.lastRelease?.androidDetails?.version || '',
          icon: app.lastRelease?.icon?.uri || '',
          category: cat.category.name,
        };
      }
    }
  }

  const totalApps = Object.keys(current).length;
  console.log(`Fetched ${totalApps} apps from ${categoryMap.size} categories`);

  const known = loadState();
  const newApps = Object.entries(current)
    .filter(([pkg]) => !known[pkg])
    .map(([pkg, info]) => ({ pkg, ...info }));

  if (newApps.length > 0) {
    console.log(`🆕 ${newApps.length} new app(s)!`);

    for (const app of newApps) {
      console.log(`  + ${app.name} (${app.pkg})`);

      let caption = '🆕 <b>New app on Seeker dApp Store!</b>\n\n';
      caption += '📱 <b>' + app.name + '</b>\n';
      if (app.subtitle) caption += '<i>' + app.subtitle + '</i>\n';
      caption += '\n';
      if (app.category) caption += '🗂 <b>Category:</b> ' + app.category + '\n';
      if (app.publisher) caption += '🏢 <b>Publisher:</b> ' + app.publisher + '\n';
      if (app.version)   caption += '🔖 <b>Version:</b> '   + app.version   + '\n';
      caption += '📦 <b>Package:</b> <code>' + app.pkg + '</code>\n\n';
      caption += '🔗 <a href="https://seekertracker.com/apps?app=' + encodeURIComponent(app.pkg) + '">View on SeekerTracker</a>';
      caption += '  ·  <a href="https://seekertracker.com/apps">All ' + totalApps + ' apps</a>';

      await sendTelegram(caption, app.icon || null);
    }
  } else {
    console.log(`No new apps. Total: ${totalApps}`);
  }

  Object.assign(known, current);
  saveState(known);
}

// ── Boot ──────────────────────────────────────────────────────────────────────
console.log('🚀 Seeker dApp Store Monitor starting...');
console.log(`   Polling every ${POLL_INTERVAL_MS / 60000} minutes`);
console.log(`   Telegram chat: ${TELEGRAM_CHAT_ID}`);
console.log(`   State file: ${STATE_FILE}`);

poll(); // run immediately on boot
setInterval(poll, POLL_INTERVAL_MS);
