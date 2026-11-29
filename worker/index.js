const FEEDS_URL = "https://raw.githubusercontent.com/south0120/substack-portal/main/feeds.json";
const USER_AGENT = "find-your-letter/1.0 (+https://findyourletter.com)";
const FEEDS_PER_RUN = 30;
// backfill が同じ書き手で連続何回失敗したら諦めて次へ進むか（1人で全体が詰まるのを防ぐ）
const BACKFILL_MAX_MISSES = 3;
// バックフィル/カバー修復を回す保守枠。取り込み本体(*/10)と5分ずらし、別invocation＝別予算にする。
// wrangler.toml 側は crons = ["*/10 * * * *", "5-59/10 * * * *"]。この 5 と対応している。
const MAINTENANCE_MINUTE_OFFSET = 5;
const INGEST_MAX = 22;
const INGEST_THROTTLE_MS = 60000;
const DB_BATCH_SIZE = 50;
const GITHUB_OWNER = "south0120";
const GITHUB_REPO = "substack-portal";
const GITHUB_API = "https://api.github.com";
const MASTER_CATEGORIES = new Set([
  "AI", "テクノロジー", "ビジネス", "投資・経済", "社会・文化", "ライフスタイル",
  "クリエイティブ", "キャリア・働き方", "健康・ウェルネス", "教育・学び",
  "エンタメ", "旅行・おでかけ", "グルメ・料理", "スポーツ", "子育て・家族",
  "マンガ・アニメ", "音楽", "読書", "ゲーム", "ファッション・美容", "その他",
]);
const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, tally-signature, Authorization",
};

export default {
  // cron は2本立て。1回のinvocationあたりの subrequest 予算は共有されるため、
  // RSS取り込み(30誌ぶんのfetch)と同じ実行に相乗りさせると、後段の backfill /
  // カバー修復が「予算切れ」で fetch すらできずに死ぬ（実際に1ヶ月間そうなっていた）。
  // cron を分ければ別invocation＝別予算になるので、確実に走らせられる。
  async scheduled(controller, env, ctx) {
    // 判定は cron 文字列ではなく scheduledTime の「分」で行う。cron文字列の表記ゆれで
    // 分岐が外れると、保守側が一度も走らないまま無言で放置される（今日と同じ壊れ方）ため。
    // 毎tick モードをログに出して、デプロイ直後に目視で確認できるようにしておく。
    const minute = new Date(controller?.scheduledTime ?? Date.now()).getUTCMinutes();
    const isMaintenance = minute % 10 === MAINTENANCE_MINUTE_OFFSET;
    console.log(JSON.stringify({ cron: controller?.cron ?? "", minute, mode: isMaintenance ? "maintenance" : "ingest" }));
    ctx.waitUntil((async () => {
      if (isMaintenance) {
        // 各runで1書き手だけ archive 過去記事を補完（負荷分散）。
        try {
          await backfillStep(env);
        } catch (error) {
          console.warn("backfill step failed", error);
        }
        // 壊れカバー(非画像URL)を毎tick少数ずつ og:image で自動修復。
        try {
          await healBadCoversStep(env);
        } catch (error) {
          console.warn("heal bad covers step failed", error);
        }
        // 件数キャッシュ（COUNT(*) はここでしか撃たない。中で20時間のTTL判定）
        try {
          await refreshCountsCache(env);
        } catch (error) {
          console.warn("refresh counts cache failed", error);
        }
        return;
      }
      await refreshFeeds(env);
    })());
  },

  async fetch(request, env) {
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: CORS_HEADERS });
    }

    try {
      const url = new URL(request.url);
      if (url.pathname === "/api/apply" && request.method === "POST") {
        return handleApplication(request, env);
      }
      if (url.pathname === "/api/remove" && request.method === "POST") {
        return handleRemoval(request, env);
      }
      if (url.pathname === "/api/admin/login" && request.method === "POST") {
        return runAdminLogin(request, env);
      }
      if (url.pathname === "/api/admin/apply-article-categories" && request.method === "POST") {
        return applyArticleCategories(url, request, env);
      }
      if (request.method !== "GET") {
        return jsonResponse({ error: "Method not allowed" }, 405, "no-store");
      }
      if (url.pathname === "/api/articles") return getArticles(url, env);
      if (url.pathname === "/api/discover") return getDiscover(url, env);
      if (url.pathname === "/api/writers") return getWriters(url, env);
      if (url.pathname === "/api/categories") return getCategories(env);
      if (url.pathname === "/api/health") return getHealth(env);
      if (url.pathname === "/api/ingest") return runIngest(url, env);
      if (url.pathname === "/api/applications") return getApplications(env);
      if (url.pathname === "/api/proxy") return handleProxy(url, request, env);
      if (url.pathname === "/api/dedupe") return runDedupe(url, env);
      if (url.pathname === "/api/backfill-step") return runBackfillStep(url, env);
      if (url.pathname === "/api/backfill") return getBackfill(env);
      if (url.pathname === "/api/admin/overview") return getAdminOverview(url, request, env);
      if (url.pathname === "/api/admin/writers") return getAdminWriters(url, request, env);
      if (url.pathname === "/api/cover-health") return getCoverHealth(url, request, env);
      if (url.pathname === "/api/admin/heal-covers") return healBadCovers(url, env);
      return jsonResponse({ error: "Not found" }, 404);
    } catch (error) {
      console.error("API error", error);
      return jsonResponse({ error: "Internal server error" }, 500);
    }
  },
};

async function handleApplication(request, env) {
  try {
    const rawBody = await request.text();
    if (env.TALLY_SIGNING_SECRET) {
      const valid = await verifyTallySignature(
        rawBody,
        env.TALLY_SIGNING_SECRET,
        request.headers.get("tally-signature"),
      );
      if (!valid) return jsonResponse({ error: "invalid_signature" }, 401, "no-store");
    }

    let payload;
    try {
      payload = JSON.parse(rawBody);
    } catch {
      return jsonResponse({ error: "invalid_json" }, 400, "no-store");
    }

    const fields = extractTallyFields(payload);
    if (!fields.rawUrl) {
      return jsonResponse({ error: "url_required" }, 400, "no-store");
    }

    let feedUrl;
    try {
      feedUrl = await resolveSubstackFeed(fields.rawUrl);
    } catch {
      return jsonResponse({ error: "invalid_feed_url" }, 400, "no-store");
    }
    if (!feedUrl) {
      return jsonResponse({ error: "invalid_feed_url" }, 400, "no-store");
    }
    const category = MASTER_CATEGORIES.has(fields.category) ? fields.category : "その他";

    const feedCheck = await verifyJapaneseFeed(feedUrl);
    if (!feedCheck.ok) {
      return jsonResponse({ error: "feed_unreachable_or_not_japanese" }, 422, "no-store");
    }
    const applicationName = fields.name || feedCheck.name.slice(0, 80);
    if (!applicationName) {
      return jsonResponse({ error: "name_unresolved" }, 400, "no-store");
    }

    const feedsResponse = await fetch(FEEDS_URL, {
      headers: { "User-Agent": USER_AGENT, Accept: "application/json" },
      signal: AbortSignal.timeout(10000),
    });
    if (!feedsResponse.ok) throw new Error(`feeds.json: HTTP ${feedsResponse.status}`);
    const feedsPayload = await feedsResponse.json();
    const feeds = Array.isArray(feedsPayload.feeds) ? feedsPayload.feeds : [];
    const alreadyListed = feeds.some((feed) =>
      String(feed?.name || "").trim() === applicationName
      || comparableFeedUrl(feed?.feed_url) === feedUrl
    );
    if (alreadyListed) {
      return jsonResponse({ error: "already_listed" }, 409, "no-store");
    }

    const pending = await env.DB.prepare(`
      SELECT id FROM applications WHERE feed_url = ? AND status = 'pending' LIMIT 1
    `).bind(feedUrl).first();
    if (pending) {
      return jsonResponse({ error: "already_pending" }, 409, "no-store");
    }

    const timestamp = new Date().toISOString();
    const id = await sha256(`${feedUrl}${timestamp}`);
    await env.DB.prepare(`
      INSERT INTO applications (id, name, feed_url, category, bio, status, created_at)
      VALUES (?, ?, ?, ?, ?, 'pending', ?)
    `).bind(id, applicationName, feedUrl, category, fields.bio, timestamp).run();

    if (!env.GITHUB_TOKEN) {
      return jsonResponse(
        { ok: true, pr: null, note: "GITHUB_TOKEN未設定" },
        200,
        "no-store",
      );
    }

    const result = await publishApplication(env, {
      id,
      name: applicationName,
      feed_url: feedUrl,
      category,
      bio: fields.bio,
    });
    await env.DB.prepare(`
      UPDATE applications SET status = 'pr_created', pr_url = ? WHERE id = ?
    `).bind(result.url, id).run();
    return jsonResponse({ ok: true, pr: result.url }, 200, "no-store");
  } catch (error) {
    console.error("Application webhook failed", error);
    return jsonResponse({ error: "Internal server error" }, 500, "no-store");
  }
}

async function handleRemoval(request, env) {
  try {
    const rawBody = await request.text();
    if (env.TALLY_SIGNING_SECRET) {
      const valid = await verifyTallySignature(
        rawBody,
        env.TALLY_SIGNING_SECRET,
        request.headers.get("tally-signature"),
      );
      if (!valid) return jsonResponse({ error: "invalid_signature" }, 401, "no-store");
    }

    let payload;
    try {
      payload = JSON.parse(rawBody);
    } catch {
      return jsonResponse({ error: "invalid_json" }, 400, "no-store");
    }

    const fields = extractTallyFields(payload);
    const reason = extractRemovalReason(payload);
    if (!fields.rawUrl) {
      return jsonResponse({ error: "url_required" }, 400, "no-store");
    }

    let feedUrl;
    try {
      feedUrl = await resolveSubstackFeed(fields.rawUrl);
    } catch {
      return jsonResponse({ error: "invalid_feed_url" }, 400, "no-store");
    }
    if (!feedUrl) {
      return jsonResponse({ error: "invalid_feed_url" }, 400, "no-store");
    }

    const feedsResponse = await fetch(FEEDS_URL, {
      headers: { "User-Agent": USER_AGENT, Accept: "application/json" },
      signal: AbortSignal.timeout(10000),
    });
    if (!feedsResponse.ok) throw new Error(`feeds.json: HTTP ${feedsResponse.status}`);
    const feedsPayload = await feedsResponse.json();
    const feeds = Array.isArray(feedsPayload.feeds) ? feedsPayload.feeds : [];
    const matchedFeed = feeds.find((feed) => comparableFeedUrl(feed?.feed_url) === feedUrl);
    if (!matchedFeed) {
      return jsonResponse({ error: "not_listed" }, 404, "no-store");
    }

    if (!env.GITHUB_TOKEN) {
      return jsonResponse(
        { ok: true, pr: null, note: "GITHUB_TOKEN未設定" },
        200,
        "no-store",
      );
    }

    const result = await publishRemoval(env, matchedFeed, feedUrl, reason);
    return jsonResponse({ ok: true, pr: result.url }, 200, "no-store");
  } catch (error) {
    console.error("Removal webhook failed", error);
    return jsonResponse({ error: "Internal server error" }, 500, "no-store");
  }
}

