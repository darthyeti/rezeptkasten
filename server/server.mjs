#!/usr/bin/env node
/**
 * Rezeptkasten-Server: liefert die App aus und verwaltet die Daten.
 *
 *   node server/server.mjs                  (Daten in ./data)
 *   DATA_DIR=/pfad PORT=8095 node server/server.mjs
 *
 * Reines node:http, keine Abhängigkeiten. Gedacht für den Betrieb im
 * Docker-Container auf der NAS, erreichbar nur im LAN bzw. per VPN.
 *
 * Daten (alles unter DATA_DIR, vom Backup erfasst):
 *   recipes.json   Rezeptkatalog (Quelle der Wahrheit)
 *   state.json     gemeinsamer Wochenplan, Favoriten, abgehakte Posten
 *   img/<id>.jpg   Gericht-Fotos
 *   history/       Sicherungskopien vor jeder Katalog-Änderung, gelöschte Fotos
 *
 * Beim ersten Start (kein recipes.json vorhanden) wird seed/ übernommen.
 * Der Claude-API-Schlüssel kommt aus ANTHROPIC_API_KEY. Fehlt er, läuft
 * alles außer dem Foto-Auslesen.
 */
import { createServer } from "node:http";
import { readFile, writeFile, rename, mkdir, copyFile, readdir, rm, stat } from "node:fs/promises";
import { existsSync } from "node:fs";
import { createHash } from "node:crypto";
import { join, dirname, resolve, extname } from "node:path";
import { fileURLToPath } from "node:url";

const APP = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const DATA = resolve(process.env.DATA_DIR || join(APP, "data"));
const PORT = Number(process.env.PORT) || 8095;
const HOST = process.env.HOST || "0.0.0.0";
const KEY = process.env.ANTHROPIC_API_KEY || "";
const MODEL = "claude-opus-5-5";

const F_RECIPES = join(DATA, "recipes.json");
const F_STATE = join(DATA, "state.json");
const D_IMG = join(DATA, "img");
const D_HIST = join(DATA, "history");
const KEEP_HISTORY = 30;

const DAYS = ["Montag", "Dienstag", "Mittwoch", "Donnerstag", "Freitag", "Samstag", "Sonntag"];
const CATS = ["Hauptgericht", "Suppe", "Salat", "Dessert", "Sonstiges"];
/* Erlaubte Etiketten: ausschließlich Art des Gerichts oder Zubereitungsmethode.
   Zutaten gehören NICHT hierher, die findet man über die Suche. Die App holt
   sich die Liste über /api/status, Prompt und Kästchen bleiben so synchron. */
const TAGS = ["Backofen", "One-Pot", "Grill", "Pfanne", "Pasta", "Bowl", "Auflauf", "Sauce",
  "Party Snack", "Teig", "Pizza", "Kuchen", "Brot", "Einfach", "Asiatisch", "Mediterran"];

const TYPES = {
  ".html": "text/html; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".webmanifest": "application/manifest+json; charset=utf-8",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".svg": "image/svg+xml",
};

/* ================= Hilfen ================= */

class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

const sha = (s) => createHash("sha1").update(s).digest("hex");
const rev = (r) => sha(JSON.stringify(r)).slice(0, 12);

/* Erst in eine Temp-Datei schreiben, dann umbenennen: bei einem Absturz
   bleibt immer die alte oder die neue Datei vollständig, nie ein halbes JSON. */
async function atomicWrite(file, data) {
  const tmp = file + ".tmp";
  await writeFile(tmp, data);
  await rename(tmp, file);
}

/* Alle Schreibvorgänge laufen nacheinander. So überholen sich zwei
   gleichzeitige Änderungen (Handy + Mac) nicht gegenseitig. */
let queue = Promise.resolve();
function serial(fn) {
  const p = queue.then(fn);
  queue = p.catch(() => {});
  return p;
}

function stamp() {
  return new Date().toISOString().replace(/[:.]/g, "-");
}

async function pruneHistory(prefix) {
  const files = (await readdir(D_HIST)).filter((f) => f.startsWith(prefix)).sort();
  for (const f of files.slice(0, Math.max(0, files.length - KEEP_HISTORY))) {
    await rm(join(D_HIST, f), { force: true });
  }
}

