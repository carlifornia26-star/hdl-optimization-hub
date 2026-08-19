/**
 * HDL Optimization Hub Worker
 * ─────────────────────────────────────────────────────────────
 * Deployed via GitHub Actions (see .github/workflows/deploy.yml) —
 * do not paste this into the Cloudflare dashboard's Quick Edit;
 * edit this file in GitHub and push instead. Does NOT replace or
 * modify _worker.js on the Pages site — this is additive.
 *
 * Bindings (set in wrangler.toml):
 *   DB        - D1 database (articles table)              [optional]
 *   ARTICLES  - KV namespace (used here for caching)       [required for caching]
 *   AI        - Workers AI                                 [required for /api/rag]
 *   CATALOG_API_KEY   - secret, optional (gates /api/v1/catalog if set)
 *   YT_MANIFEST_URL   - env var, optional (for /feed-all.json video items)
 *
 * Every route degrades gracefully (never throws) if an optional
 * binding is missing — it returns a clear message instead of a 500.
 */

const ORIGIN = "https://highdefinitionlearning.pages.dev";
const ALLOWED_HOSTS = new Set(["highdefinitionlearning.pages.dev"]);
const CACHE_TTL = 3600;

const BOT_PATTERNS = [
  "GPTBot", "ChatGPT-User", "OAI-SearchBot", "ClaudeBot", "anthropic-ai",
  "PerplexityBot", "Perplexity-User", "Google-Extended", "Googlebot",
  "Bingbot", "CCBot", "Bytespider", "Amazonbot", "Applebot-Extended",
  "cohere-ai", "Meta-ExternalAgent", "Diffbot"
];

function corsHeaders() {
  return {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, x-api-key",
  };
}

function json(data, status = 200, extra = {}) {
  return new Response(JSON.stringify(data, null, 2), {
    status,
    headers: {
      "Content-Type": "application/json; charset=UTF-8",
      "Cache-Control": "public, max-age=300",
      ...corsHeaders(),
      ...extra,
    },
  });
}

function text(body, status = 200, contentType = "text/plain; charset=UTF-8", extra = {}) {
  return new Response(body, {
    status,
    headers: { "Content-Type": contentType, ...corsHeaders(), ...extra },
  });
}

function errorJson(message, status = 400) {
  return json({ error: message }, status);
}

function matchBot(ua) {
  if (!ua) return null;
  for (const b of BOT_PATTERNS) {
    if (ua.includes(b)) return b;
  }
  return null;
}

async function logBotHit(env, botName, path) {
  if (!env.ARTICLES || !botName) return;
  try {
    const day = new Date().toISOString().slice(0, 10);
    const key = `botstat:${day}:${botName}`;
    const current = await env.ARTICLES.get(key);
    const count = current ? parseInt(current, 10) + 1 : 1;
    await env.ARTICLES.put(key, String(count), { expirationTtl: 60 * 60 * 24 * 45 });
  } catch (e) {}
}

async function fetchOrigin(path) {
  return fetch(ORIGIN + path, { headers: { "User-Agent": "HDL-Optimization-Hub-Worker/1.0" } });
}

function safeUrl(raw) {
  try {
    const u = new URL(raw);
    if (!ALLOWED_HOSTS.has(u.hostname)) return null;
    return u;
  } catch (e) {
    return null;
  }
}

function extractJsonLd(html) {
  const blocks = [];
  const re = /<script[^>]+type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi;
  let m;
  while ((m = re.exec(html)) !== null) {
    const raw = m[1].trim();
    try {
      blocks.push({ valid: true, data: JSON.parse(raw) });
    } catch (e) {
      blocks.push({ valid: false, error: e.message, raw_preview: raw.slice(0, 200) });
    }
  }
  return blocks;
}

function extractImgsMissingAlt(html) {
  const missing = [];
  const re = /<img\b[^>]*>/gi;
  let m;
  while ((m = re.exec(html)) !== null) {
    const tag = m[0];
    const hasAlt = /\balt\s*=\s*["'][^"']*["']/i.test(tag);
    if (!hasAlt) missing.push(tag.slice(0, 160));
  }
  return missing;
}