async function handleProxy(url, request, env) {
  const secret = request.headers.get("x-proxy-secret");
  if (!env.PROXY_SECRET || secret !== env.PROXY_SECRET) {
    return new Response("Unauthorized", { status: 401 });
  }
  const targetUrl = url.searchParams.get("url");
  if (!targetUrl) {
    return new Response("url parameter required", { status: 400 });
  }
  let parsedTarget;
  try {
    parsedTarget = new URL(targetUrl);
    if (parsedTarget.protocol !== "https:" && parsedTarget.protocol !== "http:") {
      throw new Error("invalid protocol");
    }
  } catch {
    return new Response("Invalid URL", { status: 400 });
  }
  const fwdHeaders = {
    "User-Agent": USER_AGENT,
    Accept: "application/rss+xml, application/atom+xml, application/xml, text/xml",
  };
  // Forward a Substack auth cookie only for substack.com targets. Used by the
  // keyword-search writer discovery (publication/search sits behind auth). Fully
  // backward-compatible: requests without x-fwd-cookie behave exactly as before.
  const fwdCookie = request.headers.get("x-fwd-cookie");
  if (fwdCookie && parsedTarget.hostname.endsWith("substack.com")) {
    fwdHeaders["Cookie"] = fwdCookie;
  }
  const response = await fetch(parsedTarget.href, {
    headers: fwdHeaders,
    signal: AbortSignal.timeout(15000),
  });
  const body = await response.arrayBuffer();
  return new Response(body, {
    status: response.status,
    headers: {
      "Content-Type": response.headers.get("Content-Type") || "application/xml; charset=utf-8",
    },
  });
}

async function getApplications(env) {
  const rows = await env.DB.prepare(`
    SELECT id, name, feed_url, category, status, pr_url, created_at
    FROM applications
    ORDER BY created_at DESC
    LIMIT 50
  `).all();
  return jsonResponse({ applications: rows.results || [] }, 200, "no-store");
}

export function extractTallyFields(payload) {
  const result = { name: "", rawUrl: "", category: "", bio: "" };
  const fields = Array.isArray(payload?.data?.fields) ? payload.data.fields : [];
  for (const field of fields) {
    const label = String(field?.label || "").toLowerCase().replace(/\s+/g, "");
    const value = Array.isArray(field?.value) ? field.value[0] : field?.value;
    const text = String(value ?? "").trim();
    if (!text) continue;
    if (!result.rawUrl && (label.includes("url") || label.includes("substack"))) {
      result.rawUrl = text;
    } else if (!result.category && (label.includes("カテゴリ") || label.includes("category"))) {
      result.category = text.slice(0, 30);
    } else if (!result.bio && (label.includes("自己紹介") || label.includes("紹介") || label.includes("bio"))) {
      result.bio = text.slice(0, 200);
    } else if (!result.name && (label.includes("掲載名") || label.includes("名前") || label.includes("name"))) {
      result.name = text.slice(0, 80);
    }
  }
  return result;
}

function extractRemovalReason(payload) {
  const fields = Array.isArray(payload?.data?.fields) ? payload.data.fields : [];
  for (const field of fields) {
    const label = String(field?.label || "").toLowerCase();
    if (!label.includes("理由") && !label.includes("reason") && !label.includes("削除")) continue;
    const value = Array.isArray(field?.value) ? field.value[0] : field?.value;
    const text = String(value ?? "").trim();
    if (text) return text.slice(0, 300);
  }
  return "";
}

export function normalizeFeedUrl(rawUrl) {
  let value = String(rawUrl || "").trim();
  if (!/^[a-z][a-z\d+.-]*:\/\//i.test(value)) value = `https://${value}`;
  const url = new URL(value);
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error("Feed URL must use HTTP(S)");
  }
  url.protocol = "https:";
  url.username = "";
  url.password = "";
  url.pathname = /\/feed\/?$/i.test(url.pathname)
    ? url.pathname.replace(/\/+$/, "")
    : "/feed";
  url.search = "";
  url.hash = "";
  return url.href.replace(/\/$/, "");
}

export async function resolveSubstackFeed(rawUrl) {
  let value = String(rawUrl || "").trim();
  if (!value) return null;
  if (!/^[a-z][a-z\d+.-]*:\/\//i.test(value)) value = `https://${value}`;

  let url;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return null;
  url.search = "";
  url.hash = "";

  const hostname = url.hostname.toLowerCase();
  if (hostname === "open.substack.com") {
    const parts = url.pathname.split("/").filter(Boolean);
    if (parts[0] !== "pub" || !isValidPublicationSubdomain(parts[1])) return null;
    return normalizeFeedUrl(`https://${parts[1].toLowerCase()}.substack.com/feed`);
  }

  if (hostname === "substack.com") {
    const handle = url.pathname.split("/").filter(Boolean)[0];
    if (!handle?.startsWith("@")) return null;
    const subdomain = await resolveSubstackHandle(handle.slice(1));
    if (!isValidPublicationSubdomain(subdomain)) return null;
    return normalizeFeedUrl(`https://${subdomain}.substack.com/feed`);
  }

  if (hostname.endsWith(".substack.com")) {
    const subdomain = hostname.slice(0, -".substack.com".length);
    if (!isValidPublicationSubdomain(subdomain)) return null;
    return normalizeFeedUrl(`https://${subdomain}.substack.com/feed`);
  }

  return null;
}

function isValidPublicationSubdomain(value) {
  const subdomain = String(value || "").trim().toLowerCase();
  return /^[a-z0-9][a-z0-9-]{0,62}$/.test(subdomain)
    && !["www", "open", "substack"].includes(subdomain);
}

async function resolveSubstackHandle(handle) {
  const cleanHandle = String(handle || "").trim().replace(/^@/, "");
  if (!/^[a-z0-9_-]+$/i.test(cleanHandle)) return "";
  try {
    const response = await fetch(
      `https://substack.com/api/v1/user/${encodeURIComponent(cleanHandle)}/public_profile`,
      {
        headers: { "User-Agent": USER_AGENT, Accept: "application/json" },
        signal: AbortSignal.timeout(10000),
      },
    );
    if (!response.ok) return "";
    const profile = await response.json();
    return String(
      profile?.primaryPublication?.subdomain
      || profile?.publicationUsers?.[0]?.publication?.subdomain
      || "",
    ).trim().toLowerCase();
  } catch {
    return "";
  }
}

function comparableFeedUrl(value) {
  try {
    return normalizeFeedUrl(value);
  } catch {
    return "";
  }
}

async function verifyTallySignature(rawBody, secret, signature) {
  if (!signature) return false;
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const digest = new Uint8Array(await crypto.subtle.sign("HMAC", key, encoder.encode(rawBody)));
  return bytesToBase64(digest) === signature.trim();
}

async function verifyJapaneseFeed(feedUrl) {
  try {
    const response = await fetch(feedUrl, {
      headers: {
        "User-Agent": USER_AGENT,
        Accept: "application/rss+xml, application/atom+xml, application/xml, text/xml",
      },
      signal: AbortSignal.timeout(10000),
    });
    if (response.status !== 200) return { ok: false, name: "" };
    const xml = await response.text();
    if (!/<(?:rss|feed)\b/i.test(xml)) return { ok: false, name: "" };
    const name = cleanText(firstTag(xml, "title"));
    const itemBlocks = allTags(xml, "item");
    const entryBlocks = itemBlocks.length ? [] : allTags(xml, "entry");
    const titles = [...itemBlocks, ...entryBlocks]
      .slice(0, 3)
      .map((item) => cleanText(firstTag(item, "title")))
      .join("");
    return { ok: (titles.match(/[ぁ-ゟ]/g) || []).length >= 3, name };
  } catch {
    return { ok: false, name: "" };
  }
}

async function publishApplication(env, application) {
  const token = env.GITHUB_TOKEN;
  const contents = await githubRequest(token, `/repos/${GITHUB_OWNER}/${GITHUB_REPO}/contents/feeds.json?ref=main`);
  const parsed = JSON.parse(decodeBase64Utf8(contents.content));
  const feeds = Array.isArray(parsed.feeds) ? parsed.feeds : [];
  feeds.push({
    name: application.name,
    feed_url: application.feed_url,
    categories: [application.category],
    bio: application.bio,
  });
  parsed.feeds = feeds;
  const encodedContent = encodeBase64Utf8(`${JSON.stringify(parsed, null, 1)}\n`);
  const message = `apply: ${application.name} を追加`;

  if (env.AUTO_COMMIT === "true") {
    await githubRequest(
      token,
      `/repos/${GITHUB_OWNER}/${GITHUB_REPO}/contents/feeds.json`,
      {
        method: "PUT",
        body: {
          message,
          content: encodedContent,
          sha: contents.sha,
          branch: "main",
        },
      },
    );
    return { url: null };
  }

  const mainRef = await githubRequest(
    token,
    `/repos/${GITHUB_OWNER}/${GITHUB_REPO}/git/ref/heads/main`,
  );
  const slug = application.name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 40) || "writer";
  const branch = `apply/${slug}-${application.id.slice(0, 8)}`;
  await githubRequest(token, `/repos/${GITHUB_OWNER}/${GITHUB_REPO}/git/refs`, {
    method: "POST",
    body: { ref: `refs/heads/${branch}`, sha: mainRef.object.sha },
  });
  await githubRequest(token, `/repos/${GITHUB_OWNER}/${GITHUB_REPO}/contents/feeds.json`, {
    method: "PUT",
    body: {
      message,
      content: encodedContent,
      sha: contents.sha,
      branch,
    },
  });
  const pull = await githubRequest(token, `/repos/${GITHUB_OWNER}/${GITHUB_REPO}/pulls`, {
    method: "POST",
    body: {
      title: `掲載申請: ${application.name}`,
      body: [
        "## 申請内容",
        "",
        `- 掲載名: ${application.name}`,
        `- Feed URL: ${application.feed_url}`,
        `- カテゴリ: ${application.category}`,
        `- 自己紹介: ${application.bio || "（未記入）"}`,
        "",
        "## 確認チェックリスト",
        "",
        "- [ ] フィードと掲載名が申請者のものか",
        "- [ ] 日本語コンテンツとして掲載可能か",
        "- [ ] カテゴリと自己紹介が適切か",
      ].join("\n"),
      head: branch,
      base: "main",
    },
  });
  return { url: pull.html_url || null };
}

