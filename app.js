import { initializeApp } from "https://www.gstatic.com/firebasejs/10.12.2/firebase-app.js";
import {
  getDatabase, ref, onValue, set, update, remove, runTransaction,
} from "https://www.gstatic.com/firebasejs/10.12.2/firebase-database.js";
import { firebaseConfig, pushConfig } from "./config.js";

/* ------------------------------------------------------------------ *
 * Hush: decisioni di gruppo all'unanimità, in segreto.
 *
 * Struttura dati (Firebase Realtime Database):
 *   groups/{gid}/name
 *   groups/{gid}/members/{mid}            { name, joinedAt, push:{deviceId: subscription} }
 *   groups/{gid}/options/{oid}            { emoji, label, order }
 *   groups/{gid}/events/{eid}             { title, when, participants:{mid:true},
 *                                           createdBy, createdAt, decided:{oid:ts} }
 *   groups/{gid}/votes/{eid}/{oid}/{key}  true
 *
 * key = hash(gid, eid, oid, mid): chi guarda il database vede codici, non nomi.
 * C'è unanimità quando esiste il codice di ogni partecipante.
 * ------------------------------------------------------------------ */

const APP = "Hush";
const EXPIRE_MS = 24 * 3600e3;          // gli eventi spariscono (con i voti) 24 h dopo l'orario
const DEFAULT_OPTIONS = [
  { emoji: "🚫", label: "Annulliamo" },
  { emoji: "🌙", label: "Chiudiamo prima" },
  { emoji: "🔄", label: "Cambiamo programma" },
  { emoji: "⏰", label: "Rimandiamo" },
];
const GID_RE = /^[a-z0-9]{16,40}$/;
const EID_RE = /^[a-z0-9]{6,24}$/;
const FORM_VIEWS = new Set(["create", "join", "eventForm", "settings"]);

const $app = document.getElementById("app");
const configured = firebaseConfig?.databaseURL && !String(firebaseConfig.databaseURL).includes("INSERISCI");
const db = configured ? getDatabase(initializeApp(firebaseConfig)) : null;

const all = {};          // gid -> dati del gruppo (undefined = caricamento, null = non esiste)
const subs = new Map();  // gid -> funzione per smettere di ascoltare
const S = { r: { v: "home" }, rendered: false, token: 0, modalOpen: false };

/* ---------------- memoria locale (solo su questo telefono) ---------------- */

const LS_GROUPS = "hush.groups";
const LS_SEEN = "hush.seen";
const load = (k, d) => { try { return JSON.parse(localStorage.getItem(k)) ?? d; } catch { return d; } };
const save = (k, v) => localStorage.setItem(k, JSON.stringify(v));
const myGroups = () => load(LS_GROUPS, {});
function rememberGroup(gid, mid, name) {
  const g = myGroups(); g[gid] = { mid, name }; save(LS_GROUPS, g);
}
function forgetGroup(gid) {
  const g = myGroups(); delete g[gid]; save(LS_GROUPS, g);
  subs.get(gid)?.(); subs.delete(gid); delete all[gid];
}
function myMid(gid) {
  const mid = myGroups()[gid]?.mid;
  return mid && all[gid]?.members?.[mid] ? mid : null;
}
(function pruneSeen() {
  const s = load(LS_SEEN, {}), cut = Date.now() - 60 * 24 * 3600e3;
  for (const k in s) if (s[k] < cut) delete s[k];
  save(LS_SEEN, s);
})();

/* ---------------- utilità ---------------- */

const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) =>
  ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

function rid(n) {
  const a = "abcdefghijkmnpqrstuvwxyz23456789";
  return [...crypto.getRandomValues(new Uint8Array(n))].map((x) => a[x % a.length]).join("");
}

const keyCache = new Map();
async function voteKey(gid, eid, oid, mid) {
  const s = `hush|${gid}|${eid}|${oid}|${mid}`;
  if (keyCache.has(s)) return keyCache.get(s);
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  const k = [...new Uint8Array(buf)].slice(0, 12).map((b) => b.toString(16).padStart(2, "0")).join("");
  keyCache.set(s, k);
  return k;
}