function headingOutline(html) {
  const headings = [];
  const re = /<h([1-6])[^>]*>([\s\S]*?)<\/h\1>/gi;
  let m;
  while ((m = re.exec(html)) !== null) {
    const level = parseInt(m[1], 10);
    const textContent = m[2].replace(/<[^>]+>/g, "").trim().slice(0, 80);
    headings.push({ level, text: textContent });
  }
  const issues = [];
  let prev = 0;
  for (const h of headings) {
    if (prev && h.level > prev + 1) {
      issues.push(`Heading level jumps from h${prev} to h${h.level} ("${h.text}")`);
    }
    prev = h.level;
  }
  return { headings, issues };
}

async function getCatalog(env) {
  const cacheKey = "cache:catalog.json";
  if (env.ARTICLES) {
    const cached = await env.ARTICLES.get(cacheKey);
    if (cached) return JSON.parse(cached);
  }
  const res = await fetchOrigin("/catalog.json");
  if (!res.ok) return null;
  const data = await res.json();
  if (env.ARTICLES) {
    await env.ARTICLES.put(cacheKey, JSON.stringify(data), { expirationTtl: CACHE_TTL });
  }
  return data;
}

async function getFacts(env) {
  const cacheKey = "cache:canonical-facts.json";
  if (env.ARTICLES) {
    const cached = await env.ARTICLES.get(cacheKey);
    if (cached) return JSON.parse(cached);
  }
  const res = await fetchOrigin("/canonical-facts.json");
  if (!res.ok) return null;
  const data = await res.json();
  if (env.ARTICLES) {
    await env.ARTICLES.put(cacheKey, JSON.stringify(data), { expirationTtl: CACHE_TTL });
  }
  return data;
}

async function handleFacts(env) {
  const facts = await getFacts(env);
  if (!facts) return errorJson("canonical-facts.json unavailable from origin", 502);
  return json(
    {
      source: ORIGIN + "/canonical-facts.json",
      version: facts.updated || null,
      retrieved_at: new Date().toISOString(),
      facts: facts.facts || facts,
    },
    200,
    { ETag: `"${facts.updated || "unknown"}"`, "Last-Modified": new Date().toUTCString() }
  );
}

async function handleAnswers(env) {
  const facts = await getFacts(env);
  const catalog = await getCatalog(env);
  if (!facts || !catalog) return errorJson("source data unavailable from origin", 502);
  const f = facts.facts || facts;
  const answers = [
    { question: "How many books does HDL Group publish?", answer: `HDL Group currently publishes ${f.book_count || catalog.books.length} ebooks.` },
    { question: "Where can I buy HDL Group books?", answer: f.distribution || "Google Play Books exclusively." },
    { question: "How do I contact HDL Group?", answer: `Email ${f.contact_email || catalog.contact}.` },
    { question: "How many languages are HDL Group's books available in?", answer: `The site is available in ${f.language_variants || "30+"} language variants.` },
  ];
  for (const b of catalog.books) {
    answers.push({
      question: `How much does "${b.title}" cost?`,
      answer: `${b.title} is ${b.price_display || "$" + b.price_usd + " USD"}, available at ${b.buy_url}.`,
    });
  }
  return json({ source: "derived from canonical-facts.json + catalog.json (no fabricated content)", answers });
}