async function publishRemoval(env, matchedFeed, feedUrl, reason) {
  const token = env.GITHUB_TOKEN;
  const contents = await githubRequest(token, `/repos/${GITHUB_OWNER}/${GITHUB_REPO}/contents/feeds.json?ref=main`);
  const parsed = JSON.parse(decodeBase64Utf8(contents.content));
  const feeds = Array.isArray(parsed.feeds) ? parsed.feeds : [];
  parsed.feeds = feeds.filter((feed) => comparableFeedUrl(feed?.feed_url) !== feedUrl);
  const encodedContent = encodeBase64Utf8(`${JSON.stringify(parsed, null, 1)}\n`);
  const name = String(matchedFeed?.name || feedUrl).trim();
  const message = `remove: ${name} を掲載削除`;

  const mainRef = await githubRequest(
    token,
    `/repos/${GITHUB_OWNER}/${GITHUB_REPO}/git/ref/heads/main`,
  );
  const id = await sha256(`${feedUrl}${new Date().toISOString()}`);
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 40) || "writer";
  const branch = `remove/${slug}-${id.slice(0, 8)}`;
  await githubRequest(token, `/repos/${GITHUB_OWNER}/${GITHUB_REPO}/git/refs`, {
    method: "POST",
    body: { ref: `refs/heads/${branch}`, sha: mainRef.object.sha },
  });
  await githubRequest(token, `/repos/${GITHUB_OWNER}/${GITHUB_REPO}/contents/feeds.json`, {
    method: "PUT",
    body: {
      message,
      content: encodedContent,
      sha: contents.sha,
      branch,
    },
  });
  const pull = await githubRequest(token, `/repos/${GITHUB_OWNER}/${GITHUB_REPO}/pulls`, {
    method: "POST",
    body: {
      title: `remove: ${name} を掲載削除`,
      body: [
        "## 削除依頼",
        "",
        `- 掲載名: ${name}`,
        `- Feed URL: ${feedUrl}`,
        `- 理由: ${reason || "理由未記入"}`,
        "",
        "## 確認チェックリスト",
        "",
        "- [ ] 削除依頼が本人または正当な関係者からのものか",
        "- [ ] 対象フィードが掲載中の書き手と一致しているか",
        "- [ ] 削除して問題ないか",
      ].join("\n"),
      head: branch,
      base: "main",
    },
  });
  return { url: pull.html_url || null };
}

async function githubRequest(token, path, options = {}) {
  const response = await fetch(`${GITHUB_API}${path}`, {
    method: options.method || "GET",
    headers: {
      Authorization: `Bearer ${token}`,
      "User-Agent": USER_AGENT,
      Accept: "application/vnd.github+json",
      "Content-Type": "application/json",
      "X-GitHub-Api-Version": "2022-11-28",
    },
    body: options.body ? JSON.stringify(options.body) : undefined,
    signal: AbortSignal.timeout(10000),
  });
  if (!response.ok) {
    const detail = await response.text();
    throw new Error(`GitHub ${options.method || "GET"} ${path}: HTTP ${response.status} ${detail.slice(0, 500)}`);
  }
  return response.json();
}

function encodeBase64Utf8(value) {
  return bytesToBase64(new TextEncoder().encode(value));
}

function decodeBase64Utf8(value) {
  const binary = atob(String(value || "").replace(/\s+/g, ""));
  const bytes = Uint8Array.from(binary, (character) => character.charCodeAt(0));
  return new TextDecoder().decode(bytes);
}