/* Ein Foto nicht löschen, sondern in die Historie schieben (rückholbar). */
async function retireImage(rel) {
  if (!rel) return;
  const src = join(DATA, rel);
  if (!src.startsWith(D_IMG + "/") || !existsSync(src)) return;
  await rename(src, join(D_HIST, "img-" + stamp() + "-" + rel.split("/").pop()));
  await pruneHistory("img-");
}

function slug(title) {
  return title.toLowerCase()
    .replace(/ä/g, "ae").replace(/ö/g, "oe").replace(/ü/g, "ue").replace(/ß/g, "ss")
    .replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 50) || "rezept";
}

async function readJson(req, limit) {
  const chunks = [];
  let size = 0;
  for await (const c of req) {
    size += c.length;
    if (size > limit) throw new HttpError(413, "Die Anfrage ist zu groß.");
    chunks.push(c);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
  } catch {
    throw new HttpError(400, "Ungültige Anfrage.");
  }
}

function send(req, res, status, body, type = TYPES[".json"], extra = {}) {
  const buf = Buffer.isBuffer(body) ? body
    : Buffer.from(typeof body === "string" ? body : JSON.stringify(body));
  res.writeHead(status, { "Content-Type": type, "Content-Length": buf.length, ...extra });
  res.end(req.method === "HEAD" ? undefined : buf);
}

/* JSON mit ETag: Der Browser fragt mit If-None-Match nach und bekommt 304,
   wenn sich nichts geändert hat. Das hält das regelmäßige Nachladen billig. */
function sendJsonTagged(req, res, obj) {
  const body = JSON.stringify(obj);
  const tag = '"' + sha(body).slice(0, 16) + '"';
  if (req.headers["if-none-match"] === tag) {
    res.writeHead(304, { ETag: tag, "Cache-Control": "no-cache" });
    return res.end();
  }
  send(req, res, 200, body, TYPES[".json"], { ETag: tag, "Cache-Control": "no-cache" });
}

/* ================= Daten ================= */

let catalog = [];
let state = { plan: {}, favs: [], checked: {} };

async function seedIfEmpty() {
  await mkdir(D_IMG, { recursive: true });
  await mkdir(D_HIST, { recursive: true });
  if (existsSync(F_RECIPES)) return;
  await copyFile(join(APP, "seed", "recipes.json"), F_RECIPES);
  for (const f of await readdir(join(APP, "seed", "img"))) {
    if (f.endsWith(".jpg")) await copyFile(join(APP, "seed", "img", f), join(D_IMG, f));
  }
  console.log("Erststart: Rezepte aus seed/ übernommen.");
}

async function load() {
  catalog = JSON.parse(await readFile(F_RECIPES, "utf8"));
  if (existsSync(F_STATE)) {
    const s = JSON.parse(await readFile(F_STATE, "utf8"));
    state = { plan: s.plan || {}, favs: s.favs || [], checked: s.checked || {} };
  }
}

async function saveCatalog() {
  if (existsSync(F_RECIPES)) {
    await copyFile(F_RECIPES, join(D_HIST, "recipes-" + stamp() + ".json"));
    await pruneHistory("recipes-");
  }
  // ohne abschließenden Zeilenumbruch, wie bisher
  await atomicWrite(F_RECIPES, JSON.stringify(catalog, null, 2));
}

async function saveState() {
  await atomicWrite(F_STATE, JSON.stringify(state, null, 2));
}

/* Eingehende Formulardaten in die gewohnte Rezeptform bringen
   (feste Feldreihenfolge, leere optionale Felder weglassen). */
function cleanRecipe(b) {
  const str = (v) => (typeof v === "string" ? v.trim() : "");
  const num = (v) => { const n = Number(v); return Number.isFinite(n) && n >= 0 ? n : 0; };
  const title = str(b.title);
  if (!title) throw new HttpError(400, "Das Rezept braucht einen Titel.");
  const tags = [...new Set((Array.isArray(b.tags) ? b.tags : []).map(str).filter(Boolean))];
  const ingredients = (Array.isArray(b.ingredients) ? b.ingredients : [])
    .map((i) => ({ a: str(i && i.a), n: str(i && i.n) })).filter((i) => i.n);
  const steps = (Array.isArray(b.steps) ? b.steps : []).map(str).filter(Boolean);
  const r = { title, category: CATS.includes(b.category) ? b.category : "Sonstiges" };
  if (tags.length) r.tags = tags;
  r.time = num(b.time);
  r.wait = num(b.wait);
  r.portions = num(b.portions) || 4;
  r.kcal = b.kcal === null || b.kcal === "" || b.kcal === undefined ? null : num(b.kcal);
  r.veg = ["vegan", "vegetarisch"].includes(b.veg) ? b.veg : null;
  r.source = str(b.source);
  if (str(b.notes)) r.notes = str(b.notes);
  r.ingredients = ingredients;
  r.steps = steps;
  return r;
}