const fmtDate = (ms) => new Date(ms).toLocaleString("it-IT",
  { weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
const toLocalInput = (ms) => new Date(ms - new Date(ms).getTimezoneOffset() * 60000).toISOString().slice(0, 16);
function nextHour() { const d = new Date(); d.setMinutes(0, 0, 0); d.setHours(d.getHours() + 1); return d.getTime(); }

const sortedOptions = (d) => Object.entries(d?.options || {}).sort((a, b) => (a[1].order ?? 0) - (b[1].order ?? 0));
const sortedMembers = (d) => Object.entries(d?.members || {}).sort((a, b) => a[1].name.localeCompare(b[1].name, "it"));
const participantsOf = (d, e) => Object.keys(e?.participants || {}).filter((m) => d?.members?.[m]);
const optionText = (d, oid) => { const o = d?.options?.[oid]; return o ? `${o.emoji} ${o.label}` : "✅ Decisione presa"; };

function go(h) { if (location.hash === h) route(); else location.hash = h; }

function toast(msg) {
  const t = document.createElement("div");
  t.className = "toast"; t.textContent = msg;
  document.body.appendChild(t);
  setTimeout(() => t.remove(), 2400);
}

const inviteUrl = (gid) => `${location.origin}${location.pathname}#/join/${gid}`;

// Aperta dalla schermata Home? Su iPhone l'app e Safari hanno memorie separate
// e i link si aprono sempre in Safari: per entrare dall'app si incolla il link.
const standalone = matchMedia("(display-mode: standalone)").matches || navigator.standalone === true;

function joinFromText(t) {
  const m = String(t || "").match(/(?:join|g)\/([a-z0-9]{16,40})/) || String(t || "").trim().match(/^([a-z0-9]{16,40})$/);
  if (!m) { toast("Non sembra un link di Hush"); return; }
  go(`#/join/${m[1]}`);
}

/* ---------------- notifiche push ---------------- *
 * Ogni telefono salva la sua "sottoscrizione" sotto il proprio membro.
 * Chi crea un evento o completa l'unanimità chiede al worker (push/) di avvisare gli altri.
 * Le notifiche non dicono mai nulla dei voti dei singoli. */

const LS_PUSH = "hush.push";   // { deviceId, sub }
const pushServer = (pushConfig?.server || "").replace(/\/$/, "");
const pushSupported = !!pushServer && "serviceWorker" in navigator && "PushManager" in window && "Notification" in window;
const isIOS = /iPad|iPhone|iPod/.test(navigator.userAgent) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
const pushState = () => load(LS_PUSH, {});
const deviceId = (() => {
  const p = pushState();
  if (!p.deviceId) { p.deviceId = rid(10); save(LS_PUSH, p); }
  return p.deviceId;
})();

function b64uToBytes(s) {
  s = s.replace(/-/g, "+").replace(/_/g, "/");
  while (s.length % 4) s += "=";
  return Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
}

async function enablePush() {
  const perm = await Notification.requestPermission();
  if (perm !== "granted") { toast("Notifiche non permesse"); return; }
  const reg = await navigator.serviceWorker.ready;
  const sub = (await reg.pushManager.getSubscription())
    || await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: b64uToBytes(pushConfig.vapidPublicKey) });
  save(LS_PUSH, { deviceId, sub: sub.toJSON() });
  for (const gid of Object.keys(myGroups())) housekeeping(gid);
  toast("Notifiche attivate");
}

async function disablePush() {
  const reg = await navigator.serviceWorker.ready;
  await (await reg.pushManager.getSubscription())?.unsubscribe();
  save(LS_PUSH, { deviceId });
  await Promise.all(Object.keys(myGroups()).map((gid) => {
    const mid = myMid(gid);
    return mid && all[gid].members[mid].push?.[deviceId]
      ? remove(ref(db, `groups/${gid}/members/${mid}/push/${deviceId}`)) : null;
  }));
}

// All'avvio: la sottoscrizione può essere scaduta o cambiata.
async function refreshPush() {
  if (!pushSupported || !pushState().sub) return;
  try {
    const reg = await navigator.serviceWorker.ready;
    const sub = await reg.pushManager.getSubscription();
    save(LS_PUSH, sub && Notification.permission === "granted" ? { deviceId, sub: sub.toJSON() } : { deviceId });
    for (const gid of Object.keys(myGroups())) housekeeping(gid);
    if (S.r.v === "home") render();
  } catch (err) {
    console.warn(err);
  }
}