function bytesToBase64(bytes) {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

async function refreshFeeds(env, perRun = FEEDS_PER_RUN) {
  const stats = { feeds: 0, feedSuccesses: 0, articlesProcessed: 0, cursorStart: null, cursorEnd: null };
  try {
    const response = await fetch(FEEDS_URL, {
      headers: { "User-Agent": USER_AGENT, Accept: "application/json" },
      signal: AbortSignal.timeout(15000),
    });
    if (!response.ok) throw new Error(`feeds.json: HTTP ${response.status}`);
    const payload = await response.json();
    const feeds = Array.isArray(payload.feeds) ? payload.feeds : [];
    if (!feeds.length) {
      console.warn("No feeds configured");
      return stats;
    }

    const cursorValue = await getMeta(env, "cursor");
    let cursor = normalizeCursor(cursorValue, feeds.length);
    stats.cursorStart = cursor;
    const count = Math.min(perRun, feeds.length);
    const feedsByUrl = new Map(feeds.map((feed) => [feed.feed_url, feed]));
    let retryQueue = [];
    try {
      const parsedRetryQueue = JSON.parse(await getMeta(env, "retry_queue") || "[]");
      if (Array.isArray(parsedRetryQueue)) {
        retryQueue = parsedRetryQueue.filter((feedUrl) => feedsByUrl.has(feedUrl));
      }
    } catch {
      console.warn("Invalid retry_queue meta value; resetting");
    }

    const batch = [];
    const batchUrls = new Set();
    // リトライ枠はbatchの半分まで。残りは必ず新規フィードに使い、cursorを前進させる。
    // （retry_queueが満杯になると毎回同じ失敗フィードだけ処理してcursorが進まず、
    //   他フィードの新着が取り込まれない＝取得遅延の原因になっていたため上限を設ける）
    const retryCap = Math.max(1, Math.floor(count / 2));
    for (const feedUrl of retryQueue) {
      if (batch.length >= retryCap || batchUrls.has(feedUrl)) continue;
      batch.push(feedsByUrl.get(feedUrl));
      batchUrls.add(feedUrl);
    }

    let cursorAdvances = 0;
    const normalCursorValues = new Map();
    while (batch.length < count && cursorAdvances < feeds.length) {
      const feed = feeds[cursor];
      cursor = (cursor + 1) % feeds.length;
      cursorAdvances += 1;
      if (!batchUrls.has(feed.feed_url)) {
        batch.push(feed);
        batchUrls.add(feed.feed_url);
        normalCursorValues.set(feed.feed_url, cursor);
      }
    }

    const failedUrls = [];
    for (const feed of batch) {
      stats.feeds += 1;
      try {
        const parsed = await fetchAndParseFeed(feed);
        await upsertParsedFeed(env, parsed);
        stats.feedSuccesses += 1;
        stats.articlesProcessed += parsed.articles.length;
      } catch (error) {
        failedUrls.push(feed.feed_url);
        console.warn(`Feed failed: ${feed?.name || feed?.feed_url || "unknown"}`, error);
      }
      if (normalCursorValues.has(feed.feed_url)) {
        await setMeta(env, "cursor", String(normalCursorValues.get(feed.feed_url)));
      }
    }
    const unprocessedRetryUrls = retryQueue.filter((feedUrl) => !batchUrls.has(feedUrl));
    const uniqueFailedUrls = [...new Set(failedUrls)];
    const retainedRetryUrls = unprocessedRetryUrls.slice(-(60 - uniqueFailedUrls.length));
    const nextRetryQueue = [...uniqueFailedUrls, ...retainedRetryUrls];
    await setMeta(env, "retry_queue", JSON.stringify(nextRetryQueue));
    stats.cursorEnd = cursor;
    await setMeta(env, "last_run", new Date().toISOString());
    console.log(JSON.stringify(stats));
  } catch (error) {
    console.error("Scheduled refresh failed", error);
  }
  return stats;
}

async function upsertParsedFeed(env, parsed) {
  // パブリケーション名の変更(rename)対応 + 重複の自己修復。書き手はnameをキーに
  // 記録しているが、Substackは名前を変えてもfeed_url(サブドメイン)は不変。
  // 同じfeed_urlが別名で登録されていたら、その旧記事を現名へ張り替え(relink)し、
  // 最後に同一feed_urlの別名行をまとめて削除する(cleanupStatement)。これで名前変更や
  // 表記ゆれで生じた重複(旧名+新名)を毎回の取込で確実に1人へ統合する。
  const renameStatements = [];
  if (parsed.writer.feed_url) {
    const priors = await env.DB.prepare(
      "SELECT name FROM writers WHERE feed_url = ? AND name <> ?"
    ).bind(parsed.writer.feed_url, parsed.writer.name).all();
    for (const row of priors.results || []) {
      if (!row.name) continue;
      renameStatements.push(
        env.DB.prepare("UPDATE articles SET writer = ? WHERE writer = ?").bind(parsed.writer.name, row.name),
      );
    }
  }
  const cleanupStatement = parsed.writer.feed_url
    ? env.DB.prepare("DELETE FROM writers WHERE feed_url = ? AND name <> ?").bind(parsed.writer.feed_url, parsed.writer.name)
    : null;
  const writerStatement = env.DB.prepare(`
    INSERT INTO writers (name, url, feed_url, avatar, bio, categories, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(name) DO UPDATE SET
      url = excluded.url,
      feed_url = excluded.feed_url,
      avatar = excluded.avatar,
      bio = excluded.bio,
      categories = excluded.categories,
      updated_at = excluded.updated_at
  `).bind(
    parsed.writer.name,
    parsed.writer.url,
    parsed.writer.feed_url,
    parsed.writer.avatar,
    parsed.writer.bio,
    JSON.stringify(parsed.writer.categories),
    parsed.writer.updated_at,
  );
  const articleStatements = parsed.articles.map((article) =>
    env.DB.prepare(`
      INSERT INTO articles
        (id, url, title, excerpt, image, published, writer, category, is_audio)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(url) DO UPDATE SET
        published = COALESCE(excluded.published, articles.published),
        is_audio = excluded.is_audio,
        image = CASE
          WHEN excluded.image <> ''
           AND (articles.image IS NULL OR articles.image = ''
                OR (articles.image NOT LIKE 'https://substackcdn.com/image/%'
                    AND (articles.image LIKE '%api.substack.com/feed/podcast%'
                         OR articles.image LIKE '%substack-video.s3%')))
          THEN excluded.image ELSE articles.image END
    `).bind(
      article.id,
      article.url,
      article.title,
      article.excerpt,
      article.image,
      article.published,
      article.writer,
      article.category,
      article.is_audio,
    ),
  );
  await runBatches(env.DB, [
    ...renameStatements,
    writerStatement,
    ...articleStatements,
    ...(cleanupStatement ? [cleanupStatement] : []),
  ]);
}

// ===== archive バックフィル（分散）: 1回の巡回ごとに1書き手の過去記事を遡って取り込む =====
// RSSは直近~20件しか返さないため、archive API を辿って過去記事を補完する。負荷分散のため
// scheduled の各runで1人ずつ進める（feedsを一巡したらループして新規/差分も拾う）。
// 戻り値は { articles, ok }。ok=false は「取り損ねた」＝この書き手はまだ終わっていない、の意味。
// 以前は 429 を含む !resp.ok を黙って break して空配列を返しており、呼び出し側が
// 「過去記事0件の書き手」と区別できずカーソルを前進させていた（＝1ヶ月間 fetched:0 の原因）。
async function fetchArchive(feed, maxPages = 3) {
  // 設定不備は恒久的な状態。ok:true を返してカーソルを前進させる（ここで止めると全体が詰まる）。
  if (!feed?.feed_url || !feed.feed_url.endsWith("/feed")) return { articles: [], ok: true };
  const base = feed.feed_url.slice(0, -"/feed".length);
  const categories = feedCategories(feed);
  if (!categories.length) return { articles: [], ok: true };
  const articles = [];
  for (let page = 0; page < maxPages; page++) {
    let resp;
    try {
      resp = await fetch(`${base}/api/v1/archive?sort=new&limit=50&offset=${page * 50}`, {
        headers: { "User-Agent": USER_AGENT, Accept: "application/json" },
        signal: AbortSignal.timeout(12000),
      });
    } catch {
      return { articles, ok: false };
    }
    // 429 は本体の取込と同じ方針で「長く粘らず次のcronに回す」。1回だけ即retryする。
    if (resp.status === 429) {
      await new Promise((resolve) => setTimeout(resolve, 500));
      try {
        resp = await fetch(`${base}/api/v1/archive?sort=new&limit=50&offset=${page * 50}`, {
          headers: { "User-Agent": USER_AGENT, Accept: "application/json" },
          signal: AbortSignal.timeout(12000),
        });
      } catch {
        return { articles, ok: false };
      }
    }
    if (!resp.ok) return { articles, ok: false };
    let posts;
    try {
      posts = await resp.json();
    } catch {
      return { articles, ok: false };
    }
    if (!Array.isArray(posts) || !posts.length) break;
    for (const p of posts) {
      const url = p.canonical_url || "";
      const title = cleanText(p.title || "");
      if (!url || !title) continue;
      const excerpt = stripHtml(p.description || p.subtitle || "").slice(0, 500);
      if ((`${title}${excerpt}`.match(/[ぁ-ゟ]/g) || []).length < 3) continue;
      const date = new Date(p.post_date || p.published_at || "");
      articles.push({
        id: await sha256(url),
        url,
        title,
        excerpt,
        image: archiveImage(p),
        published: Number.isNaN(date.getTime()) ? null : date.toISOString(),
        writer: feed.name,
        category: categories[0],
        is_audio: (p.podcast_url || p.type === 'podcast' || (Array.isArray(p.audio_items) && p.audio_items.some(function(it){ return it && it.type !== 'tts'; }))) ? 1 : 0,
      });
    }
    if (posts.length < 50) break;
  }
  return { articles, ok: true };
}

async function upsertArticlesOnly(env, articles) {
  if (!articles.length) return;
  const statements = articles.map((a) =>
    env.DB.prepare(
      "INSERT INTO articles (id,url,title,excerpt,image,published,writer,category,is_audio) VALUES (?,?,?,?,?,?,?,?,?) " +
      "ON CONFLICT(url) DO UPDATE SET published = COALESCE(excluded.published, articles.published), is_audio = excluded.is_audio, " +
      "image = CASE WHEN excluded.image <> '' AND (articles.image IS NULL OR articles.image = '' " +
      "OR (articles.image NOT LIKE 'https://substackcdn.com/image/%' " +
      "AND (articles.image LIKE '%api.substack.com/feed/podcast%' OR articles.image LIKE '%substack-video.s3%'))) " +
      "THEN excluded.image ELSE articles.image END",
    ).bind(a.id, a.url, a.title, a.excerpt, a.image, a.published, a.writer, a.category, a.is_audio),
  );
  await runBatches(env.DB, statements);
}

// 投稿ページの <meta og:image>（無ければ twitter:image）から実カバーURLを取り出す。
function ogImageFromHtml(html) {
  for (const tag of String(html || "").match(/<meta\b[^>]*>/gi) || []) {
    if (/(?:property|name)=["'](?:og:image(?::url)?|twitter:image)["']/i.test(tag)) {
      const c = (tag.match(/content=["']([^"']+)["']/i) || [])[1];
      if (c) return decodeEntities(c);
    }
  }
  return "";
}

// ===== サムネ抜けチェック体制: 現況を読み取り専用で集計（空カバー＋非画像URLの壊れサムネ） =====
async function getCoverHealth(url, request, env) {
  // 🔴 認証が抜けていた（2026-09-08 検品で発見）。この関数は articles 全体に
  //    COUNT(*) と SUM(CASE…)×3、さらに GROUP BY をもう1本撃つ＝1回で約14万行。
  //    誰でも叩ける全表スキャンの口になっていたので、他の管理系と同じ扱いに揃える。
  if (!(await requireAdmin(url, request, env))) return jsonResponse({ error: "unauthorized" }, 401, "no-store");
  if (!env.DB) return jsonResponse({ error: "no_db" }, 500, "no-store");
  const agg = await env.DB.prepare(`
    SELECT
      COUNT(*) AS total,
      SUM(CASE WHEN image IS NULL OR image = '' THEN 1 ELSE 0 END) AS empty,
      SUM(CASE WHEN image NOT LIKE 'https://substackcdn.com/image/%' AND image LIKE '%api.substack.com/feed/podcast%' THEN 1 ELSE 0 END) AS bad_podcast,
      SUM(CASE WHEN image NOT LIKE 'https://substackcdn.com/image/%' AND image LIKE '%substack-video.s3%' THEN 1 ELSE 0 END) AS bad_video
    FROM articles
  `).first();
  const badTotal = (agg.bad_podcast || 0) + (agg.bad_video || 0);
  const writers = (await env.DB.prepare(`
    SELECT writer, COUNT(*) AS n FROM articles
    WHERE ${BAD_COVER_SQL}
    GROUP BY writer ORDER BY n DESC LIMIT 15
  `).all()).results || [];
  return jsonResponse({
    total: agg.total,
    empty: agg.empty,
    bad_nonimage: badTotal,
    bad_podcast: agg.bad_podcast,
    bad_video: agg.bad_video,
    top_affected_writers: writers,
  }, 200, "no-store");
}

// ===== 既存の壊れサムネ(非画像URL)を投稿ページの og:image で一括修復。DEDUPE_TOKENで保護・冪等 =====
// 取れれば実カバーに UPDATE、ページは開けたが og が無い/非画像なら空にしてアバターfallbackへ。
// ページ取得自体に失敗した行は据置き（次回リトライで拾う）。writer 指定で対象を絞れる。
// 「壊れカバー」= 生の音声/動画URL。substackcdn.com/image/ でラップされた版は中身が動画フレームでも
// 画像として配信され描画できる（＝正常）ので、ラップ済みは除外して生URLだけを壊れ扱いにする。
const BAD_COVER_SQL = "(image NOT LIKE 'https://substackcdn.com/image/%' AND (image LIKE '%api.substack.com/feed/podcast%' OR image LIKE '%substack-video.s3%'))";
function isRawBadCover(img) {
  img = String(img || "");
  return !/^https:\/\/substackcdn\.com\/image\//.test(img)
    && /api\.substack\.com\/feed\/podcast|substack-video\.s3/.test(img);
}

// 各行の投稿ページ og:image を見て実カバーに貼り直す共通処理（手動endpoint/cron両用）。
// 有効なog→貼替 / ページは開けたが実カバー無し&今が壊れURL→空(アバターfallback) / 取得失敗→据置き。
async function processCoverRows(env, rows) {
  let healed = 0, blanked = 0, unchanged = 0, skipped = 0;
  for (const r of rows) {
    const isBad = isRawBadCover(r.image);
    let loaded = false, og = "";
    try {
      const res = await fetch(r.url, { headers: { "User-Agent": USER_AGENT }, signal: AbortSignal.timeout(12000) });
      if (res.ok) { loaded = true; og = ogImageFromHtml(await res.text()); }
    } catch { /* transient: leave row for next run */ }
    if (isImageUrl(og)) {
      if (og === r.image) { unchanged++; continue; }
      await env.DB.prepare("UPDATE articles SET image = ? WHERE url = ?").bind(og, r.url).run();
      healed++;
    } else if (loaded && isBad) {
      await env.DB.prepare("UPDATE articles SET image = '' WHERE url = ?").bind(r.url).run();
      blanked++;
    } else {
      skipped++;
    }
  }
  return { healed, blanked, unchanged, skipped };
}

// cron から呼ぶ自動修復: 非画像URLの壊れカバー行を毎tick少数ずつ og:image で修復する。
// retryEmptyCovers(空カバー)と対をなす「壊れカバー」版。トークン不要（内部呼び出し）。
async function healBadCoversStep(env, limit = 12) {
  if (!env.DB) return;
  const rows = ((await env.DB.prepare(
    `SELECT url, image FROM articles WHERE ${BAD_COVER_SQL} ORDER BY published DESC LIMIT ?`
  ).bind(limit).all()).results) || [];
  if (!rows.length) return;
  await processCoverRows(env, rows);
}

async function healBadCovers(url, env) {
  const token = url.searchParams.get("token") || "";
  const secret = env.HEAL_TOKEN || env.DEDUPE_TOKEN;
  if (!secret || token !== secret) {
    return jsonResponse({ error: "unauthorized" }, 401, "no-store");
  }
  if (!env.DB) return jsonResponse({ error: "no_db" }, 500, "no-store");
  const limit = Math.min(60, Math.max(1, positiveInt(url.searchParams.get("limit"), 25)));
  const writer = (url.searchParams.get("writer") || "").trim();
  // resync: 書き手の全記事を og:image で正しいカバーに貼り直す（音声の壊れ＋テキストの誤カバー両方を修復）。
  // 既定(非resync): 非画像URLの壊れ行のみ対象（サイト全体を安全に修復）。
  const resync = ["1", "true"].includes((url.searchParams.get("resync") || "").toLowerCase());
  const clauses = [];
  const params = [];
  if (resync) {
    if (!writer) return jsonResponse({ error: "resync_requires_writer" }, 400, "no-store");
    clauses.push("writer = ?"); params.push(writer);
  } else {
    clauses.push(BAD_COVER_SQL);
    if (writer) { clauses.push("writer = ?"); params.push(writer); }
  }
  const where = clauses.join(" AND ");
  const rows = ((await env.DB.prepare(
    `SELECT url, image FROM articles WHERE ${where} ORDER BY published DESC LIMIT ?`
  ).bind(...params, limit).all()).results) || [];

  const { healed, blanked, unchanged, skipped } = await processCoverRows(env, rows);
  const remainingBad = (await env.DB.prepare(
    `SELECT COUNT(*) AS n FROM articles WHERE ${BAD_COVER_SQL}${writer ? " AND writer = ?" : ""}`
  ).bind(...(writer ? [writer] : [])).first())?.n ?? 0;
  return jsonResponse({ mode: resync ? "resync" : "bad-only", scanned: rows.length, healed, blanked, unchanged, skipped, remaining_bad: remainingBad }, 200, "no-store");
}

async function backfillStep(env) {
  let feeds = [];
  try {
    const resp = await fetch(FEEDS_URL, { signal: AbortSignal.timeout(15000) });
    if (resp.ok) {
      const payload = await resp.json();
      feeds = Array.isArray(payload.feeds) ? payload.feeds : [];
    }
  } catch (error) {
    // 無言でreturnしない。ここが黙っていたせいで「予算切れでbackfillが走っていない」ことに
    // 1ヶ月気づけなかった。統計にも出ない経路なので、ログだけが唯一の手掛かりになる。
    console.warn("backfill: feeds fetch failed", error);
    return { ok: false, reason: "feeds_fetch_failed" };
  }
  if (!feeds.length) {
    console.warn("backfill: feeds.json returned no feeds (HTTP error or malformed payload)");
    return { ok: false, reason: "no_feeds" };
  }
  const cursor = normalizeCursor(await getMeta(env, "backfill_cursor"), feeds.length);
  const feed = feeds[cursor];
  const { articles, ok } = await fetchArchive(feed);
  // 新規に追加される件数を数える（既存urlを除く）
  let added = 0;
  if (articles.length) {
    const existing = await env.DB.prepare(
      `SELECT url FROM articles WHERE url IN (${articles.map(() => "?").join(",")})`,
    ).bind(...articles.map((a) => a.url)).all();
    const have = new Set((existing.results || []).map((r) => r.url));
    added = articles.filter((a) => !have.has(a.url)).length;
  }
  await upsertArticlesOnly(env, articles);  // 部分取得ぶんも upsert なので入れて損はない

  if (!ok) {
    // 取り損ね＝この書き手はまだ終わっていない。カーソルを進めず次のcronで再試行する。
    // ただし恒久的に失敗する1人でバックフィル全体が詰まらないよう、規定回数で諦めて前進する。
    const misses = (Number(await getMeta(env, "backfill_misses")) || 0) + 1;
    if (misses >= BACKFILL_MAX_MISSES) {
      await setMeta(env, "backfill_cursor", String((cursor + 1) % feeds.length));
      await setMeta(env, "backfill_misses", "0");
    } else {
      await setMeta(env, "backfill_misses", String(misses));
    }
    await bumpBackfillStats(env, articles.length, added, true);
    return { ok: false, reason: "fetch_failed", writer: feed?.name, cursor, misses, articles: articles.length, added };
  }

  await setMeta(env, "backfill_cursor", String((cursor + 1) % feeds.length));
  await setMeta(env, "backfill_misses", "0");
  await bumpBackfillStats(env, articles.length, added, false);
  return { ok: true, writer: feed?.name, cursor, articles: articles.length, added };
}

async function getBackfill(env) {
  // lastRun も返す。フロントの「最終取得」表示はこれ1つで足りるので、
  // 表示のために /api/health（COUNT(*) 全表スキャン）を呼ばずに済む。
  // ここは meta の key 指定読みだけ＝1回あたり数行。
  const [today, yesterday, lastRun] = await Promise.all([
    getBackfillStat(env, 0),
    getBackfillStat(env, -1),
    getMeta(env, "last_run"),
  ]);
  return jsonResponse({ ok: true, today, yesterday, lastRun: lastRun || null }, 200, "no-store");
}

async function runBackfillStep(url, env) {
  const token = url.searchParams.get("token") || "";
  if (!env.DEDUPE_TOKEN || token !== env.DEDUPE_TOKEN) {
    return jsonResponse({ error: "unauthorized" }, 401, "no-store");
  }
  const result = await backfillStep(env);
  return jsonResponse(result, 200, "no-store");
}

// 件数キャッシュ。COUNT(*) は全表スキャンなので【1日1回だけ】走らせる。
// 🔴 fetch 経路からは絶対に呼ばない（呼ぶと障害が再発する）。maintenance tick 専用。
const COUNTS_TTL_MS = 20 * 3600 * 1000; // 20時間。1日1回に落ち着く

async function refreshCountsCache(env) {
  const at = Number(await getMeta(env, "count:at_ms")) || 0;
  if (Date.now() - at < COUNTS_TTL_MS) return false;
  const [articleRow, writerRow, noAudioRow] = await Promise.all([
    env.DB.prepare("SELECT COUNT(*) AS n FROM articles").first(),
    env.DB.prepare("SELECT COUNT(*) AS n FROM writers").first(),
    // includeAudio を付けないアクセス用。ここで数えておかないと、その経路が全表を舐める
    env.DB.prepare("SELECT COUNT(*) AS n FROM articles WHERE is_audio = 0").first(),
  ]);
  const now = Date.now();
  await setMeta(env, "count:articles", String(Number(articleRow?.n || 0)));
  await setMeta(env, "count:writers", String(Number(writerRow?.n || 0)));
  await setMeta(env, "count:articles_noaudio", String(Number(noAudioRow?.n || 0)));
  await setMeta(env, "count:at_ms", String(now));
  await setMeta(env, "count:at", new Date(now).toISOString());
  return true;
}

async function setMeta(env, key, value) {
  await env.DB.prepare(`
    INSERT INTO meta (key, value) VALUES (?, ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value
  `).bind(key, value).run();
}

async function getMeta(env, key) {
  const row = await env.DB.prepare("SELECT value FROM meta WHERE key = ?").bind(key).first();
  return row?.value ?? null;
}

// JSTの日付(YYYY-MM-DD)。offsetDaysで前日等。
function jstDay(offsetDays = 0) {
  const ms = Date.now() + 9 * 3600 * 1000 + offsetDays * 86400 * 1000;
  return new Date(ms).toISOString().slice(0, 10);
}

// 過去記事バックフィルの日次集計（人数=処理した書き手数 / fetched=取得した記事数 / added=新規追加数）
async function bumpBackfillStats(env, fetched, added, failed = false) {
  const key = `backfill:${jstDay(0)}`;
  let cur = {};
  try { cur = JSON.parse((await getMeta(env, key)) || "{}"); } catch { cur = {}; }
  await setMeta(env, key, JSON.stringify({
    writers: (cur.writers || 0) + 1,
    fetched: (cur.fetched || 0) + fetched,
    added: (cur.added || 0) + added,
    // 取り損ねた回数。fetched が伸びないのに failed だけ増えていたら 429 を疑う。
    failed: (cur.failed || 0) + (failed ? 1 : 0),
  }));
}

async function getBackfillStat(env, offsetDays) {
  const day = jstDay(offsetDays);
  // 🔴 `await getMeta(...)` を try の中に入れないこと（2026-09-08 実測で発覚）。
  //    入れると **D1 の失敗まで catch が飲み込み、全項目 0 を `ok:true` / HTTP 200 で返す**。
  //    実測: 14:53〜14:55 に10回 撃って **9回が全部 0**。しかも【昨日の値まで 0】になった
  //    ＝ 過去の確定値が 0 になるのは論理的にありえないので、これは「データ」ではなく「失敗」。
  //    🔑 「測れなかった」を「0件」として返すと、**取り込みが止まった日と見分けが付かない**。
  //    so D1 の失敗はここで投げさせ、上位の catch で 500 にする（＝正直に落ちる）。
  const raw = await getMeta(env, `backfill:${day}`);
  let v = {};
  // JSON が壊れている時だけ {} に倒す（これは「データの形」の話で、読めたかどうかとは別）
  try { v = JSON.parse(raw || "{}"); } catch { v = {}; }
  return { date: day, writers: v.writers || 0, fetched: v.fetched || 0, added: v.added || 0, failed: v.failed || 0 };
}

// 手動バックフィル用: GET /api/ingest?n=5 （60秒スロットル付き）
async function runIngest(url, env) {
  const lastIngest = Number(await getMeta(env, "last_ingest_ms")) || 0;
  const now = Date.now();
  if (now - lastIngest < INGEST_THROTTLE_MS) {
    return jsonResponse({ error: "Throttled. Retry shortly.", retryAfterMs: INGEST_THROTTLE_MS - (now - lastIngest) }, 429, "no-store");
  }
  await setMeta(env, "last_ingest_ms", String(now));
  const n = Math.min(INGEST_MAX, Math.max(1, positiveInt(url.searchParams.get("n"), FEEDS_PER_RUN)));
  const stats = await refreshFeeds(env, n);
  return jsonResponse(stats, 200, "no-store");
}

async function fetchAndParseFeed(feed) {
  const categories = feedCategories(feed);
  if (!feed?.name || !feed?.feed_url || !categories.length) {
    throw new Error("Feed is missing name, feed_url, or categories");
  }
  // Substack が Cloudflare の共有IPを確率的に拒否するため、429は指数バックオフでリトライ
  let response = null;
  let rateLimitRetries = 0;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      response = await fetch(feed.feed_url, {
        headers: {
          "User-Agent": USER_AGENT,
          Accept: "application/rss+xml, application/xml, text/xml",
        },
        signal: AbortSignal.timeout(15000),
      });
      if (response.ok) break;
      if (response.status === 429 && rateLimitRetries < 1 && attempt < 2) {
        // 429は長く粘らず即retry_queue行き。次のcron(10分後)で再挑戦する方がCF共有IPの
        // 429解消を待てて、1回のrun時間も短く保てる（=runが時間制限で殺されず完走できる）。
        await new Promise((resolve) => setTimeout(resolve, 400));
        rateLimitRetries += 1;
        continue;
      }
    } catch (error) {
      if (attempt >= 1) throw error;
      response = null;
    }
    if (attempt === 0) await new Promise((resolve) => setTimeout(resolve, 400));
    else break;
  }
  if (!response || !response.ok) throw new Error(`HTTP ${response ? response.status : "fetch_failed"}`);
  const xml = await response.text();
  const channel = firstTag(xml, "channel");
  if (!channel) throw new Error("RSS channel not found");

  const channelWithoutItems = channel.replace(/<item\b[\s\S]*?<\/item>/gi, "");
  const imageBlock = firstTag(channelWithoutItems, "image");
  const writerUrl = cleanText(firstTag(channelWithoutItems, "link")) || fallbackSiteUrl(feed.feed_url);
  const avatar = cleanText(firstTag(imageBlock, "url"));
  // 書き手名は feeds.json の整形済み name を使う（安定）。RSS の channel title は
  // フェッチ毎に表記ゆれ（記号/空白差）があり、採用すると名前が揺れて重複の原因に
  // なるため使わない。意図的な改名は feeds.json を更新して反映する運用。
  const writerName = feed.name;
  const now = new Date().toISOString();
  const articles = [];

  for (const item of allTags(channel, "item")) {
    const title = cleanText(firstTag(item, "title"));
    const url = cleanText(firstTag(item, "link"));
    // 本文(content:encoded)優先で先頭500字を保存（カテゴリ判定の精度向上。表示はline-clampで省略）
    const excerpt = stripHtml(firstTag(item, "content:encoded") || firstTag(item, "description")).slice(0, 500);
    const hiragana = `${title}${excerpt}`.match(/[ぁ-ゟ]/g) || [];
    if (!title || !url || hiragana.length < 3) continue;

    // カバー画像は media:content / 画像型enclosure / content:encoded から取る（音声/動画の
    // enclosure URL をサムネにしない）。旧実装は先頭enclosureを無条件採用しmp3/mp4を掴んでいた。
    const isAudio = /<enclosure[^>]*type=["']audio/.test(item);
    const date = new Date(cleanText(firstTag(item, "pubDate")));
    articles.push({
      id: await sha256(url),
      url,
      title,
      excerpt,
      image: imageFromFeedItem(item),
      published: Number.isNaN(date.getTime()) ? null : date.toISOString(),
      writer: writerName,
      category: categories[0],
      is_audio: isAudio ? 1 : 0,
    });
  }

  return {
    writer: {
      name: writerName,
      url: writerUrl,
      feed_url: feed.feed_url,
      avatar,
      bio: String(feed.bio || ""),
      categories,
      updated_at: now,
    },
    articles,
  };
}

async function getArticles(url, env) {
  const category = (url.searchParams.get("category") || "").trim();
  const writer = (url.searchParams.get("writer") || "").trim();
  const query = (url.searchParams.get("q") || "").trim();
  const page = positiveInt(url.searchParams.get("page"), 1);
  const limit = Math.min(60, Math.max(1, positiveInt(url.searchParams.get("limit"), 30)));
  const clauses = [];
  const params = [];
  const includeAudio = ["1", "true"].includes((url.searchParams.get("includeAudio") || "").toLowerCase());

  if (!includeAudio) {
    clauses.push("a.is_audio = 0");
  }

  if (category && category !== "すべて") {
    clauses.push("a.category = ?");
    params.push(category);
  }
  if (writer) {
    clauses.push("a.writer = ?");
    params.push(writer);
  }
  if (query) {
    const pattern = `%${escapeLike(query)}%`;
    clauses.push("(a.title LIKE ? ESCAPE '\\' OR a.excerpt LIKE ? ESCAPE '\\' OR a.writer LIKE ? ESCAPE '\\')");
    params.push(pattern, pattern, pattern);
  }

  const where = clauses.length ? ` WHERE ${clauses.join(" AND ")}` : "";
  const offset = (page - 1) * limit;
  // 🔴 絞り込みが無い時の COUNT(*) は全表スキャン（約71,000行）。
  //    フロントの初期表示は includeAudio=1・カテゴリ指定なし＝ここに毎回落ちるため、
  //    ページを開くたびに全表を舐めていた（2026-09-05〜08 の障害の片割れ）。
  //    絞り込みが無い時だけ、1日1回更新している meta のキャッシュを使う。
  // 🔴 キャッシュを使える条件は「絞り込みが無い」だけでは足りない。
  //    includeAudio を付けないアクセス（bot・クローラー・監視はまず付けない）は
  //    clauses に "a.is_audio = 0" が1本入るだけで、そこも全表スキャンになる。
  //    is_audio に index は無い（idx_cat / idx_pub / idx_writer の3本のみ）ので
  //    index を足しても rows read は減らない。＝ この2形だけキャッシュで受ける。
  const cacheKey =
    clauses.length === 0 ? "count:articles"
    : (clauses.length === 1 && clauses[0] === "a.is_audio = 0") ? "count:articles_noaudio"
    : null;
  const [rows, countRow, cachedTotal] = await Promise.all([
    env.DB.prepare(`
      SELECT a.id, a.url, a.title, a.excerpt, a.image, a.published, a.writer, a.category, a.is_audio,
        w.avatar AS avatar, w.url AS writer_url
      FROM articles a
      LEFT JOIN writers w ON a.writer = w.name
      ${where}
      ORDER BY a.published DESC
      LIMIT ? OFFSET ?
    `).bind(...params, limit, offset).all(),
    cacheKey
      ? Promise.resolve(null)
      : env.DB.prepare(`SELECT COUNT(*) AS total FROM articles a${where}`).bind(...params).first(),
    cacheKey ? getMeta(env, cacheKey) : Promise.resolve(null),
  ]);
  let total;
  if (!cacheKey) {
    total = Number(countRow?.total || 0);
  } else if (cachedTotal !== null && cachedTotal !== undefined) {
    total = Number(cachedTotal || 0);
  } else {
    // 🔴 キャッシュが空の窓（デプロイ直後〜最初の maintenance tick）で 0 を返すと
    //    「記事0件」に見える。**無い時に1回だけ数えて埋める**（毎回数えるのとは別）。
    const row = await env.DB.prepare(`SELECT COUNT(*) AS total FROM articles a${where}`).bind(...params).first();
    total = Number(row?.total || 0);
    try { await setMeta(env, cacheKey, String(total)); } catch (error) { console.warn("seed count cache failed", error); }
  }
  return jsonResponse({
    articles: rows.results || [],
    page,
    limit,
    total,
    hasMore: offset + limit < total,
  });
}

// 発見ガチャ（新規発見）: 読み手がカテゴリを選ぶ → 活動中の書き手を「一人一票・等確率ランダム」で
// N人抽選し、各人の最新記事を1本ずつ返す。理念(mckenzie合意)= 順位づけ/優遇なし・人気で重み付け
// しない・エンゲージは床に入れない・活動窓は広め(3ヶ月)・書き手ごと抽選で量産が有利にならない。
async function getDiscover(url, env) {
  if (!env.DB) return jsonResponse({ error: "no_db" }, 500, "no-store");
  const catRaw = (url.searchParams.get("category") || "").trim();
  const category = MASTER_CATEGORIES.has(catRaw) ? catRaw : ""; // "" = おまかせ(全カテゴリ)
  const count = Math.min(8, Math.max(1, positiveInt(url.searchParams.get("count"), 5)));
  const catClause = category ? "AND a.category = ?" : "";
  // 床は「活動中(直近3ヶ月に非音声記事あり)＋実在の書き手」のみ。エンゲージ(反応数)は一切見ない。
  const window = "datetime(a.published) >= datetime('now','-3 months')";

  // 一人一票: 活動中の書き手を等確率で count 人。ORDER BY RANDOM() で人気重み付けなし。
  const writerRows = (await env.DB.prepare(
    `SELECT a.writer AS writer
       FROM articles a
      WHERE a.is_audio = 0 AND ${window} ${catClause}
        AND a.writer IS NOT NULL AND a.writer <> ''
      GROUP BY a.writer
      ORDER BY RANDOM()
      LIMIT ${count}`
  ).bind(...(category ? [category] : [])).all()).results || [];
  const writers = writerRows.map((r) => r.writer).filter(Boolean);
  if (!writers.length) {
    return jsonResponse({ category: category || "おまかせ", articles: [] }, 200, "no-store");
  }

  // 各書き手の最新の非音声記事を1本ずつ（カテゴリ指定時はそのカテゴリ内で）。
  const ph = writers.map(() => "?").join(",");
  const rows = (await env.DB.prepare(
    `SELECT id, url, title, excerpt, image, published, writer, category, avatar, writer_url FROM (
        SELECT a.id, a.url, a.title, a.excerpt, a.image, a.published, a.writer, a.category,
               w.avatar AS avatar, w.url AS writer_url,
               ROW_NUMBER() OVER (PARTITION BY a.writer ORDER BY datetime(a.published) DESC) AS rn
          FROM articles a
          LEFT JOIN writers w ON a.writer = w.name
         WHERE a.is_audio = 0 AND a.writer IN (${ph}) ${catClause}
     ) t WHERE rn = 1`
  ).bind(...writers, ...(category ? [category] : [])).all()).results || [];

  // 書き手はランダム抽選済み・順位づけしない（表示順に意味はない）。
  return jsonResponse({ category: category || "おまかせ", count: rows.length, articles: rows }, 200, "no-store");
}

async function getWriters(url, env) {
  const category = (url.searchParams.get("category") || "").trim();
  const light = ["1", "true"].includes((url.searchParams.get("light") || "").toLowerCase());
  const bioSelect = light ? "substr(COALESCE(bio, ''), 1, 140) AS bio" : "bio";
  const params = [];
  let where = "";
  if (category && category !== "すべて") {
    where = " WHERE categories LIKE ? ESCAPE '\\'";
    params.push(`%${escapeLike(JSON.stringify(category))}%`);
  }

  const [writersResult, latestResult] = await Promise.all([
    env.DB.prepare(`
      SELECT name, url, feed_url, avatar, ${bioSelect}, categories,
        EXISTS(SELECT 1 FROM articles a WHERE a.writer = writers.name AND a.is_audio = 0) AS has_non_audio
      FROM writers${where}
      ORDER BY rowid
    `).bind(...params).all(),
    env.DB.prepare(`
      SELECT writer, title, url, published, is_audio
      FROM (
        SELECT writer, title, url, published, is_audio,
          ROW_NUMBER() OVER (PARTITION BY writer ORDER BY published DESC) AS position
        FROM articles
      )
      WHERE position <= 3
      ORDER BY writer, published DESC
    `).all(),
  ]);

  const latestByWriter = new Map();
  for (const article of latestResult.results || []) {
    if (!latestByWriter.has(article.writer)) latestByWriter.set(article.writer, []);
    latestByWriter.get(article.writer).push({
      title: article.title,
      url: article.url,
      published: article.published,
      is_audio: article.is_audio,
    });
  }
  const writers = (writersResult.results || []).map((writer) => ({
    ...writer,
    categories: parseCategories(writer.categories),
    latest: latestByWriter.get(writer.name) || [],
    hasNonAudio: Boolean(writer.has_non_audio),
  }));
  return jsonResponse({ writers });
}

// 一回限りの重複統合（同一feed_urlで複数行を、記事数が最大の行へ統合）。
// 過去のauto-name期/別取込経路で生じた重複の掃除用。DEDUPE_TOKENで保護。
async function runDedupe(url, env) {
  const token = url.searchParams.get("token") || "";
  if (!env.DEDUPE_TOKEN || token !== env.DEDUPE_TOKEN) {
    return jsonResponse({ error: "unauthorized" }, 401, "no-store");
  }
  const dupFeeds = await env.DB.prepare(
    "SELECT feed_url FROM writers WHERE feed_url IS NOT NULL AND feed_url <> '' GROUP BY feed_url HAVING COUNT(*) > 1"
  ).all();
  let mergedFeeds = 0;
  let deletedRows = 0;
  for (const { feed_url } of dupFeeds.results || []) {
    const rows = await env.DB.prepare("SELECT name FROM writers WHERE feed_url = ?").bind(feed_url).all();
    let keep = null;
    let keepCount = -1;
    const all = [];
    for (const { name } of rows.results || []) {
      const c = await env.DB.prepare("SELECT COUNT(*) AS n FROM articles WHERE writer = ?").bind(name).first();
      const n = Number(c?.n || 0);
      all.push({ name, n });
      if (n > keepCount) { keepCount = n; keep = name; }
    }
    if (!keep) continue;
    const stmts = [];
    for (const { name } of all) {
      if (name === keep) continue;
      stmts.push(env.DB.prepare("UPDATE articles SET writer = ? WHERE writer = ?").bind(keep, name));
      stmts.push(env.DB.prepare("DELETE FROM writers WHERE name = ?").bind(name));
      deletedRows += 1;
    }
    if (stmts.length) { await runBatches(env.DB, stmts); mergedFeeds += 1; }
  }
  return jsonResponse({ ok: true, dupFeeds: (dupFeeds.results || []).length, mergedFeeds, deletedRows }, 200, "no-store");
}

async function applyArticleCategories(url, request, env) {
  const auth = request.headers.get("Authorization") || "";
  const provided = url.searchParams.get("token")
    || (auth.startsWith("Bearer ") ? auth.slice(7) : "");
  if (!env.CLASSIFY_TOKEN || provided !== env.CLASSIFY_TOKEN) {
    return jsonResponse({ error: "unauthorized" }, 401, "no-store");
  }
  let body;
  try {
    body = await request.json();
  } catch {
    return jsonResponse({ error: "invalid_json" }, 400, "no-store");
  }
  const items = body?.items;
  if (!Array.isArray(items) || !items.length) {
    return jsonResponse({ error: "items_required" }, 400, "no-store");
  }
  if (items.length > 5000) {
    return jsonResponse({ error: "too_many_items" }, 413, "no-store");
  }
  const skipped = [];
  const stmts = [];
  for (const item of items) {
    const itemUrl = typeof item?.url === "string" ? item.url : "";
    if (!itemUrl.trim()) {
      skipped.push({ url: itemUrl, reason: "missing_url" });
      continue;
    }
    if (!MASTER_CATEGORIES.has(item?.category)) {
      skipped.push({ url: itemUrl, reason: "invalid_category" });
      continue;
    }
    stmts.push(
      env.DB.prepare("UPDATE articles SET category = ? WHERE url = ?").bind(item.category, item.url),
    );
  }
  await runBatches(env.DB, stmts);
  return jsonResponse({
    ok: true,
    received: items.length,
    applied: stmts.length,
    skipped,
  }, 200, "no-store");
}

// ===== 管理ダッシュボード：認証（自前パスワード→HMAC署名トークン）＋集計API =====
const ADMIN_TOKEN_TTL_MS = 12 * 60 * 60 * 1000;

function adminB64Url(bytesB64) {
  return bytesB64.replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
function adminEncodePayload(obj) {
  return adminB64Url(btoa(unescape(encodeURIComponent(JSON.stringify(obj)))));
}
function adminDecodePayload(payload) {
  const s = payload.replace(/-/g, "+").replace(/_/g, "/");
  return JSON.parse(decodeURIComponent(escape(atob(s + "=".repeat((4 - (s.length % 4)) % 4)))));
}
async function adminHmac(message, secret) {
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey("raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const digest = new Uint8Array(await crypto.subtle.sign("HMAC", key, encoder.encode(message)));
  return adminB64Url(bytesToBase64(digest));
}
async function signAdminToken(env) {
  const payload = adminEncodePayload({ exp: Date.now() + ADMIN_TOKEN_TTL_MS });
  const sig = await adminHmac(payload, env.ADMIN_TOKEN_SECRET || "");
  return `${payload}.${sig}`;
}
async function verifyAdminToken(token, env) {
  if (!token || !env.ADMIN_TOKEN_SECRET) return false;
  const [payload, sig] = String(token).split(".");
  if (!payload || !sig) return false;
  if (sig !== (await adminHmac(payload, env.ADMIN_TOKEN_SECRET))) return false;
  try {
    const { exp } = adminDecodePayload(payload);
    return typeof exp === "number" && Date.now() < exp;
  } catch {
    return false;
  }
}
async function requireAdmin(url, request, env) {
  // 一時開放モード（ADMIN_OPEN=true の間はパスワード無しで集計APIを許可）。
  // 読み取り専用の分析データのみ。運用が固まったら ADMIN_OPEN を外して認証必須に戻す。
  if (env.ADMIN_OPEN === "true") return true;
  const auth = request.headers.get("Authorization") || "";
  const token = auth.startsWith("Bearer ") ? auth.slice(7) : (url.searchParams.get("token") || "");
  return verifyAdminToken(token, env);
}

async function runAdminLogin(request, env) {
  let body = {};
  try { body = await request.json(); } catch { /* noop */ }
  const password = String(body.password || "");
  if (!env.ADMIN_PASSWORD || password !== env.ADMIN_PASSWORD) {
    return jsonResponse({ error: "invalid_password" }, 401, "no-store");
  }
  const token = await signAdminToken(env);
  return jsonResponse({ ok: true, token, expiresInMs: ADMIN_TOKEN_TTL_MS }, 200, "no-store");
}

async function getAdminOverview(url, request, env) {
  if (!(await requireAdmin(url, request, env))) return jsonResponse({ error: "unauthorized" }, 401, "no-store");
  const fromParam = url.searchParams.get("from");
  const toParam = url.searchParams.get("to");
  const includeAudio = ["1", "true"].includes((url.searchParams.get("includeAudio") || "").toLowerCase());
  const audioWhere = includeAudio ? "1 = 1" : "is_audio = 0";
  // 発行物の絞り込み: ?writer=A&writer=B（名前に「,」が入りうるので繰り返しパラメータ）。未指定=全発行物。
  const writerFilter = [...new Set(url.searchParams.getAll("writer").map((v) => v.trim()).filter(Boolean))];
  if (writerFilter.length > 100) return jsonResponse({ error: "too_many_writers" }, 400, "no-store");
  const writerWhere = writerFilter.length ? ` AND writer IN (${writerFilter.map(() => "?").join(",")})` : "";
  const validDate = (value) => {
    if (!value) return true;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
    const date = new Date(`${value}T00:00:00Z`);
    return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
  };
  if (!validDate(fromParam) || !validDate(toParam) || (fromParam && toParam && fromParam > toParam)) {
    return jsonResponse({ error: "invalid_range" }, 400, "no-store");
  }
  const [totalA, totalW, dateRange] = await Promise.all([
    env.DB.prepare(`SELECT COUNT(*) AS n FROM articles WHERE ${audioWhere}`).first(),
    env.DB.prepare(`SELECT COUNT(DISTINCT writer) AS n FROM articles WHERE ${audioWhere}`).first(),
    env.DB.prepare(`
      SELECT MIN(published) AS oldest, MAX(published) AS newest,
        MIN(date(datetime(published, '+9 hours'))) AS oldestJst,
        MAX(date(datetime(published, '+9 hours'))) AS newestJst
      FROM articles WHERE published IS NOT NULL AND ${audioWhere}
    `).first(),
  ]);
  const hasRange = Boolean(fromParam || toParam);
  const resolvedFrom = fromParam || (hasRange ? dateRange?.oldestJst || null : null);
  const resolvedTo = toParam || (hasRange ? dateRange?.newestJst || null : null);
  const rangeWhere = (hasRange
    ? `${audioWhere} AND published IS NOT NULL AND date(datetime(published, '+9 hours')) BETWEEN ? AND ?`
    : audioWhere) + writerWhere;
  const rangeBindings = [
    ...(hasRange ? [resolvedFrom || "0001-01-01", resolvedTo || "9999-12-31"] : []),
    ...writerFilter,
  ];
  const prepareRange = (sql) => {
    const statement = env.DB.prepare(sql);
    return rangeBindings.length ? statement.bind(...rangeBindings) : statement;
  };
  const [byCatArticles, byHour, byDowHour, perDay, perDayWriters, rangeTotal, articleCounts] = await Promise.all([
    prepareRange(`
      SELECT category, COUNT(*) AS n, COUNT(DISTINCT writer) AS writer_n
      FROM articles WHERE category <> '' AND ${rangeWhere}
      GROUP BY category ORDER BY n DESC
    `).all(),
    prepareRange(`
      SELECT CAST(strftime('%H', datetime(published, '+9 hours')) AS INTEGER) AS h, COUNT(*) AS n
      FROM articles WHERE published IS NOT NULL AND ${rangeWhere}
      GROUP BY h ORDER BY h
    `).all(),
    prepareRange(`
      SELECT CAST(strftime('%w', datetime(published, '+9 hours')) AS INTEGER) AS dow,
             CAST(strftime('%H', datetime(published, '+9 hours')) AS INTEGER) AS h,
             COUNT(*) AS n
      FROM articles WHERE published IS NOT NULL AND ${rangeWhere}
      GROUP BY dow, h
    `).all(),
    prepareRange(`
      SELECT date(datetime(published, '+9 hours')) AS d, COUNT(*) AS n
      FROM articles WHERE published IS NOT NULL AND ${rangeWhere}
      GROUP BY d ORDER BY d DESC ${hasRange ? "" : "LIMIT 90"}
    `).all(),
    prepareRange(`
      SELECT date(datetime(published, '+9 hours')) AS d, COUNT(DISTINCT writer) AS n
      FROM articles WHERE published IS NOT NULL AND ${rangeWhere}
      GROUP BY d ORDER BY d DESC ${hasRange ? "" : "LIMIT 90"}
    `).all(),
    prepareRange(`
      SELECT COUNT(*) AS articles, COUNT(DISTINCT writer) AS writers
      FROM articles WHERE ${rangeWhere}
    `).first(),
    prepareRange(`
      SELECT writer, COUNT(*) AS n FROM articles
      WHERE writer IS NOT NULL AND writer <> '' AND ${rangeWhere}
      GROUP BY writer
    `).all(),
  ]);
  const bucketOrder = ["1", "2-5", "6-10", "11-20", "21-50", "51+"];
  const bucketCounts = Object.fromEntries(bucketOrder.map((bucket) => [bucket, 0]));
  for (const row of articleCounts.results || []) {
    const n = Number(row.n || 0);
    const bucket = n === 1 ? "1" : n <= 5 ? "2-5" : n <= 10 ? "6-10" : n <= 20 ? "11-20" : n <= 50 ? "21-50" : "51+";
    bucketCounts[bucket] += 1;
  }
  const hours = Array.from({ length: 24 }, (_, h) => ({ hour: h, count: 0 }));
  for (const r of byHour.results || []) {
    if (r.h >= 0 && r.h < 24) hours[r.h].count = r.n;
  }
  // 曜日(0=日〜6=土, JST)×時間帯(0〜23)のマトリクス。ヒートマップ用。
  const dowHour = Array.from({ length: 7 }, () => Array.from({ length: 24 }, () => 0));
  for (const r of byDowHour.results || []) {
    if (r.dow >= 0 && r.dow < 7 && r.h >= 0 && r.h < 24) dowHour[r.dow][r.h] = r.n;
  }
  let daily = (perDay.results || []).map((r) => ({ date: r.d, articles: r.n })).reverse();
  if (hasRange && resolvedFrom && resolvedTo) {
    const counts = Object.fromEntries(daily.map((row) => [row.date, row.articles]));
    daily = [];
    for (let day = resolvedFrom; day <= resolvedTo;) {
      daily.push({ date: day, articles: counts[day] || 0 });
      const next = new Date(`${day}T00:00:00Z`);
      next.setUTCDate(next.getUTCDate() + 1);
      day = next.toISOString().slice(0, 10);
    }
  }
  let dailyWriters = (perDayWriters.results || []).map((r) => ({ date: r.d, writers: r.n })).reverse();
  if (hasRange && resolvedFrom && resolvedTo) {
    const counts = Object.fromEntries(dailyWriters.map((row) => [row.date, row.writers]));
    dailyWriters = [];
    for (let day = resolvedFrom; day <= resolvedTo;) {
      dailyWriters.push({ date: day, writers: counts[day] || 0 });
      const next = new Date(`${day}T00:00:00Z`);
      next.setUTCDate(next.getUTCDate() + 1);
      day = next.toISOString().slice(0, 10);
    }
  }
  return jsonResponse({
    totals: { articles: totalA?.n || 0, writers: totalW?.n || 0 },
    rangeTotals: { articles: rangeTotal?.articles || 0, writers: rangeTotal?.writers || 0 },
    range: { from: resolvedFrom, to: resolvedTo },
    selectedWriters: writerFilter,
    dateRange: { oldest: dateRange?.oldest || null, newest: dateRange?.newest || null },
    byCategory: (byCatArticles.results || []).map((r) => ({ category: r.category, articles: r.n, writers: r.writer_n || 0 })),
    byHour: hours,
    dowHour,
    perDay: daily,
    perDayWriters: dailyWriters,
    articleCountDistribution: bucketOrder.map((bucket) => ({ bucket, writers: bucketCounts[bucket] })),
  }, 200, "no-store");
}

async function getAdminWriters(url, request, env) {
  if (!(await requireAdmin(url, request, env))) return jsonResponse({ error: "unauthorized" }, 401, "no-store");
  const fromParam = url.searchParams.get("from");
  const toParam = url.searchParams.get("to");
  const includeAudio = ["1", "true"].includes((url.searchParams.get("includeAudio") || "").toLowerCase());
  const audioWhere = includeAudio ? "1 = 1" : "a.is_audio = 0";
  const validDate = (value) => {
    if (!value) return true;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
    const date = new Date(`${value}T00:00:00Z`);
    return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
  };
  if (!validDate(fromParam) || !validDate(toParam) || (fromParam && toParam && fromParam > toParam)) {
    return jsonResponse({ error: "invalid_range" }, 400, "no-store");
  }
  const hasRange = Boolean(fromParam || toParam);
  const dateRange = hasRange ? await env.DB.prepare(`
    SELECT MIN(date(datetime(published, '+9 hours'))) AS oldestJst,
      MAX(date(datetime(published, '+9 hours'))) AS newestJst
    FROM articles a WHERE published IS NOT NULL AND ${audioWhere}
  `).first() : null;
  const resolvedFrom = fromParam || (hasRange ? dateRange?.oldestJst || null : null);
  const resolvedTo = toParam || (hasRange ? dateRange?.newestJst || null : null);
  const periodWhere = hasRange
    ? " AND published IS NOT NULL AND date(datetime(published, '+9 hours')) BETWEEN ? AND ?"
    : "";
  const rangeBindings = hasRange
    ? [resolvedFrom || "0001-01-01", resolvedTo || "9999-12-31"]
    : [];
  const statement = env.DB.prepare(`
    SELECT w.name, w.categories, w.url, w.updated_at,
      (SELECT COUNT(*) FROM articles a WHERE a.writer = w.name AND ${audioWhere}${periodWhere}) AS articleCount,
      (SELECT MIN(published) FROM articles a WHERE a.writer = w.name AND ${audioWhere}${periodWhere}) AS firstArticle,
      (SELECT MAX(published) FROM articles a WHERE a.writer = w.name AND ${audioWhere}${periodWhere}) AS lastArticle
    FROM writers w
    WHERE EXISTS(SELECT 1 FROM articles a WHERE a.writer = w.name AND ${audioWhere}${periodWhere})
    ORDER BY articleCount DESC, w.name
  `);
  const rows = await (rangeBindings.length
    ? statement.bind(...rangeBindings, ...rangeBindings, ...rangeBindings, ...rangeBindings)
    : statement
  ).all();
  return jsonResponse({
    writers: (rows.results || []).map((r) => ({
      name: r.name,
      categories: parseCategories(r.categories),
      url: r.url,
      articleCount: r.articleCount || 0,
      firstArticle: r.firstArticle,
      lastArticle: r.lastArticle,
      updatedAt: r.updated_at,
    })),
  }, 200, "no-store");
}

async function getCategories(env) {
  const [articleRows, writerRows] = await Promise.all([
    env.DB.prepare("SELECT DISTINCT category FROM articles WHERE category <> '' ORDER BY category").all(),
    env.DB.prepare("SELECT categories FROM writers ORDER BY rowid").all(),
  ]);
  const categories = [];
  const seen = new Set();
  for (const writer of writerRows.results || []) {
    for (const category of parseCategories(writer.categories)) {
      if (!seen.has(category)) {
        seen.add(category);
        categories.push(category);
      }
    }
  }
  for (const row of articleRows.results || []) {
    if (row.category && !seen.has(row.category)) {
      seen.add(row.category);
      categories.push(row.category);
    }
  }
  return jsonResponse(categories);
}

async function getHealth(env) {
  // 🔴 ここで COUNT(*) を撃たないこと（2026-09-05〜09-08 の障害の原因）。
  // articles/writers の COUNT(*) は全表スキャンで 1回あたり約73,743行を読む。
  // フロントが表示のたびに /api/health を叩くため、1日 約1.3億行に達し
  // D1 Free tier の日次 行読み上限(5,000,000行/日)を超えて【読みだけが落ちた】。
  // 件数は maintenance tick が1日1回だけ数えて meta に入れる(refreshCountsCache)。
  // ＝ この経路は meta の key 指定読み取りだけで済む。
  const [articlesCached, writersCached, cursor, lastRun, bfToday, bfYest] = await Promise.all([
    getMeta(env, "count:articles"),
    getMeta(env, "count:writers"),
    getMeta(env, "cursor"),
    getMeta(env, "last_run"),
    getBackfillStat(env, 0),
    getBackfillStat(env, -1),
  ]);
  return jsonResponse({
    ok: true,
    articles: Number(articlesCached || 0),
    writers: Number(writersCached || 0),
    countsAt: (await getMeta(env, "count:at")) || null,
    cursor: Number(cursor) || 0,
    lastRun: lastRun || null,
    backfill: { today: bfToday, yesterday: bfYest },
  }, 200, "no-store");
}

function jsonResponse(body, status = 200, cache = "public, max-age=300") {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      ...CORS_HEADERS,
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": cache,
    },
  });
}