function withImage(r, image) {
  // image gehört (wie bisher in den Daten) vor die Zutaten
  const { ingredients, steps, ...head } = r;
  return image ? { ...head, image, ingredients, steps } : { ...head, ingredients, steps };
}

function decodePhoto(b64) {
  if (typeof b64 !== "string") throw new HttpError(400, "Foto fehlt.");
  const buf = Buffer.from(b64, "base64");
  if (buf.length < 4 || buf[0] !== 0xff || buf[1] !== 0xd8) throw new HttpError(400, "Das Foto ist kein JPEG.");
  return buf;
}

function forget(id) {
  // gelöschtes Rezept auch aus Plan und Favoriten nehmen
  state.favs = state.favs.filter((x) => x !== id);
  for (const d of Object.keys(state.plan)) state.plan[d] = state.plan[d].filter((x) => x !== id);
}

async function upsertRecipe(id, body) {
  const data = cleanRecipe(body);
  const idx = id ? catalog.findIndex((r) => r.id === id) : -1;
  if (id && idx === -1) throw new HttpError(404, "Dieses Rezept gibt es nicht mehr.");

  if (idx > -1 && body.baseRev && body.baseRev !== rev(catalog[idx])) {
    throw new HttpError(409, "Das Rezept wurde inzwischen auf einem anderen Gerät geändert. " +
      "Bitte schließen, neu öffnen und die Änderung noch einmal eintragen.");
  }

  if (idx === -1) {
    const ids = new Set(catalog.map((r) => r.id));
    id = slug(data.title);
    for (let n = 2; ids.has(id); n++) id = slug(data.title) + "-" + n;
  }

  let image = idx > -1 ? catalog[idx].image : undefined;
  if (body.photoData) {
    const buf = decodePhoto(body.photoData);
    const rel = "img/" + id + ".jpg";
    await retireImage(image); // altes Foto in die Historie, auch bei gleichem Namen
    await atomicWrite(join(DATA, rel), buf);
    image = rel;
  } else if (body.removeImage && image) {
    await retireImage(image);
    image = undefined;
  }

  const rec = withImage({ id, ...data }, image);
  if (idx > -1) catalog[idx] = rec; else catalog.push(rec);
  await saveCatalog();
  return rec;
}

async function deleteRecipe(id) {
  const idx = catalog.findIndex((r) => r.id === id);
  if (idx === -1) throw new HttpError(404, "Dieses Rezept gibt es nicht mehr.");
  await retireImage(catalog[idx].image);
  catalog.splice(idx, 1);
  await saveCatalog();
  forget(id);
  await saveState();
}

/* Kleine Einzeländerungen am gemeinsamen Stand. Jede wird auf den aktuellen
   Stand angewendet, daher gehen gleichzeitige Änderungen nicht verloren. */
function applyOp(o) {
  const known = (id) => catalog.some((r) => r.id === id);
  const day = (d) => { if (!DAYS.includes(d)) throw new HttpError(400, "Unbekannter Tag."); return d; };
  switch (o.op) {
    case "fav":
      if (!known(o.id)) throw new HttpError(404, "Unbekanntes Rezept.");
      state.favs = state.favs.filter((x) => x !== o.id);
      if (o.on) state.favs.push(o.id);
      break;
    case "planAdd":
      if (!known(o.id)) throw new HttpError(404, "Unbekanntes Rezept.");
      (state.plan[day(o.day)] ||= []).push(o.id);
      break;
    case "planRemove": {
      const list = state.plan[day(o.day)] || [];
      // bevorzugt die angeklickte Position, sonst das erste Vorkommen
      const i = list[o.index] === o.id ? o.index : list.indexOf(o.id);
      if (i > -1) list.splice(i, 1);
      break;
    }
    case "planClear":
      state.plan = {};
      break;
    case "check":
      if (typeof o.key !== "string" || !o.key) throw new HttpError(400, "Ungültiger Posten.");
      if (o.on) state.checked[o.key] = true; else delete state.checked[o.key];
      break;
    case "checkReset":
      state.checked = {};
      break;
    default:
      throw new HttpError(400, "Unbekannte Änderung.");
  }
}

