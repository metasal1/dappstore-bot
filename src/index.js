/**
 * Seeker dApp Store Monitor — Cloudflare Workers
 * Cron every 30m: poll GraphQL, alert Telegram on new apps.
 * State in KV (known packages).
 */

const GRAPHQL_URL = "https://dappstore.solanamobile.com/graphql";
const SC = '{locale: "en-US", platformSdk: 34, pixelDensity: 480, model: "SEEKER"}';
const STATE_KEY = "known-apps-v1";

function getExploreQuery(after) {
  const afterArg = after ? `, after: "${after}"` : "";
  return `query {
  explore {
    units(systemContext: ${SC}) {
      edges {
        node {
          __typename
          ... on DAppsByCategoryUnit {
            category { id name }
            dApps(systemContext: ${SC}, first: 20${afterArg}) {
              edges {
                node {
                  androidPackage
                  lastRelease(systemContext: ${SC}) {
                    displayName subtitle updatedOn
                    icon { uri }
                    publisherDetails { name website supportEmail }
                    androidDetails { version }
                  }
                }
              }
            }
          }
        }
      }
    }
  }
}`;
}

async function gql(query) {
  const res = await fetch(GRAPHQL_URL, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json",
      "user-agent":
        "Mozilla/5.0 (Linux; Android 14; SEEKER) AppleWebKit/537.36 Chrome/120.0.0.0 Mobile Safari/537.36",
      origin: "https://dappstore.solanamobile.com",
    },
    body: JSON.stringify({ query }),
  });
  if (!res.ok) throw new Error(`GraphQL HTTP ${res.status}`);
  return res.json();
}