async function runBatches(db, statements) {
  for (let index = 0; index < statements.length; index += DB_BATCH_SIZE) {
    await db.batch(statements.slice(index, index + DB_BATCH_SIZE));
  }
}

function normalizeCursor(value, length) {
  const cursor = Number.parseInt(value, 10);
  return Number.isFinite(cursor) && cursor >= 0 ? cursor % length : 0;
}

function positiveInt(value, fallback) {
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function escapeLike(value) {
  return value.replace(/[\\%_]/g, "\\$&");
}

function feedCategories(feed) {
  const value = feed?.categories ?? feed?.category ?? [];
  if (typeof value === "string") return value ? [value] : [];
  return Array.isArray(value) ? value.filter((item) => typeof item === "string" && item) : [];
}

function parseCategories(value) {
  try {
    const parsed = JSON.parse(value || "[]");
    return Array.isArray(parsed) ? parsed.filter((item) => typeof item === "string" && item) : [];
  } catch {
    return [];
  }
}

function firstTag(xml, tag) {
  if (!xml) return "";
  const match = xml.match(new RegExp(`<${tag}\\b[^>]*>([\\s\\S]*?)<\\/${tag}>`, "i"));
  return match?.[1] || "";
}

function allTags(xml, tag) {
  return [...xml.matchAll(new RegExp(`<${tag}\\b[^>]*>([\\s\\S]*?)<\\/${tag}>`, "gi"))]
    .map((match) => match[1]);
}

function cleanText(value) {
  const cdata = String(value || "").replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1");
  return decodeEntities(cdata.replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim());
}

function stripHtml(value) {
  const cdata = String(value || "").replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1");
  const xmlDecoded = decodeEntities(cdata);
  return decodeEntities(xmlDecoded.replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim());
}

function decodeEntities(value) {
  return String(value || "").replace(
    /&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos);/gi,
    (entity, code) => {
      const named = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };
      const lower = code.toLowerCase();
      if (named[lower]) return named[lower];
      const numeric = lower.startsWith("#x")
        ? Number.parseInt(lower.slice(2), 16)
        : Number.parseInt(lower.slice(1), 10);
      return Number.isFinite(numeric) && numeric >= 0 && numeric <= 0x10ffff
        ? String.fromCodePoint(numeric)
        : entity;
    },
  );
}