/* ================= Claude: Rezept aus Foto(s) auslesen ================= */

const RECIPE_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["title", "category", "tags", "time", "wait", "portions", "kcal", "veg", "source", "notes", "ingredients", "steps"],
  properties: {
    title: { type: "string" },
    category: { type: "string", enum: CATS },
    tags: { type: "array", items: { type: "string", enum: TAGS } },
    time: { type: "number" },
    wait: { type: "number" },
    portions: { type: "number" },
    kcal: { type: ["number", "null"] },
    veg: { type: ["string", "null"] },
    source: { type: "string" },
    notes: { type: "string" },
    ingredients: {
      type: "array",
      items: {
        type: "object", additionalProperties: false, required: ["a", "n"],
        properties: { a: { type: "string" }, n: { type: "string" } },
      },
    },
    steps: { type: "array", items: { type: "string" } },
  },
};

const PROMPT =
  "Extrahiere das Kochrezept aus diesem Foto. Mehrere Fotos sind Seiten DESSELBEN Rezepts. " +
  "Berücksichtige handschriftliche Änderungen (durchgestrichene Zutaten ersetzen, Randnotizen übernehmen). " +
  "time = aktive Zubereitungszeit in Minuten, wait = Wartezeit (Backen, Ziehen, Ruhen) in Minuten, 0 wenn keine. " +
  "kcal pro Person oder null, wenn nicht angegeben. veg: vegan, vegetarisch oder null (Fleisch/Fisch). " +
  "source = Herkunft (Website, Buch, Zeitschrift), sonst leer. notes = Randnotizen und eigene Anpassungen, sonst leer. " +
  "ingredients: a = Menge mit Einheit im Format 'Zahl Einheit' (z. B. '250 g', '2 EL', '1'), n = Zutat ohne Menge. " +
  "Für tags nur die wirklich zutreffenden (meist 0 bis 3) aus der erlaubten Liste wählen. Tags beschreiben nur die " +
  "Art des Gerichts oder die Zubereitungsmethode, niemals Zutaten oder Kategorien. Ein leeres tags-Array ist völlig " +
  "in Ordnung. Setze One-Pot, wenn das Gericht in einem einzigen Topf oder einer Pfanne zubereitet wird.";

async function extract(images) {
  const res = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-api-key": KEY,
      "anthropic-version": "2023-06-01",
    },
    body: JSON.stringify({
      model: MODEL,
      max_tokens: 16000,
      thinking: { type: "adaptive" },
      output_config: { effort: "medium", format: { type: "json_schema", schema: RECIPE_SCHEMA } },
      messages: [{
        role: "user",
        content: [
          ...images.map((im) => ({ type: "image", source: { type: "base64", media_type: im.media_type, data: im.data } })),
          { type: "text", text: PROMPT },
        ],
      }],
    }),
  });
  const j = await res.json().catch(() => ({}));
  if (!res.ok) throw new HttpError(502, "KI-Dienst antwortete mit " + res.status + (j.error?.message ? ": " + j.error.message : "."));
  if (j.stop_reason === "refusal") throw new HttpError(502, "Die KI hat das Foto abgelehnt.");
  if (j.stop_reason === "max_tokens") throw new HttpError(502, "Die KI-Antwort wurde abgeschnitten.");
  const text = (j.content || []).find((b) => b.type === "text")?.text;
  if (!text) throw new HttpError(502, "Die KI-Antwort enthielt keinen Text.");
  const r = JSON.parse(text);
  r.tags = (r.tags || []).filter((t) => TAGS.includes(t));
  if (!["vegan", "vegetarisch"].includes(r.veg)) r.veg = null;
  return r;
}

/* ================= Statische Dateien ================= */

async function serveFile(req, res, file, cache) {
  try {
    const st = await stat(file);
    const tag = '"' + st.size.toString(16) + "-" + Math.floor(st.mtimeMs).toString(16) + '"';
    const headers = { ETag: tag, "Cache-Control": cache };
    if (req.headers["if-none-match"] === tag) { res.writeHead(304, headers); return res.end(); }
    send(req, res, 200, await readFile(file), TYPES[extname(file)] || "application/octet-stream", headers);
  } catch {
    send(req, res, 404, { error: "Nicht gefunden." });
  }
}