async function syncMyPush(gid, d, mid) {
  const mine = pushState().sub;
  const stored = d.members[mid].push?.[deviceId];
  const r = ref(db, `groups/${gid}/members/${mid}/push/${deviceId}`);
  if (mine && stored?.endpoint !== mine.endpoint) await set(r, mine);
  else if (!mine && stored) await remove(r);
}

async function notify(gid, mids, payload) {
  const d = all[gid];
  if (!pushServer || !d) return;
  const list = [];
  for (const m of mids) {
    for (const [dev, s] of Object.entries(d.members?.[m]?.push || {})) list.push({ m, dev, s });
  }
  if (!list.length) return;
  try {
    const res = await fetch(`${pushServer}/send`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ subs: list.map((x) => x.s), payload }),
    });
    const out = await res.json();
    const gone = new Set(out.gone || []);
    const upd = {};
    for (const x of list) if (gone.has(x.s.endpoint)) upd[`members/${x.m}/push/${x.dev}`] = null;
    if (Object.keys(upd).length) await update(ref(db, `groups/${gid}`), upd);
  } catch (err) {
    console.warn("Notifica non inviata", err);
  }
}

function pushCard() {
  if (!pushServer) return "";
  let inner;
  if (!pushSupported) {
    if (!(isIOS && !standalone)) return "";
    inner = `<p class="muted">Su iPhone le notifiche funzionano solo se apri Hush dalla schermata Home.</p>`;
  } else if (Notification.permission === "denied") {
    inner = `<p class="muted">Le notifiche sono bloccate. Riattivale dalle impostazioni del telefono, alla voce Notifiche → Hush.</p>`;
  } else if (pushState().sub && Notification.permission === "granted") {
    inner = `<p class="muted">✓ Attive su questo telefono.</p><button class="btn ghost" data-act="pushoff">Disattiva</button>`;
  } else {
    inner = `<p class="muted">Ti avviso quando c'è un nuovo evento e quando siete tutti d'accordo. Sui voti dei singoli non arriva mai niente.</p>
      <button class="btn" data-act="pushon">Attiva notifiche</button>`;
  }
  return `<div class="card" style="margin-top:20px"><strong>🔔 Notifiche</strong>${inner}</div>`;
}

const appHint = (gid) => standalone ? "" : `<div class="card"><strong>📱 Usi Hush dalla schermata Home?</strong>
  <p class="muted">I link si aprono sempre nel browser. Copia il link del gruppo, apri Hush dalla schermata Home e incollalo lì.</p>
  <button class="btn ghost" data-act="copylink" data-gid="${gid}">Copia link del gruppo</button></div>`;

/* ---------------- dati in tempo reale ---------------- */

function ensureSub(gid) {
  if (!db || !gid || subs.has(gid)) return;
  all[gid] = undefined;
  subs.set(gid, onValue(ref(db, `groups/${gid}`),
    (snap) => { all[gid] = snap.val(); onData(gid); },
    (err) => { toast("Errore di connessione: " + err.message); }));
}

function onData(gid) {
  const r = S.r;
  if (r.gid === gid && (!FORM_VIEWS.has(r.v) || !S.rendered)) render();
  housekeeping(gid);
}

const hkState = new Map(); // gid -> "running" | "again"
async function housekeeping(gid) {
  if (hkState.has(gid)) { hkState.set(gid, "again"); return; }
  hkState.set(gid, "running");
  try {
    do { hkState.set(gid, "running"); await hk(gid); } while (hkState.get(gid) === "again");
  } catch (err) {
    console.error(err);
  } finally {
    hkState.delete(gid);
  }
}