const SCHEMA_PAGES = ["/", "/about.html", "/faq.html", "/age-one-standard-edition.html", "/hdl-support.html"];
async function handleSchemaAggregate(env) {
  const cacheKey = "cache:schema-aggregate";
  if (env.ARTICLES) {
    const cached = await env.ARTICLES.get(cacheKey);
    if (cached) return json(JSON.parse(cached));
  }
  const results = {};
  for (const p of SCHEMA_PAGES) {
    try {
      const res = await fetchOrigin(p);
      if (!res.ok) { results[p] = { error: `origin returned ${res.status}` }; continue; }
      const html = await res.text();
      results[p] = extractJsonLd(html);
    } catch (e) {
      results[p] = { error: e.message };
    }
  }
  const payload = { generated_at: new Date().toISOString(), pages: results };
  if (env.ARTICLES) await env.ARTICLES.put(cacheKey, JSON.stringify(payload), { expirationTtl: CACHE_TTL });
  return json(payload);
}

async function handleSchemaValidate(url, env) {
  const target = url.searchParams.get("url");
  if (!target) return errorJson("missing ?url= parameter");
  const safe = safeUrl(target);
  if (!safe) return errorJson("url must be on highdefinitionlearning.pages.dev");
  const res = await fetch(safe.toString());
  if (!res.ok) return errorJson(`could not fetch target url (status ${res.status})`, 502);
  const html = await res.text();
  const blocks = extractJsonLd(html);
  const invalid = blocks.filter((b) => !b.valid);
  return json({
    url: safe.toString(),
    total_blocks: blocks.length,
    valid_blocks: blocks.length - invalid.length,
    invalid_blocks: invalid,
    all_blocks: blocks,
  });
}

async function handleIndexHealth(env) {
  const cacheKey = "cache:index-health";
  if (env.ARTICLES) {
    const cached = await env.ARTICLES.get(cacheKey);
    if (cached) return json(JSON.parse(cached));
  }
  const res = await fetchOrigin("/sitemap.xml");
  if (!res.ok) return errorJson("could not fetch sitemap.xml from origin", 502);
  const xml = await res.text();
  const urls = [...xml.matchAll(/<loc>([^<]+)<\/loc>/g)].map((m) => m[1]).slice(0, 40);
  const checks = [];
  for (const u of urls) {
    try {
      const r = await fetch(u, { method: "HEAD" });
      checks.push({ url: u, status: r.status, ok: r.ok });
    } catch (e) {
      checks.push({ url: u, status: null, ok: false, error: e.message });
    }
  }
  const broken = checks.filter((c) => !c.ok);
  const payload = {
    checked: checks.length,
    of_total_in_sitemap: [...xml.matchAll(/<loc>/g)].length,
    note: checks.length < [...xml.matchAll(/<loc>/g)].length ? "checked a capped sample due to Worker subrequest limits" : "checked all",
    broken_count: broken.length,
    broken,
    checked_at: new Date().toISOString(),
  };
  if (env.ARTICLES) await env.ARTICLES.put(cacheKey, JSON.stringify(payload), { expirationTtl: 6 * 3600 });
  return json(payload);
}

function cosineSim(a, b) {
  let dot = 0, na = 0, nb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  return dot / (Math.sqrt(na) * Math.sqrt(nb) || 1);
}

function buildChunks(catalog, facts) {
  const chunks = [];
  const f = facts.facts || facts;
  chunks.push({
    id: "org",
    text: `High Definition Learning Group is a digital publishing house founded ${f.founded || "in 2024"}. Distribution: ${f.distribution || "Google Play Books exclusively"}. Contact: ${f.contact_email || catalog.contact}.`,
    source: ORIGIN + "/about.html",
  });
  for (const b of catalog.books) {
    chunks.push({
      id: b.id,
      text: `${b.title} — category: ${b.category}. Price: ${b.price_display || "$" + b.price_usd + " USD"}. Available on Google Play Books at ${b.buy_url}.`,
      source: b.info_url,
    });
  }
  return chunks;
}