function stripCdata(value) {
  return String(value || "").replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1").trim();
}

// URLが「画像」らしいか判定。音声/動画ファイル(mp3/mp4, substack-video, podcast/audio API)を明示的に弾く。
function isImageUrl(value) {
  const s = String(value || "");
  if (!s) return false;
  // substackcdn の画像変換URLは中身が動画フレームでも f_jpg 等で画像として配信されるので常に画像扱い
  // （動画postのog:imageはこの形。ラップ内側のsubstack-video.s3で誤爆させないよう先に許可する）。
  if (/substackcdn\.com\/image\//i.test(s)) return true;
  // 生の音声/動画/プレースホルダは弾く
  if (/substack-video\.s3|api\.substack\.com\/(?:feed\/podcast|api\/v1\/audio)|substack\.com\/img\/podcast\/generic|\.(?:mp3|mp4|m4a|mov|wav|aac|ogg)(?:[?#]|$)/i.test(s)) return false;
  return /substack-post-media|images\.unsplash\.com|\/image\/|\.(?:jpe?g|png|webp|gif|avif)(?:[?#]|$)/i.test(s);
}

// archive JSONの1postから実カバー画像を選ぶ。cover_imageは動画postだと動画URLなので、
// podcast_episode_image_url(実サムネ) にフォールバック。どちらも非画像なら空(=アバターfallback)。
function archiveImage(p) {
  for (const cand of [p && p.cover_image, p && p.podcast_episode_image_url]) {
    if (isImageUrl(cand)) return String(cand);
  }
  return "";
}

// URL末尾に埋まった _幅x高 から、細帯(区切り線/バナー)っぽい画像を弾く。判定不能なら通す。
function looksLikeCover(url) {
  const dim = String(url).match(/_(\d{2,5})x(\d{2,5})\.(?:jpe?g|png|webp|gif|avif)/i);
  if (!dim) return true;
  const w = +dim[1], h = +dim[2];
  if (h < 200) return false;                 // 高さ200px未満は区切り/バナーとみなす
  if (w / h > 4 || h / w > 4) return false;   // 極端なアスペクト比も区切り扱い
  return true;
}

// <media:content>/<enclosure> タグ群から「画像」だけを拾う。podcastのenclosure(audio/mpeg)/動画等は弾く。
function pickImageFromTags(tags) {
  for (const tag of tags) {
    const url = (tag.match(/\burl=["']([^"']+)["']/i) || [])[1];
    if (!url) continue;
    const type = (tag.match(/\btype=["']([^"']+)["']/i) || [])[1] || "";
    const medium = (tag.match(/\bmedium=["']([^"']+)["']/i) || [])[1] || "";
    if (/^(?:audio|video)\//i.test(type) || /^(?:audio|video)$/i.test(medium)) continue; // 明示的に非画像
    const isImage =
      /^image\//i.test(type) ||
      /^image$/i.test(medium) ||
      (!type && !medium && /substackcdn\.com\/image\/|substack-post-media|\.(?:jpe?g|png|webp|gif|avif)(?:[?#]|$)/i.test(url));
    if (isImage) return decodeEntities(url);
  }
  return "";
}

// フィードの1<item>からカバー画像URLを取り出す。優先順: media:content → enclosure(画像型のみ) → content:encoded内のカバーimg。
// 音声/動画投稿の enclosure(mp3/mp4) を掴まないよう型判定で弾き、無ければ本文のカバーimgに委ねる（空なら空=アバターfallback）。
function imageFromFeedItem(item) {
  const m1 = pickImageFromTags(item.match(/<media:content\b[^>]*>/gi) || []);
  if (m1) return m1;
  const m2 = pickImageFromTags(item.match(/<enclosure\b[^>]*>/gi) || []);
  if (m2) return m2;
  const ce = item.match(/<content:encoded\b[^>]*>([\s\S]*?)<\/content:encoded>/i);
  if (ce) {
    const html = stripCdata(ce[1]);
    const srcs = (html.match(/<img\b[^>]*\bsrc=["']([^"']+)["']/gi) || [])
      .map((tag) => (tag.match(/\bsrc=["']([^"']+)["']/i) || [])[1])
      .filter(Boolean);
    // カバーは substack-post-media を優先し、細帯バナーは除外。良い候補が無ければ空を返す。
    const media = srcs.filter((s) => /substack-post-media/.test(s));
    const cover = media.find(looksLikeCover) || srcs.find(looksLikeCover) || "";
    if (cover) return decodeEntities(cover);
  }
  return "";
}

function fallbackSiteUrl(feedUrl) {
  try {
    const url = new URL(feedUrl);
    url.pathname = url.pathname.replace(/\/feed\/?$/, "/");
    url.search = "";
    url.hash = "";
    return url.href;
  } catch {
    return feedUrl;
  }
}

async function sha256(value) {
  const bytes = new TextEncoder().encode(value);
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(digest)]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}