async function hk(gid) {
  const d = all[gid];
  const mid = myMid(gid);
  if (!d || !mid) return;

  const g = myGroups();
  if (g[gid] && g[gid].name !== d.name) { g[gid].name = d.name; save(LS_GROUPS, g); }
  if (pushSupported) await syncMyPush(gid, d, mid);

  const now = Date.now();
  const upd = {};
  for (const [eid, e] of Object.entries(d.events || {})) {
    if (e.when + EXPIRE_MS < now) {            // evento passato: si cancella tutto
      upd[`events/${eid}`] = null;
      upd[`votes/${eid}`] = null;
      continue;
    }
    const parts = participantsOf(d, e);
    if (parts.length < 2) continue;
    for (const [oid, votes] of Object.entries(d.votes?.[eid] || {})) {
      if (e.decided?.[oid] || !d.options?.[oid]) continue;
      const keys = await Promise.all(parts.map((m) => voteKey(gid, eid, oid, m)));
      if (keys.every((k) => votes[k])) {
        // solo chi scrive davvero la decisione (committed) manda le notifiche
        const res = await runTransaction(ref(db, `groups/${gid}/events/${eid}/decided/${oid}`),
          (cur) => (cur == null ? Date.now() : undefined));
        if (res.committed) {
          const o = d.options[oid];
          notify(gid, parts.filter((m) => m !== mid), {
            title: "🤫 Siete tutti d'accordo!",
            body: `${e.title}: ${o.emoji} ${o.label}`,
            url: `#/g/${gid}/e/${eid}`,
            tag: `${eid}-${oid}`,
          });
        }
      }
    }
  }
  for (const eid of Object.keys(d.votes || {})) if (!d.events?.[eid]) upd[`votes/${eid}`] = null;
  if (Object.keys(upd).length) await update(ref(db, `groups/${gid}`), upd);

  checkReveal();
}

function checkReveal() {
  if (S.modalOpen) return;
  const seen = load(LS_SEEN, {});
  for (const gid of Object.keys(myGroups())) {
    const d = all[gid], mid = myMid(gid);
    if (!d || !mid) continue;
    for (const [eid, e] of Object.entries(d.events || {})) {
      if (!e.participants?.[mid]) continue;
      for (const oid of Object.keys(e.decided || {})) {
        const k = `${gid}/${eid}/${oid}`;
        if (!seen[k]) { showReveal(d, e, oid, k); return; }
      }
    }
  }
}

function showReveal(d, e, oid, k) {
  S.modalOpen = true;
  const o = d.options?.[oid] || { emoji: "✅", label: "Decisione presa" };
  navigator.vibrate?.([90, 60, 90]);
  const m = document.createElement("div");
  m.className = "modal";
  m.innerHTML = `<div class="box">
      <div class="big">${esc(o.emoji)}</div>
      <h2>Siete tutti d'accordo!</h2>
      <div class="muted">${esc(d.name)} · ${esc(e.title)} · ${esc(fmtDate(e.when))}</div>
      <div class="reveal">${esc(o.label)}</div>
      <button class="btn">Ok</button>
    </div>`;
  m.querySelector("button").onclick = () => {
    const s = load(LS_SEEN, {}); s[k] = Date.now(); save(LS_SEEN, s);
    m.remove(); S.modalOpen = false;
    checkReveal();
  };
  document.body.appendChild(m);
}

/* ---------------- navigazione ---------------- */