async function handleRag(url, env) {
  const q = url.searchParams.get("q");
  if (!q) return errorJson("missing ?q= parameter");
  if (!env.AI) return errorJson("Workers AI binding not configured on this Worker", 501);

  const catalog = await getCatalog(env);
  const facts = await getFacts(env);
  if (!catalog || !facts) return errorJson("source data unavailable from origin", 502);

  const version = `${catalog.updated || ""}:${facts.updated || ""}`;
  const embCacheKey = "cache:rag-embeddings";
  let cached = null;
  if (env.ARTICLES) {
    const raw = await env.ARTICLES.get(embCacheKey);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (parsed.version === version) cached = parsed;
    }
  }

  const chunks = buildChunks(catalog, facts);
  let chunkVectors;
  if (cached) {
    chunkVectors = cached.vectors;
  } else {
    const embedRes = await env.AI.run("@cf/baai/bge-base-en-v1.5", { text: chunks.map((c) => c.text) });
    chunkVectors = embedRes.data;
    if (env.ARTICLES) {
      await env.ARTICLES.put(embCacheKey, JSON.stringify({ version, vectors: chunkVectors }), { expirationTtl: 6 * 3600 });
    }
  }

  const queryEmbedRes = await env.AI.run("@cf/baai/bge-base-en-v1.5", { text: [q] });
  const queryVector = queryEmbedRes.data[0];

  const ranked = chunks
    .map((c, i) => ({ ...c, score: cosineSim(queryVector, chunkVectors[i]) }))
    .sort((a, b) => b.score - a.score)
    .slice(0, 3);

  return json({
    query: q,
    results: ranked.map((r) => ({ text: r.text, source: r.source, relevance_score: Math.round(r.score * 1000) / 1000 })),
    note: "Ranked by embedding similarity over real catalog/facts data — no generated or fabricated content.",
  });
}

async function handleEntities(env) {
  const catalog = await getCatalog(env);
  const facts = await getFacts(env);
  if (!catalog || !facts) return errorJson("source data unavailable from origin", 502);
  const f = facts.facts || facts;
  const org = {
    "@type": "Organization",
    "@id": ORIGIN + "/#organization",
    name: catalog.publisher,
    url: catalog.website,
    email: catalog.contact,
    foundingDate: f.founded || undefined,
  };
  const books = catalog.books.map((b) => ({
    "@type": "Book",
    "@id": b.info_url + "#book",
    name: b.title,
    category: b.category,
    url: b.info_url,
    publisher: { "@id": org["@id"] },
    offers: { "@type": "Offer", price: b.price_usd, priceCurrency: "USD", url: b.buy_url, availability: b.availability },
  }));
  return json({ organization: org, books, relationship: "publisher -> publishes -> book (one-directional, per-title)" });
}

async function handleGraphTtl(env) {
  const catalog = await getCatalog(env);
  if (!catalog) return errorJson("catalog.json unavailable from origin", 502);
  const lines = [
    "@prefix schema: <https://schema.org/> .",
    "@prefix hdl: <" + ORIGIN + "/#> .",
    "",
    "hdl:organization a schema:Organization ;",
    `  schema:name "${catalog.publisher}" ;`,
    `  schema:url <${catalog.website}> ;`,
    `  schema:email "${catalog.contact}" .`,
    "",
  ];
  for (const b of catalog.books) {
    const safeId = b.id.replace(/[^a-zA-Z0-9-]/g, "");
    lines.push(`hdl:${safeId} a schema:Book ;`);
    lines.push(`  schema:name "${b.title.replace(/"/g, "'")}" ;`);
    lines.push(`  schema:url <${b.info_url}> ;`);
    lines.push(`  schema:publisher hdl:organization ;`);
    lines.push(`  schema:offers [ a schema:Offer ; schema:price "${b.price_usd}" ; schema:priceCurrency "USD" ] .`);
    lines.push("");
  }
  return text(lines.join("\n"), 200, "text/turtle; charset=UTF-8");
}

