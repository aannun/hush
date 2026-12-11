// Hush push: riceve dall'app "manda questa notifica a questi telefoni" e la consegna.
// Non salva niente. Le chiavi VAPID stanno nei segreti del worker.
import { b64u, sendPush, validSubscription } from "./webpush.js";

const ORIGINS = ["https://aannun.github.io", "http://localhost:8765", "http://localhost:8000"];
const MAX_SUBS = 100;

export default {
  async fetch(req, env) {
    const origin = req.headers.get("Origin") || "";
    const cors = {
      "Access-Control-Allow-Origin": ORIGINS.includes(origin) ? origin : ORIGINS[0],
      "Access-Control-Allow-Methods": "POST, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type",
      Vary: "Origin",
    };
    const json = (obj, status = 200) => new Response(JSON.stringify(obj), {
      status, headers: { ...cors, "Content-Type": "application/json" },
    });

    if (req.method === "OPTIONS") return new Response(null, { headers: cors });
    if (req.method !== "POST" || new URL(req.url).pathname !== "/send") return json({ ok: true, service: "hush-push" });

    let body;
    try { body = await req.json(); } catch { return json({ error: "JSON non valido" }, 400); }

    const subs = (Array.isArray(body.subs) ? body.subs : []).filter(validSubscription).slice(0, MAX_SUBS);
    const p = body.payload || {};
    const payload = JSON.stringify({
      title: String(p.title || "Hush").slice(0, 100),
      body: String(p.body || "").slice(0, 300),
      url: String(p.url || "").slice(0, 200),
      tag: String(p.tag || "").slice(0, 100),
    });
    let vapid;
    try {
      // chiave pubblica = 0x04 || x || y (65 byte); il segreto è solo "d"
      const pub = b64u.dec(env.VAPID_PUBLIC_KEY);
      if (pub.length !== 65 || !env.VAPID_PRIVATE_KEY) throw new Error();
      const privateJwk = {
        kty: "EC", crv: "P-256", d: env.VAPID_PRIVATE_KEY,
        x: b64u.enc(pub.slice(1, 33)), y: b64u.enc(pub.slice(33, 65)),
      };
      vapid = { privateJwk, publicKey: env.VAPID_PUBLIC_KEY, subject: env.VAPID_SUBJECT };
    } catch {
      return json({ error: "Chiave VAPID mancante o non valida sul server" }, 500);
    }

    const results = await Promise.all(subs.map((s) =>
      sendPush(s, payload, vapid).catch((e) => ({ endpoint: s.endpoint, status: 0, detail: e.message }))));

    return json({
      sent: results.filter((r) => r.status >= 200 && r.status < 300).length,
      gone: results.filter((r) => r.status === 404 || r.status === 410).map((r) => r.endpoint),
      errors: results.filter((r) => r.status < 200 || (r.status >= 300 && r.status !== 404 && r.status !== 410))
        .map((r) => ({ status: r.status, detail: r.detail })),
    });
  },
};