function parseRoute() {
  const p = location.hash.replace(/^#\/?/, "").split("/").filter(Boolean);
  if (p[0] === "create") return { v: "create" };
  if (p[0] === "join" && GID_RE.test(p[1] || "")) return { v: "join", gid: p[1] };
  if (p[0] === "g" && GID_RE.test(p[1] || "")) {
    const gid = p[1];
    if (p[2] === "new") return { v: "eventForm", gid };
    if (p[2] === "settings") return { v: "settings", gid };
    if (p[2] === "e" && EID_RE.test(p[3] || "")) return { v: p[4] === "edit" ? "eventForm" : "event", gid, eid: p[3] };
    return { v: "group", gid };
  }
  return { v: "home" };
}

function route() {
  S.r = parseRoute();
  S.rendered = false;
  window.scrollTo(0, 0);
  ensureSub(S.r.gid);
  render();
}

async function render() {
  const token = ++S.token;
  const r = S.r;
  let html;
  if (!db) html = viewSetup();
  else if (r.v === "home") html = viewHome();
  else if (r.v === "create") html = viewCreate();
  else {
    const d = all[r.gid];
    if (d === undefined) { $app.innerHTML = `<p class="muted">Caricamento…</p>`; return; }
    if (d === null) html = viewMissing(r.gid);
    else {
      const mid = myMid(r.gid);
      if (r.v === "join") {
        if (mid) return go(`#/g/${r.gid}`);
        html = viewJoin(d);
      } else if (!mid) {
        return go(`#/join/${r.gid}`);
      } else if (r.v === "group") html = viewGroup(r.gid, d, mid);
      else if (r.v === "event") html = await viewEvent(r.gid, r.eid, d, mid);
      else if (r.v === "eventForm") html = viewEventForm(r.gid, r.eid, d, mid);
      else if (r.v === "settings") html = viewSettings(r.gid, d, mid);
    }
  }
  if (token !== S.token) return;
  S.rendered = true;
  $app.innerHTML = html;
}

/* ---------------- schermate ---------------- */

const bar = (title, back, extra = "") =>
  `<header class="bar">${back ? `<a class="icon-btn" href="${back}" aria-label="Indietro">‹</a>` : ""}<h1>${title}</h1>${extra}</header>`;

function viewSetup() {
  return bar(`🤫 ${APP}`) + `<div class="card">
    <strong>Manca la configurazione</strong>
    <p class="muted">Apri <code>config.js</code> e incolla i dati del tuo database Firebase, come spiegato nel README.</p>
  </div>`;
}

function viewHome() {
  const gs = Object.entries(myGroups());
  return bar(`🤫 ${APP}`) + `
    <p class="muted">Ognuno esprime in segreto cosa vorrebbe fare. Se lo vogliono tutti, la decisione compare. Altrimenti nessuno saprà mai niente.</p>
    ${gs.length
      ? gs.map(([gid, g]) => `<a class="card" href="#/g/${gid}"><div class="ev-title">${esc(g.name || "Gruppo")}</div></a>`).join("")
      : `<div class="card muted">Non sei ancora in nessun gruppo. Creane uno, oppure entra con il link d'invito che ti hanno mandato.</div>`}
    <a class="btn" href="#/create">+ Crea un gruppo</a>
    <div class="card" style="margin-top:20px"><strong>Hai un link d'invito?</strong>
      <p class="muted">Copialo (da WhatsApp o dal browser) e incollalo qui.</p>
      ${navigator.clipboard?.readText ? `<button class="btn" data-act="pastelink">📋 Incolla link</button>` : ""}
      <form data-form="paste">
        <input type="text" name="link" placeholder="…oppure incollalo qui" autocomplete="off" autocapitalize="off" style="margin-top:10px">
        <button class="btn ghost" type="submit">Entra</button>
      </form>
    </div>
    ${pushCard()}`;
}

function viewCreate() {
  return bar("Nuovo gruppo", "#/") + `
    <form class="card" data-form="create">
      <label>Nome del gruppo</label>
      <input type="text" name="gname" required maxlength="60" placeholder="Es. Calcetto del giovedì">
      <label>Il tuo nome</label>
      <input type="text" name="name" required maxlength="30" placeholder="Come ti chiamano gli amici">
      <button class="btn" type="submit">Crea</button>
    </form>`;
}

function viewMissing(gid) {
  const mine = !!myGroups()[gid];
  return bar("Gruppo non trovato", "#/") + `<div class="card muted">Questo gruppo non esiste o è stato eliminato.</div>
    ${mine ? `<button class="btn ghost" data-act="forget" data-gid="${gid}">Toglilo dalla lista</button>` : ""}`;
}

function viewJoin(d) {
  const ms = sortedMembers(d);
  return bar(`Entra in «${esc(d.name)}»`, "#/") + `
    <form class="card" data-form="join">
      <label>Il tuo nome</label>
      <input type="text" name="name" required maxlength="30" placeholder="Come ti chiamano gli amici">
      <button class="btn" type="submit">Entra nel gruppo</button>
    </form>
    ${ms.length ? `<div class="card"><strong>Sei già nel gruppo?</strong>
      <p class="muted">Se hai cambiato telefono o browser, scegli il tuo nome.</p>
      ${ms.map(([m, x]) => `<button class="btn ghost" data-act="claim" data-mid="${esc(m)}">${esc(x.name)}</button>`).join("")}
    </div>` : ""}
    ${appHint(S.r.gid)}`;
}

function viewGroup(gid, d, mid) {
  const now = Date.now();
  const evs = Object.entries(d.events || {})
    .filter(([, e]) => e.when + EXPIRE_MS > now)
    .sort((a, b) => a[1].when - b[1].when);
  const alone = Object.keys(d.members || {}).length < 2;
  return bar(esc(d.name), "#/", `<a class="icon-btn" href="#/g/${gid}/settings" aria-label="Impostazioni">⚙️</a>`) + `
    ${alone ? `<div class="card"><strong>Invita gli amici</strong>
      <p class="muted">Manda il link a chi fa parte del gruppo.</p>
      <button class="btn" data-act="share">Condividi link d'invito</button></div>` : ""}
    ${evs.length ? evs.map(([eid, e]) => {
      const parts = participantsOf(d, e);
      const dec = Object.keys(e.decided || {}).map((o) => optionText(d, o));
      return `<a class="card" href="#/g/${gid}/e/${eid}">
        <div class="ev-title">${esc(e.title)}</div>
        <div class="muted">${esc(fmtDate(e.when))} · ${parts.length} partecipanti${parts.includes(mid) ? "" : " · non partecipi"}</div>
        ${dec.length ? `<div class="badge">Deciso: ${dec.map(esc).join(", ")}</div>` : ""}
      </a>`;
    }).join("") : `<div class="card muted">Nessun evento in programma.</div>`}
    <a class="btn" href="#/g/${gid}/new">+ Nuovo evento</a>
    <div style="margin-top:28px">${appHint(gid)}</div>`;
}

async function viewEvent(gid, eid, d, mid) {
  const e = d.events?.[eid];
  if (!e) return bar("Evento", `#/g/${gid}`) + `<div class="card muted">Questo evento non esiste più.</div>`;
  const parts = participantsOf(d, e);
  const inIt = parts.includes(mid);
  const decided = Object.keys(e.decided || {});

  let body;
  if (inIt) {
    const rows = await Promise.all(sortedOptions(d).map(async ([oid, o]) => {
      const k = await voteKey(gid, eid, oid, mid);
      const on = !!d.votes?.[eid]?.[oid]?.[k] || !!e.decided?.[oid];
      return `<button class="toggle ${on ? "on" : ""}" data-act="toggle" data-opt="${esc(oid)}" ${e.decided?.[oid] ? "disabled" : ""}>
        <span class="em">${esc(o.emoji)}</span><span class="lbl">${esc(o.label)}</span><span class="sw"></span></button>`;
    }));
    body = `<h2>Cosa vorresti, in segreto?</h2>
      <p class="muted">Nessuno vede le tue scelte. Una scelta viene rivelata solo quando la fanno tutti i ${parts.length} partecipanti. Puoi cambiare idea quando vuoi.</p>
      ${rows.join("")}`;
  } else {
    body = `<div class="card muted">Non sei tra i partecipanti di questo evento.</div>`;
  }

  return bar(esc(e.title), `#/g/${gid}`, `<a class="icon-btn" href="#/g/${gid}/e/${eid}/edit" aria-label="Modifica">✏️</a>`) + `
    <div class="card">
      <div class="muted">${esc(fmtDate(e.when))}</div>
      <div class="chips">${parts.map((m) => `<span class="chip">${esc(d.members[m].name)}${m === mid ? " (tu)" : ""}</span>`).join("")}</div>
    </div>
    ${decided.map((o) => `<div class="decided">🎉 Tutti d'accordo: <strong>${esc(optionText(d, o))}</strong></div>`).join("")}
    ${body}
    <button class="btn danger" data-act="delevent">Elimina evento</button>`;
}

function viewEventForm(gid, eid, d, mid) {
  const e = eid ? d.events?.[eid] : null;
  const back = eid ? `#/g/${gid}/e/${eid}` : `#/g/${gid}`;
  if (eid && !e) return bar("Evento", `#/g/${gid}`) + `<div class="card muted">Questo evento non esiste più.</div>`;
  const sel = new Set(Object.keys(e ? e.participants || {} : d.members || {}));
  return bar(eid ? "Modifica evento" : "Nuovo evento", back) + `
    <form class="card" data-form="event">
      <label>Cosa</label>
      <input type="text" name="title" required maxlength="80" placeholder="Es. Cena da Marco" value="${esc(e?.title || "")}">
      <label>Quando</label>
      <input type="datetime-local" name="when" required value="${toLocalInput(e ? e.when : nextHour())}">
      <label>Chi partecipa</label>
      ${sortedMembers(d).map(([m, x]) => `<label class="check">
        <input type="checkbox" name="p" value="${esc(m)}" ${sel.has(m) ? "checked" : ""}> ${esc(x.name)}${m === mid ? " (tu)" : ""}</label>`).join("")}
      <button class="btn" type="submit">${eid ? "Salva" : "Crea evento"}</button>
    </form>`;
}

const optRow = (oid = "", o = { emoji: "", label: "" }) => `<div class="opt-row" data-id="${esc(oid)}">
  <input type="text" name="emoji" maxlength="8" value="${esc(o.emoji)}" placeholder="🙂" aria-label="Emoji">
  <input type="text" name="label" maxlength="40" value="${esc(o.label)}" placeholder="Es. Andiamo a casa" aria-label="Testo">
  <button type="button" class="icon-btn" data-act="delopt" aria-label="Rimuovi">✕</button></div>`;

function viewSettings(gid, d, mid) {
  return bar("Impostazioni", `#/g/${gid}`) + `
    <div class="card"><strong>Invita</strong>
      <p class="muted">Chi apre il link può entrare nel gruppo.</p>
      <button class="btn" data-act="share">Condividi link d'invito</button></div>
    <form class="card" data-form="settings">
      <label>Nome del gruppo</label>
      <input type="text" name="gname" required maxlength="60" value="${esc(d.name)}">
      <label>Opzioni segrete</label>
      <p class="muted" style="margin-top:0">Compaiono in tutti gli eventi del gruppo.</p>
      <div id="opts">${sortedOptions(d).map(([oid, o]) => optRow(oid, o)).join("")}</div>
      <button type="button" class="btn ghost" data-act="addopt">+ Aggiungi opzione</button>
      <button type="submit" class="btn">Salva</button>
    </form>
    <div class="card"><strong>Membri</strong>
      ${sortedMembers(d).map(([m, x]) => `<div class="member"><span>${esc(x.name)}${m === mid ? " (tu)" : ""}</span>
        ${m !== mid ? `<button class="icon-btn" data-act="rmmember" data-mid="${esc(m)}" aria-label="Rimuovi ${esc(x.name)}">✕</button>` : ""}</div>`).join("")}
    </div>
    <button class="btn danger" data-act="leave">Esci dal gruppo</button>`;
}

/* ---------------- azioni ---------------- */

async function removeMember(gid, m) {
  const d = all[gid];
  const upd = { [`members/${m}`]: null };
  for (const [eid, e] of Object.entries(d?.events || {})) {
    if (e.participants?.[m]) upd[`events/${eid}/participants/${m}`] = null;
  }
  await update(ref(db, `groups/${gid}`), upd);
}

document.addEventListener("submit", async (ev) => {
  const f = ev.target.closest("form[data-form]");
  if (!f) return;
  ev.preventDefault();
  const fd = new FormData(f);
  const { gid, eid } = S.r;
  const txt = (k) => String(fd.get(k) || "").trim();
  const btn = f.querySelector("[type=submit]");
  btn.disabled = true;
  try {
    switch (f.dataset.form) {
      case "paste":
        joinFromText(txt("link"));
        break;
      case "create": {
        const newGid = rid(20), mid = rid(10), now = Date.now();
        const options = {};
        DEFAULT_OPTIONS.forEach((o, i) => { options[rid(6)] = { ...o, order: i }; });
        await set(ref(db, `groups/${newGid}`), {
          name: txt("gname"), createdAt: now,
          members: { [mid]: { name: txt("name"), joinedAt: now } },
          options,
        });
        rememberGroup(newGid, mid, txt("gname"));
        go(`#/g/${newGid}`);
        break;
      }
      case "join": {
        const mid = rid(10);
        await set(ref(db, `groups/${gid}/members/${mid}`), { name: txt("name"), joinedAt: Date.now() });
        rememberGroup(gid, mid, all[gid]?.name);
        go(`#/g/${gid}`);
        break;
      }
      case "event": {
        const parts = fd.getAll("p");
        if (parts.length < 2) { toast("Servono almeno 2 partecipanti"); break; }
        const when = new Date(txt("when")).getTime();
        if (!Number.isFinite(when)) { toast("Data non valida"); break; }
        const participants = Object.fromEntries(parts.map((m) => [m, true]));
        if (eid) {
          await update(ref(db, `groups/${gid}/events/${eid}`), { title: txt("title"), when, participants });
          go(`#/g/${gid}/e/${eid}`);
        } else {
          const newEid = rid(12);
          await set(ref(db, `groups/${gid}/events/${newEid}`), {
            title: txt("title"), when, participants, createdBy: myMid(gid), createdAt: Date.now(),
          });
          notify(gid, parts.filter((m) => m !== myMid(gid)), {
            title: `📅 ${all[gid].name}`,
            body: `Nuovo evento: ${txt("title")} · ${fmtDate(when)}`,
            url: `#/g/${gid}/e/${newEid}`,
            tag: newEid,
          });
          go(`#/g/${gid}/e/${newEid}`);
        }
        break;
      }
      case "settings": {
        const options = {};
        [...f.querySelectorAll(".opt-row")].forEach((row, i) => {
          const label = row.querySelector("[name=label]").value.trim();
          if (!label) return;
          const emoji = row.querySelector("[name=emoji]").value.trim() || "•";
          options[row.dataset.id || rid(6)] = { emoji, label, order: i };
        });
        if (!Object.keys(options).length) { toast("Serve almeno un'opzione"); break; }
        await update(ref(db, `groups/${gid}`), { name: txt("gname"), options });
        toast("Salvato");
        go(`#/g/${gid}`);
        break;
      }
    }
  } catch (err) {
    toast("Errore: " + err.message);
  } finally {
    btn.disabled = false;
  }
});

document.addEventListener("click", async (ev) => {
  const b = ev.target.closest("[data-act]");
  if (!b) return;
  const { gid, eid } = S.r;
  const d = all[gid];
  try {
    switch (b.dataset.act) {
      case "toggle": {
        const oid = b.dataset.opt, mid = myMid(gid);
        const k = await voteKey(gid, eid, oid, mid);
        const r = ref(db, `groups/${gid}/votes/${eid}/${oid}/${k}`);
        b.classList.toggle("on");
        if (d.votes?.[eid]?.[oid]?.[k]) await remove(r); else await set(r, true);
        break;
      }
      case "share": {
        const url = inviteUrl(gid);
        if (navigator.share) {
          await navigator.share({ title: APP, text: `Entra nel gruppo «${d.name}» su ${APP}`, url }).catch(() => {});
        } else {
          await navigator.clipboard.writeText(url);
          toast("Link copiato");
        }
        break;
      }
      case "pushon":
        b.disabled = true;
        await enablePush();
        render();
        break;
      case "pushoff":
        await disablePush();
        render();
        break;
      case "pastelink": {
        let t = "";
        try { t = await navigator.clipboard.readText(); } catch { /* permesso negato */ }
        if (t) joinFromText(t);
        else toast("Non riesco a leggere gli appunti: incolla il link nel campo");
        break;
      }
      case "copylink":
        await navigator.clipboard.writeText(inviteUrl(b.dataset.gid));
        toast("Link copiato: ora apri Hush e incollalo");
        break;
      case "addopt": {
        document.getElementById("opts").insertAdjacentHTML("beforeend", optRow());
        document.querySelector("#opts .opt-row:last-child [name=label]").focus();
        break;
      }
      case "delopt":
        b.closest(".opt-row").remove();
        break;
      case "rmmember": {
        const m = b.dataset.mid;
        if (!confirm(`Togliere ${d.members[m]?.name} dal gruppo?`)) break;
        await removeMember(gid, m);
        S.rendered = false; render();
        break;
      }
      case "leave": {
        if (!confirm("Vuoi uscire dal gruppo?")) break;
        // removeMember prepara le modifiche subito, prima che forgetGroup cancelli i dati locali
        const pending = removeMember(gid, myMid(gid));
        forgetGroup(gid);
        go("#/");
        await pending;
        break;
      }
      case "forget":
        forgetGroup(b.dataset.gid);
        go("#/");
        break;
      case "claim": {
        const m = b.dataset.mid;
        if (!confirm(`Confermi di essere ${d.members[m]?.name}?`)) break;
        rememberGroup(gid, m, d.name);
        go(`#/g/${gid}`);
        break;
      }
      case "delevent": {
        if (!confirm("Eliminare l'evento? Spariranno anche tutte le scelte segrete.")) break;
        go(`#/g/${gid}`);
        await update(ref(db, `groups/${gid}`), { [`events/${eid}`]: null, [`votes/${eid}`]: null });
        break;
      }
    }
  } catch (err) {
    toast("Errore: " + err.message);
  }
});

/* ---------------- avvio ---------------- */

window.addEventListener("hashchange", route);
// tocco su una notifica con l'app già aperta: il service worker dice dove andare
navigator.serviceWorker?.addEventListener("message", (ev) => {
  const h = ev.data?.hushUrl;
  if (typeof h === "string" && h.startsWith("#/")) go(h);
});
for (const gid of Object.keys(myGroups())) ensureSub(gid);
route();
refreshPush();