async function handleFeedJson(env) {
  if (!env.DB) {
    return json({ version: "https://jsonfeed.org/version/1.1", title: "HDL Group Articles", home_page_url: ORIGIN, items: [], note: "D1 (DB) binding not configured on this Worker." });
  }
  try {
    const rows = await env.DB.prepare(
      "SELECT lang, slug, title, summary, created_at FROM articles WHERE lang = 'en' ORDER BY created_at DESC LIMIT 30"
    ).all();
    const items = (rows.results || []).map((r) => ({
      id: `${ORIGIN}/articles/${r.lang}/${r.slug}`,
      url: `${ORIGIN}/articles/${r.lang}/${r.slug}`,
      title: r.title,
      summary: r.summary,
      date_published: r.created_at,
    }));
    return json({
      version: "https://jsonfeed.org/version/1.1",
      title: "HDL Group Articles",
      home_page_url: ORIGIN,
      feed_url: null,
      items,
    });
  } catch (e) {
    return errorJson("D1 query failed: " + e.message, 502);
  }
}

async function handleFeedAll(env) {
  const items = [];
  if (env.DB) {
    try {
      const rows = await env.DB.prepare(
        "SELECT lang, slug, title, summary, created_at FROM articles WHERE lang = 'en' ORDER BY created_at DESC LIMIT 20"
      ).all();
      for (const r of rows.results || []) {
        items.push({
          type: "article",
          id: `${ORIGIN}/articles/${r.lang}/${r.slug}`,
          url: `${ORIGIN}/articles/${r.lang}/${r.slug}`,
          title: r.title,
          date_published: r.created_at,
        });
      }
    } catch (e) {}
  }
  if (env.YT_MANIFEST_URL) {
    try {
      const vRes = await fetch(env.YT_MANIFEST_URL);
      if (vRes.ok) {
        const manifest = await vRes.json();
        const videos = Array.isArray(manifest) ? manifest : manifest.videos || [];
        for (const v of videos.slice(0, 20)) {
          items.push({
            type: "video",
            id: v.video_id,
            url: v.page_url || `https://youtube.com/watch?v=${v.video_id}`,
            title: v.title,
            date_published: v.published_at,
          });
        }
      }
    } catch (e) {}
  }
  items.sort((a, b) => new Date(b.date_published || 0) - new Date(a.date_published || 0));
  return json({ version: "https://jsonfeed.org/version/1.1", title: "HDL Group — Articles & Videos", home_page_url: ORIGIN, items });
}

function handleOpenApi() {
  const spec = {
    openapi: "3.1.0",
    info: { title: "HDL Optimization Hub API", version: "1.0.0", contact: { email: "carlifornia26@gmail.com" } },
    servers: [{ url: "https://REPLACE-WITH-THIS-WORKER-URL.workers.dev" }],
    paths: {
      "/api/facts": { get: { summary: "Versioned canonical facts", responses: { "200": { description: "OK" } } } },
      "/api/answers": { get: { summary: "Structured quick answers", responses: { "200": { description: "OK" } } } },
      "/api/rag": { get: { summary: "Semantic search over site content", parameters: [{ name: "q", in: "query", required: true, schema: { type: "string" } }], responses: { "200": { description: "OK" } } } },
      "/api/entities": { get: { summary: "Entity relationship graph", responses: { "200": { description: "OK" } } } },
      "/api/v1/catalog": { get: { summary: "Public book catalog", security: [{ ApiKeyAuth: [] }], responses: { "200": { description: "OK" }, "429": { description: "Rate limited" } } } },
      "/api/voice": { get: { summary: "Short spoken-style answer", parameters: [{ name: "q", in: "query", required: true, schema: { type: "string" } }], responses: { "200": { description: "OK" } } } },
    },
    components: { securitySchemes: { ApiKeyAuth: { type: "apiKey", in: "header", name: "x-api-key" } } },
  };
  return json(spec);
}