async function fetchAllDapps() {
  const categoryMap = new Map();
  const exhausted = new Set();

  for (let page = 0; page < 40; page++) {
    const after = page === 0 ? undefined : String(page * 20);
    let data;
    try {
      data = await gql(getExploreQuery(after));
    } catch (e) {
      console.error(`Page ${page} error:`, e.message);
      break;
    }
    if (data.errors || !data.data?.explore?.units?.edges) break;

    const units = data.data.explore.units.edges;
    let newAppsThisRound = 0;

    for (const edge of units) {
      const node = edge.node;
      if (node.__typename !== "DAppsByCategoryUnit") continue;
      const catId = node.category.id;
      if (exhausted.has(catId)) continue;

      const apps = node.dApps.edges;
      if (!categoryMap.has(catId)) {
        categoryMap.set(catId, { category: node.category, apps: [] });
      }
      const existing = categoryMap.get(catId);
      const existingPkgs = new Set(existing.apps.map((a) => a.androidPackage));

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
    const catIds = units
      .filter((e) => e.node.__typename === "DAppsByCategoryUnit")
      .map((e) => e.node.category.id);
    if (catIds.every((id) => exhausted.has(id))) break;
  }

  return categoryMap;
}

function flattenCatalog(categoryMap) {
  const current = {};
  for (const [, cat] of categoryMap) {
    for (const app of cat.apps) {
      if (app.androidPackage && !current[app.androidPackage]) {
        current[app.androidPackage] = {
          name: app.lastRelease?.displayName || app.androidPackage,
          subtitle: app.lastRelease?.subtitle || "",
          publisher: app.lastRelease?.publisherDetails?.name || "",
          website: app.lastRelease?.publisherDetails?.website || "",
          version: app.lastRelease?.androidDetails?.version || "",
          icon: app.lastRelease?.icon?.uri || "",
          category: cat.category.name,
          updatedOn: app.lastRelease?.updatedOn || "",
        };
      }
    }
  }
  return current;
}

function normalizeXHandle(raw) {
  if (!raw) return null;
  const trimmed = String(raw).trim().replace(/^@+/, "");
  const match = trimmed.match(/[A-Za-z0-9_]{1,15}/);
  return match ? match[0] : null;
}

function extractXHandleFromUrl(value) {
  try {
    const parsed = new URL(value);
    const host = parsed.hostname.replace(/^www\./, "").toLowerCase();
    if (host !== "x.com" && host !== "twitter.com") return null;
    const first = parsed.pathname.replace(/^\/+/, "").split("/")[0];
    if (!first || ["share", "intent", "home", "search", "i"].includes(first.toLowerCase()))
      return null;
    return normalizeXHandle(first);
  } catch {
    return null;
  }
}

function extractXFromHtml(html) {
  const links =
    html.match(
      /https?:\/\/(?:www\.)?(?:x|twitter)\.com\/[A-Za-z0-9_]{1,15}(?:[^"'\s<]*)?/gi
    ) || [];
  for (const link of links) {
    const handle = extractXHandleFromUrl(link);
    if (handle) return handle;
  }
  return null;
}

async function resolveXProfile(websiteUrl) {
  if (!websiteUrl) return null;
  try {
    const res = await fetch(websiteUrl, {
      headers: {
        "user-agent":
          "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/122.0.0.0 Safari/537.36",
        accept: "text/html",
      },
      redirect: "follow",
    });
    if (!res.ok) return null;
    const html = await res.text();
    const handle = extractXFromHtml(html);
    return handle ? { handle, url: "https://x.com/" + handle } : null;
  } catch {
    return null;
  }
}

async function tgApi(token, method, body) {
  const res = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  return res.json();
}

async function sendTelegram(env, caption, photoUrl) {
  const token = env.TELEGRAM_BOT_TOKEN;
  const chatId = env.TELEGRAM_CHAT_ID || "-1003586799446";
  if (!token) {
    console.log("[TG skipped - no token]");
    return { ok: false, error: "no token" };
  }

  if (photoUrl) {
    try {
      const result = await tgApi(token, "sendPhoto", {
        chat_id: chatId,
        photo: photoUrl,
        caption,
        parse_mode: "HTML",
      });
      if (result.ok) return result;
      console.error("sendPhoto failed:", result.description);
    } catch (e) {
      console.error("Photo error:", e.message);
    }
  }

  const result = await tgApi(token, "sendMessage", {
    chat_id: chatId,
    text: caption,
    parse_mode: "HTML",
    disable_web_page_preview: true,
  });
  if (!result.ok) console.error("sendMessage failed:", result.description);
  return result;
}

function escapeHtml(s) {
  return String(s)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

async function buildCaption(app, pkg, totalApps, note) {
  const xProfile = await resolveXProfile(app.website);
  let caption = "🆕 <b>New app on Seeker dApp Store!</b>\n\n";
  caption += "📱 <b>" + escapeHtml(app.name) + "</b>\n";
  if (app.subtitle) caption += "<i>" + escapeHtml(app.subtitle) + "</i>\n";
  caption += "\n";
  if (app.category) caption += "🗂 <b>Category:</b> " + escapeHtml(app.category) + "\n";
  if (app.publisher) caption += "🏢 <b>Publisher:</b> " + escapeHtml(app.publisher) + "\n";
  if (app.version) caption += "🔖 <b>Version:</b> " + escapeHtml(app.version) + "\n";
  if (app.website) caption += '🌐 <b>Website:</b> <a href="' + app.website + '">Visit</a>\n';
  if (xProfile?.handle) {
    caption += '𝕏 <b>X:</b> <a href="' + xProfile.url + '">@' + xProfile.handle + "</a>\n";
  }
  caption += "📦 <b>Package:</b> <code>" + escapeHtml(pkg) + "</code>\n\n";
  caption +=
    '🔗 <a href="https://seekertracker.com/apps?app=' +
    encodeURIComponent(pkg) +
    '">View on SeekerTracker</a>';
  if (totalApps) {
    caption += '  ·  <a href="https://seekertracker.com/apps">All ' + totalApps + " apps</a>";
  }
  if (note) caption += "\n<i>" + note + "</i>";
  return caption;
}

async function loadState(env) {
  const raw = await env.STATE.get(STATE_KEY);
  if (!raw) return {};
  try {
    return JSON.parse(raw);
  } catch {
    return {};
  }
}

async function saveState(env, data) {
  // strip updatedOn before save
  const clean = {};
  for (const [pkg, info] of Object.entries(data)) {
    const { updatedOn, ...rest } = info || {};
    clean[pkg] = rest;
  }
  await env.STATE.put(STATE_KEY, JSON.stringify(clean));
}

async function poll(env, opts = {}) {
  const startedAt = new Date().toISOString();
  console.log(`[${startedAt}] Polling dappstore.solanamobile.com...`);

  const categoryMap = await fetchAllDapps();
  const current = flattenCatalog(categoryMap);
  const totalApps = Object.keys(current).length;
  console.log(`Fetched ${totalApps} apps from ${categoryMap.size} categories`);

  const known = await loadState(env);
  const knownCount = Object.keys(known).length;
  const isBootstrap = knownCount === 0 && !opts.forceAlert;

  if (isBootstrap) {
    await saveState(env, current);
    console.log(`Bootstrap: seeded ${totalApps} apps (no alerts)`);
    return { ok: true, bootstrap: true, totalApps, newApps: 0 };
  }

  const newApps = Object.entries(current)
    .filter(([pkg]) => !known[pkg])
    .map(([pkg, info]) => ({ pkg, ...info }));

  if (newApps.length > 0) {
    console.log(`🆕 ${newApps.length} new app(s)!`);
    const batch = newApps.slice(0, 20);
    for (const app of batch) {
      console.log(`  + ${app.name} (${app.pkg})`);
      const caption = await buildCaption(app, app.pkg, totalApps);
      await sendTelegram(env, caption, app.icon || null);
    }
    if (newApps.length > batch.length) {
      await sendTelegram(
        env,
        `ℹ️ <b>${newApps.length - batch.length}</b> more new apps this cycle — see <a href="https://seekertracker.com/apps">seekertracker.com/apps</a>`
      );
    }
  } else {
    console.log(`No new apps. Total: ${totalApps}`);
  }

  Object.assign(known, current);
  await saveState(env, known);
  return { ok: true, totalApps, newApps: newApps.length, known: Object.keys(known).length };
}

/** Backfill TG posts for apps with updatedOn after `sinceIso` (gap after Railway died). */
async function backfillSince(env, sinceIso) {
  const categoryMap = await fetchAllDapps();
  const current = flattenCatalog(categoryMap);
  const candidates = Object.entries(current)
    .filter(([, info]) => (info.updatedOn || "") > sinceIso)
    .sort((a, b) => (a[1].updatedOn || "").localeCompare(b[1].updatedOn || ""));

  let sent = 0;
  const names = [];
  for (const [pkg, app] of candidates) {
    if (/lumena/i.test(app.name || "")) continue;
    const caption = await buildCaption(app, pkg, Object.keys(current).length, "backfill after Lumena");
    await sendTelegram(env, caption, app.icon || null);
    sent++;
    names.push(app.name);
  }

  const known = await loadState(env);
  Object.assign(known, current);
  await saveState(env, known);
  return { ok: true, since: sinceIso, candidates: candidates.length, sent, names };
}

function checkAuth(request, env) {
  const auth = request.headers.get("authorization") || "";
  const secret = auth.replace(/^Bearer\s+/i, "").trim();
  return Boolean(secret && secret === env.RUN_SECRET);
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    if (request.method === "GET" && (url.pathname === "/" || url.pathname === "/status")) {
      const known = await loadState(env);
      return Response.json({
        ok: true,
        service: "dappstore-bot",
        platform: "cloudflare-workers",
        cron: "*/30 * * * *",
        knownApps: Object.keys(known).length,
      });
    }

    if (request.method === "POST" && url.pathname === "/poll") {
      if (!checkAuth(request, env)) return new Response("Unauthorized", { status: 401 });
      try {
        const result = await poll(env, {
          forceAlert: url.searchParams.get("force") === "1",
        });
        return Response.json(result);
      } catch (e) {
        return Response.json(
          { ok: false, error: e instanceof Error ? e.message : String(e) },
          { status: 500 }
        );
      }
    }

    if (request.method === "POST" && url.pathname === "/backfill") {
      if (!checkAuth(request, env)) return new Response("Unauthorized", { status: 401 });
      const since = url.searchParams.get("since") || "2026-07-23T12:03:37.117Z";
      try {
        const result = await backfillSince(env, since);
        return Response.json(result);
      } catch (e) {
        return Response.json(
          { ok: false, error: e instanceof Error ? e.message : String(e) },
          { status: 500 }
        );
      }
    }

    return new Response("Not found", { status: 404 });
  },

  async scheduled(_event, env, ctx) {
    ctx.waitUntil(
      poll(env)
        .then((r) => console.log("cron poll", r))
        .catch((e) => console.error("cron poll failed", e))
    );
  },
};