const SAFE_NAME = /^[a-z0-9][a-z0-9._-]*$/i;

/* ================= Routen ================= */

async function handle(req, res) {
  const url = new URL(req.url, "http://x");
  const path = decodeURIComponent(url.pathname);
  const m = req.method;
  const get = m === "GET" || m === "HEAD";

  if (get && (path === "/" || path === "/index.html")) return serveFile(req, res, join(APP, "index.html"), "no-cache");
  if (get && path === "/manifest.webmanifest") return serveFile(req, res, join(APP, "manifest.webmanifest"), "no-cache");
  if (get && path.startsWith("/icons/")) {
    const name = path.slice(7);
    if (!SAFE_NAME.test(name)) return send(req, res, 404, { error: "Nicht gefunden." });
    return serveFile(req, res, join(APP, "icons", name), "public, max-age=86400");
  }
  if (get && path.startsWith("/img/")) {
    const name = path.slice(5);
    if (!SAFE_NAME.test(name)) return send(req, res, 404, { error: "Nicht gefunden." });
    // no-cache + ETag: ein ersetztes Foto (gleicher Dateiname) wird sofort sichtbar
    return serveFile(req, res, join(D_IMG, name), "no-cache");
  }

  if (get && path === "/api/status") return send(req, res, 200, { ai: !!KEY, tags: TAGS, categories: CATS });
  if (get && path === "/api/recipes") return sendJsonTagged(req, res, catalog.map((r) => ({ ...r, _rev: rev(r) })));
  if (get && path === "/api/state") return sendJsonTagged(req, res, state);

  if (m === "POST" && path === "/api/state") {
    const body = await readJson(req, 64 * 1024);
    const s = await serial(async () => { applyOp(body); await saveState(); return state; });
    return send(req, res, 200, s);
  }

  if (m === "POST" && path === "/api/recipes") {
    const body = await readJson(req, 4 * 1024 * 1024);
    const rec = await serial(() => upsertRecipe(null, body));
    return send(req, res, 201, { ...rec, _rev: rev(rec) });
  }

  const rmatch = /^\/api\/recipes\/([a-z0-9-]+)$/.exec(path);
  if (rmatch && m === "PUT") {
    const body = await readJson(req, 4 * 1024 * 1024);
    const rec = await serial(() => upsertRecipe(rmatch[1], body));
    return send(req, res, 200, { ...rec, _rev: rev(rec) });
  }
  if (rmatch && m === "DELETE") {
    await serial(() => deleteRecipe(rmatch[1]));
    return send(req, res, 200, { ok: true });
  }

  if (m === "POST" && path === "/api/extract") {
    if (!KEY) throw new HttpError(501, "KI nicht konfiguriert. Das Rezept lässt sich trotzdem von Hand eintragen.");
    const body = await readJson(req, 20 * 1024 * 1024);
    const images = Array.isArray(body.images) ? body.images : [];
    if (!images.length || images.length > 6) throw new HttpError(400, "Bitte 1 bis 6 Fotos schicken.");
    for (const im of images) {
      if (!["image/jpeg", "image/png", "image/webp", "image/gif"].includes(im.media_type) || typeof im.data !== "string") {
        throw new HttpError(400, "Kein gültiges Bild.");
      }
    }
    return send(req, res, 200, await extract(images));
  }

  send(req, res, 404, { error: "Nicht gefunden." });
}

const server = createServer(async (req, res) => {
  try {
    await handle(req, res);
  } catch (e) {
    const status = e instanceof HttpError ? e.status : 500;
    if (status === 500) console.error(e);
    if (!res.headersSent) send(req, res, status, { error: e instanceof HttpError ? e.message : "Interner Fehler: " + e.message });
    else res.end();
  }
});

await seedIfEmpty();
await load();
server.listen(PORT, HOST, () => {
  console.log(`Rezeptkasten auf http://${HOST}:${PORT} · ${catalog.length} Rezepte · Daten: ${DATA} · KI: ${KEY ? "an" : "aus"}`);
});

/* docker stop schickt SIGTERM: laufende Schreibvorgänge noch abschließen. */
for (const sig of ["SIGTERM", "SIGINT"]) {
  process.on(sig, () => {
    server.close();
    queue.finally(() => process.exit(0));
  });
}