async function handleCatalogApi(request, env) {
  if (env.CATALOG_API_KEY) {
    const key = request.headers.get("x-api-key");
    if (key !== env.CATALOG_API_KEY) return errorJson("invalid or missing x-api-key", 401);
  } else if (env.ARTICLES) {
    const ip = request.headers.get("CF-Connecting-IP") || "unknown";
    const hour = new Date().toISOString().slice(0, 13);
    const rlKey = `ratelimit:catalog:${ip}:${hour}`;
    const current = await env.ARTICLES.get(rlKey);
    const count = current ? parseInt(current, 10) : 0;
    if (count >= 60) return errorJson("rate limit exceeded (60 requests/hour without an API key)", 429);
    await env.ARTICLES.put(rlKey, String(count + 1), { expirationTtl: 3600 });
  }
  const catalog = await getCatalog(env);
  if (!catalog) return errorJson("catalog.json unavailable from origin", 502);
  return json(catalog);
}

async function handleCrawlerStats(env) {
  if (!env.ARTICLES) return errorJson("KV (ARTICLES) binding not configured on this Worker", 501);
  const { keys } = await env.ARTICLES.list({ prefix: "botstat:" });
  const stats = {};
  for (const k of keys.slice(0, 500)) {
    const parts = k.name.split(":");
    const bot = parts.slice(2).join(":");
    const val = await env.ARTICLES.get(k.name);
    stats[bot] = (stats[bot] || 0) + (parseInt(val, 10) || 0);
  }
  return json({ note: "AI/search-bot hits observed by this Worker since deployment (rolling ~45 days)", totals_by_bot: stats });
}

async function handleVoice(url, env, request) {
  const q = (url.searchParams.get("q") || "").toLowerCase();
  if (!q) return errorJson("missing ?q= parameter");
  const catalog = await getCatalog(env);
  const facts = await getFacts(env);
  if (!catalog || !facts) return errorJson("source data unavailable from origin", 502);
  const f = facts.facts || facts;

  let answer = null;
  const priceMatch = catalog.books.find((b) => q.includes(b.title.toLowerCase().split(":")[0].toLowerCase()) || q.includes(b.id.replace(/-/g, " ")));
  if (priceMatch && (q.includes("price") || q.includes("cost") || q.includes("how much"))) {
    answer = `${priceMatch.title} costs ${priceMatch.price_display || "$" + priceMatch.price_usd}, on Google Play Books.`;
  } else if (q.includes("how many book")) {
    answer = `HDL Group publishes ${f.book_count || catalog.books.length} ebooks.`;
  } else if (q.includes("contact") || q.includes("email")) {
    answer = `You can reach HDL Group at ${f.contact_email || catalog.contact}.`;
  } else if (q.includes("where") && q.includes("buy")) {
    answer = f.distribution || "HDL Group books are sold on Google Play Books.";
  } else {
    answer = `HDL Group publishes ${catalog.books.length} ebooks, sold on Google Play Books. Ask about a specific title for pricing.`;
  }

  const accept = request.headers.get("Accept") || "";
  if (accept.includes("ssml") || url.searchParams.get("format") === "ssml") {
    return text(`<speak>${answer}</speak>`, 200, "application/ssml+xml; charset=UTF-8");
  }
  return json({ query: q, answer, word_count: answer.split(/\s+/).length });
}

const MCP_TOOLS = [
  {
    name: "get_catalog",
    description: "Return the full HDL Group book catalog (title, price, category, buy/info URLs).",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "get_book_price",
    description: "Return the current price and buy link for a single book by id.",
    inputSchema: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
  },
  {
    name: "check_availability",
    description: "Return the schema.org availability status for a book by id.",
    inputSchema: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
  },
];

async function callMcpTool(name, args, env) {
  const catalog = await getCatalog(env);
  if (!catalog) throw new Error("catalog.json unavailable from origin");
  if (name === "get_catalog") return catalog.books;
  if (name === "get_book_price") {
    const b = catalog.books.find((x) => x.id === (args && args.id));
    if (!b) throw new Error(`no book with id "${args && args.id}"`);
    return { id: b.id, title: b.title, price_display: b.price_display, buy_url: b.buy_url };
  }
  if (name === "check_availability") {
    const b = catalog.books.find((x) => x.id === (args && args.id));
    if (!b) throw new Error(`no book with id "${args && args.id}"`);
    return { id: b.id, availability: b.availability };
  }
  throw new Error(`unknown tool "${name}"`);
}

