// GitStore search-miss logger (Cloudflare Worker).
// Bindings needed: SEARCHES (KV namespace), READ_KEY (secret), ALLOWED_ORIGIN (text, e.g. https://chandu0394.github.io)
//
// POST /log   {"q":"term"}  -> counts a missed search. Stores only the normalised term, a count and the
//                              number of distinct searchers. No raw IPs, no cookies.
// GET  /top?min=3           -> Authorization: Bearer READ_KEY. Returns terms sorted by distinct searchers.

const TTL = 60 * 60 * 24 * 30; // terms expire after 30 days without new searches
const SEEN_TTL = 60 * 60 * 24 * 7; // a searcher counts once per term per week

function cors(env) {
  return {
    "Access-Control-Allow-Origin": env.ALLOWED_ORIGIN,
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
    "Vary": "Origin",
  };
}

function json(body, status, extra) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...extra },
  });
}

function normalise(q) {
  if (typeof q !== "string") return null;
  const t = q.toLowerCase().normalize("NFKC").replace(/\s+/g, " ").trim();
  if (t.length < 2 || t.length > 40) return null;
  if (!/^[a-z0-9 ._+\-]+$/.test(t)) return null; // no URLs, symbols or markup
  if (/^\d+$/.test(t)) return null;
  return t;
}

async function sha256(text) {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function safeEqual(a, b) {
  if (a.length !== b.length) return false;
  let r = 0;
  for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return r === 0;
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const headers = cors(env);

    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers });

    if (url.pathname === "/log" && request.method === "POST") {
      if (request.headers.get("Origin") !== env.ALLOWED_ORIGIN) return json({ error: "forbidden" }, 403, headers);
      let body;
      try {
        body = await request.json();
      } catch {
        return json({ error: "bad json" }, 400, headers);
      }
      const term = normalise(body && body.q);
      if (!term) return json({ ok: false }, 200, headers); // silently ignore junk

      const ip = request.headers.get("CF-Connecting-IP") || "0";
      const who = (await sha256(env.READ_KEY + "|" + ip)).slice(0, 24);
      const seenKey = `s:${term}:${who}`;
      if (await env.SEARCHES.get(seenKey)) return json({ ok: true }, 200, headers); // already counted

      const key = `t:${term}`;
      const cur = JSON.parse((await env.SEARCHES.get(key)) || '{"d":0}');
      cur.d += 1; // distinct searchers
      cur.last = new Date().toISOString().slice(0, 10);
      await env.SEARCHES.put(key, JSON.stringify(cur), { expirationTtl: TTL });
      await env.SEARCHES.put(seenKey, "1", { expirationTtl: SEEN_TTL });
      return json({ ok: true }, 200, headers);
    }

    if (url.pathname === "/top" && request.method === "GET") {
      const auth = request.headers.get("Authorization") || "";
      if (!safeEqual(auth, `Bearer ${env.READ_KEY}`)) return json({ error: "unauthorized" }, 401);
      const min = Math.max(1, parseInt(url.searchParams.get("min") || "3", 10) || 3);
      const out = [];
      let cursor;
      do {
        const page = await env.SEARCHES.list({ prefix: "t:", cursor });
        for (const k of page.keys) {
          const v = JSON.parse((await env.SEARCHES.get(k.name)) || "{}");
          if (v.d >= min) out.push({ term: k.name.slice(2), searchers: v.d, last: v.last });
        }
        cursor = page.list_complete ? undefined : page.cursor;
      } while (cursor);
      out.sort((a, b) => b.searchers - a.searchers);
      return json({ terms: out.slice(0, 100) }, 200);
    }

    return json({ error: "not found" }, 404);
  },
};