async function handleMcp(request, env) {
  if (request.method === "GET") {
    return json({
      protocol_note: "Lightweight MCP-compatible tool manifest served over plain HTTP (JSON-RPC 2.0 on POST). Not a full stdio/SSE MCP transport.",
      tools: MCP_TOOLS,
    });
  }
  let body;
  try {
    body = await request.json();
  } catch (e) {
    return errorJson("invalid JSON body", 400);
  }
  const { id, method, params } = body || {};
  try {
    if (method === "tools/list") {
      return json({ jsonrpc: "2.0", id, result: { tools: MCP_TOOLS } });
    }
    if (method === "tools/call") {
      const result = await callMcpTool(params && params.name, params && params.arguments, env);
      return json({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: JSON.stringify(result) }] } });
    }
    return json({ jsonrpc: "2.0", id, error: { code: -32601, message: "method not found" } }, 404);
  } catch (e) {
    return json({ jsonrpc: "2.0", id, error: { code: -32000, message: e.message } }, 500);
  }
}

async function handleA11yAudit(url) {
  const target = url.searchParams.get("url");
  if (!target) return errorJson("missing ?url= parameter");
  const safe = safeUrl(target);
  if (!safe) return errorJson("url must be on highdefinitionlearning.pages.dev");
  const res = await fetch(safe.toString());
  if (!res.ok) return errorJson(`could not fetch target url (status ${res.status})`, 502);
  const html = await res.text();
  const missingAlt = extractImgsMissingAlt(html);
  const outline = headingOutline(html);
  return json({
    url: safe.toString(),
    images_missing_alt: missingAlt.length,
    missing_alt_samples: missingAlt.slice(0, 10),
    heading_count: outline.headings.length,
    heading_order_issues: outline.issues,
    checked_at: new Date().toISOString(),
  });
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const path = url.pathname;

    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: corsHeaders() });
    }

    const bot = matchBot(request.headers.get("User-Agent"));
    if (bot) ctx.waitUntil(logBotHit(env, bot, path));

    try {
      if (path === "/api/facts") return await handleFacts(env);
      if (path === "/api/answers") return await handleAnswers(env);
      if (path === "/api/schema") return await handleSchemaAggregate(env);
      if (path === "/api/schema-validate") return await handleSchemaValidate(url, env);
      if (path === "/api/index-health") return await handleIndexHealth(env);
      if (path === "/api/rag") return await handleRag(url, env);
      if (path === "/api/entities") return await handleEntities(env);
      if (path === "/api/graph.ttl") return await handleGraphTtl(env);
      if (path === "/feed.json") return await handleFeedJson(env);
      if (path === "/feed-all.json") return await handleFeedAll(env);
      if (path === "/api/openapi.json") return handleOpenApi();
      if (path === "/api/v1/catalog") return await handleCatalogApi(request, env);
      if (path === "/api/crawler-stats") return await handleCrawlerStats(env);
      if (path === "/api/voice") return await handleVoice(url, env, request);
      if (path === "/mcp") return await handleMcp(request, env);
      if (path === "/api/a11y-audit") return await handleA11yAudit(url);

      if (path === "/" || path === "") {
        return json({
          name: "HDL Optimization Hub Worker",
          endpoints: [
            "/api/facts", "/api/answers", "/api/schema", "/api/schema-validate?url=",
            "/api/index-health", "/api/rag?q=", "/api/entities", "/api/graph.ttl",
            "/feed.json", "/feed-all.json", "/api/openapi.json", "/api/v1/catalog",
            "/api/crawler-stats", "/api/voice?q=", "/mcp", "/api/a11y-audit?url=",
          ],
        });
      }

      return errorJson("not found", 404);
    } catch (e) {
      return errorJson("internal error: " + e.message, 500);
    }
  },
};
