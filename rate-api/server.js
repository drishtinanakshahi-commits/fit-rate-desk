import express from 'express';
import { chromium } from 'playwright';
import { createHash, createHmac, scryptSync, timingSafeEqual } from 'node:crypto';

const app = express();
app.set('trust proxy', 1); // Render's proxy: limit requests per visitor, not for everyone together
const port = Number(process.env.PORT || 8787);
const allowedOrigins = (process.env.ALLOWED_ORIGINS || 'https://drishtinanakshahi-commits.github.io')
  .split(',').map(x => x.trim()).filter(Boolean);
const hotels = {
  5280: { brand: 'O', cfg: 'OberoiNewDelhi', theme: 'OberoiNewDelhi' },
  5272: { brand: 'O', cfg: 'OberoiGurgaon', theme: 'OberoiGurgaon' },
  5270: { brand: 'O', cfg: 'OberoiMumbai', theme: 'OberoiMumbai' },
  5269: { brand: 'O', cfg: 'OberoiBengaluru', theme: 'OberoiBengaluru' },
  5261: { brand: 'O', cfg: 'oberoi', theme: 'OberoiUdaivilas' },
  5276: { brand: 'O', cfg: 'OberoiRajvilas', theme: 'OberoiRajVilas' },
  5256: { brand: 'O', cfg: 'oberoi', theme: 'OberoiAmarvilas' },
  5285: { brand: 'O', cfg: 'oberoi', theme: 'oberoi' },   // Vanyavilas, Ranthambore
  5275: { brand: 'O', cfg: 'oberoi', theme: 'oberoi' },   // Sukhvilas, New Chandigarh
  48143: { brand: 'O', cfg: 'oberoi', theme: 'oberoi' },  // Vindhyavilas, Bandhavgarh
  97167: { brand: 'O', cfg: 'oberoi', theme: 'oberoi' },  // Rajgarh Palace, Khajuraho
  5289: { brand: 'O', cfg: 'oberoi', theme: 'oberoi' },   // Cecil, Shimla
  5255: { brand: 'O', cfg: 'oberoi', theme: 'oberoi' },   // Wildflower Hall, Shimla
  5281: { brand: 'T', theme: 'TridentGurgaon' },
  5278: { brand: 'T', theme: 'TridentBandraKurla' },
  5271: { brand: 'T', theme: 'InitialThemeTridentNew' },
  5263: { brand: 'T', theme: 'TridentAgra' },
  5262: { brand: 'T', theme: 'TridentUdaipur' },
  5260: { brand: 'T', theme: 'TridentChennai' },
  5284: { brand: 'T', theme: 'TridentHyderabad' },
  5268: { brand: 'T', theme: 'TridentBhubaneswar' }
};
const GST_KEY = (process.env.GST_API_KEY || '').trim();
const CACHE_MS = 10 * 60000;
const READ_MS = [15000, 45000]; // a stalled page is dropped and opened once more
const AT_ONCE = 2;
const TEST = process.env.TEST_BOOKING_URL || '';

/* One browser stays open. It may reach only the two booking sites, so none of the
   advertising and tracking scripts on those pages load, and pictures are off. */
let contextPromise = null;
function getContext() {
  contextPromise ||= (async () => {
    const only = TEST ? 'EXCLUDE 127.0.0.1' : 'EXCLUDE res.oberoihotels.com, EXCLUDE res.tridenthotels.com';
    const browser = await chromium.launch({ headless: true, args: ['--no-sandbox', '--disable-dev-shm-usage', '--disable-extensions',
      '--blink-settings=imagesEnabled=false', `--host-resolver-rules=MAP * ~NOTFOUND, ${only}`] });
    browser.on('disconnected', () => { contextPromise = null; });
    return browser.newContext({ locale: 'en-IN', timezoneId: 'Asia/Kolkata' });
  })().catch(e => { contextPromise = null; throw e; });
  return contextPromise;
}

function validDate(s) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s || '')) return false;
  const d = new Date(`${s}T00:00:00Z`);
  return Number.isFinite(d.valueOf()) && d.toISOString().slice(0, 10) === s;
}
/* Always one room: for more, the site adds the rooms together in one price. */
function buildUrl(id, hotel, arrive, depart, adults) {
  const q = new URLSearchParams({ adult: String(adults), arrive, chain: '24188', child: '0', currency: 'INR', depart,
    hotel: String(id), level: 'hotel', locale: 'en-US', pagetype: 'others', productcurrency: 'INR', rooms: '1',
    theme: hotel.theme, themecode: hotel.theme });
  if (hotel.brand === 'O') { q.set('brand', 'OB'); q.set('config', hotel.cfg); q.set('configcode', hotel.cfg); }
  return `${TEST || `https://res.${hotel.brand === 'O' ? 'oberoihotels' : 'tridenthotels'}.com/`}?${q}`;
}

const plain = s => String(s || '').replace(/<[^>]*>/g, ' ').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&#39;|&rsquo;/g, "'").replace(/&quot;/g, '"').replace(/\s+/g, ' ').trim();
const items = html => [...String(html || '').matchAll(/<li[^>]*>([\s\S]*?)<\/li>/gi)].map(m => plain(m[1])).filter(Boolean);
function bedOf(name, room) {
  const rest = name.toLowerCase().startsWith(room.toLowerCase()) ? name.slice(room.length) : name;
  return rest.replace(/^[\s\-–,(]+|[\s)]+$/g, '').replace(/\s+beds?$/i, '');
}
function kindOf(name, meals) {
  if (/rack/i.test(name)) return 'rack';
  if (/^room only/i.test(name)) return 'ro';
  if (/^(room|bed)\s*(and|with|&|\+)\s*breakfast/i.test(name)) return 'bb';
  if (/^best available rate/i.test(name)) return /suite/i.test(name) ? 'suite' : meals ? 'bb' : 'ro';
  return 'offer';
}
function readPlans(json, id, dates) {
  const detail = json?.ProductAvailabilityDetail, lists = json?.ContentLists || {};
  if (!detail || !Array.isArray(detail.Prices)) throw new Error('The booking page sent an answer in a new format.');
  if (String(detail.Hotel?.Id) !== String(id)) throw new Error('The booking page answered for a different hotel.');
  const by = (list, key) => new Map((list || []).map(x => [x[key], x]));
  const rooms = by(lists.RoomList, 'Code'), cats = by(lists.RoomCategoryList, 'CategoryCode'), rates = by(lists.RateList, 'Code'), cancels = by(lists.PolicyList?.CancelPolicy, 'Code');
  const plans = [];
  for (const { Product: p, Available, AvailableInventory } of detail.Prices) {
    if (!Available || !p) continue;
    const room = rooms.get(p.Room?.Code), rate = rates.get(p.Rate?.Code), day = new Map((p.Prices?.Daily || []).map(d => [String(d.Date).slice(0, 10), d.Price]));
    const daily = dates.map(d => Number(day.get(d)?.Amount));
    if (!room || !rate || daily.some(v => !(v > 0)) || dates.some(d => day.get(d).CurrencyCode !== 'INR')) continue;
    const cat = cats.get(room.CategoryCode), name = plain(rate.Details?.DisplayName || rate.Name), inclusions = items(rate.Details?.Description);
    const meals = /breakfast|meals/i.test(name + ' ' + inclusions.join(' '));
    plans.push({ room: plain(cat ? cat.Name : room.Name), bed: cat ? bedOf(plain(room.Name), plain(cat.Name)) : '', plan: name, kind: kindOf(name, meals), meals,
      inclusions, daily, taxIncluded: p.Prices?.TaxesFeesIncluded === true, cancel: plain(cancels.get(p.CancelPolicy?.Code)?.Description).slice(0, 400), stock: Number(AvailableInventory) || 0 });
  }
  if (plans.length) return { status: 'rates', plans };
  const fail = detail.LeastRestrictiveFailure;
  if (detail.Prices.length && !fail) throw new Error('The booking page prices could not be read.');
  return { status: /closed/i.test(fail?.ProductStatus || '') ? 'closed' : 'unavailable', on: String(fail?.Date || '').slice(0, 10), plans: [] };
}

/* Opens the official page and takes the rates from the search the page itself makes. */
async function readStay(id, hotel, arrive, depart, adults, dates) {
  const context = await getContext();
  for (let attempt = 0; ; attempt++) {
    const page = await context.newPage();
    try {
      const answer = page.waitForResponse(r => r.url().includes('/getProductAvailability') && r.request().method() === 'POST', { timeout: READ_MS[attempt] });
      answer.catch(() => {});
      await page.goto(buildUrl(id, hotel, arrive, depart, adults), { waitUntil: 'commit', timeout: READ_MS[attempt] });
      const res = await answer;
      if (res.ok()) return { ...readPlans(await res.json(), id, dates), fetchedAt: new Date().toISOString() };
      if (attempt || res.status() !== 401) throw new Error(`The booking page answered ${res.status()}.`);
      await context.clearCookies(); // the visit had expired: open the page again as a new visitor
    } catch (e) {
      if (attempt || e.name !== 'TimeoutError') throw e;
    } finally { await page.close().catch(() => {}); }
  }
}

let active = 0;
const waiting = [], cache = new Map(), hits = new Map(), jobs = new Map();
function next() {
  while (active < AT_ONCE && waiting.length) {
    const job = waiting.shift();
    if (!job.people) { jobs.delete(job.key); job.resolve(null); continue; } // everyone has moved on
    active++;
    job.run().then(job.resolve, job.reject).finally(() => { active--; jobs.delete(job.key); next(); });
  }
}
function stay(key, run) {
  let job = jobs.get(key);
  if (!job) {
    job = { key, run, people: 0 };
    job.done = new Promise((resolve, reject) => { job.resolve = resolve; job.reject = reject; });
    job.done.catch(() => {});
    jobs.set(key, job); waiting.push(job);
  }
  return job;
}

/* Sign-in. LOGINS is set in Render only, never in this public repository: one "name:passcode" per line.
   Each person's session is signed with a key made from their own passcode, so removing
   someone or changing their passcode ends their sessions and nobody else's. */
const DAYS = 30;
const people = new Map();
for (const line of (process.env.LOGINS || '').split(/[\n,]/)) {
  const at = line.indexOf(':');
  if (at < 1) continue;
  const name = line.slice(0, at).trim(), code = line.slice(at + 1).trim(), id = name.toLowerCase();
  if (code.length < 8) { console.error(`The passcode for ${name} is under 8 characters, so that login is off.`); continue; }
  people.set(id, { name, code, key: scryptSync(code, 'fit-rate-desk|' + id, 32) });
}
if (!people.size) console.error('No logins are set. Add LOGINS in Render. Until then, no one can read rates.');
const digest = v => createHash('sha256').update(String(v)).digest();
const same = (a, b) => timingSafeEqual(digest(a), digest(b));
const seal = (body, key) => createHmac('sha256', key).update(body).digest('base64url');
function makeToken(id) {
  const body = Buffer.from(JSON.stringify([id, Date.now() + DAYS * 86400000])).toString('base64url');
  return `${body}.${seal(body, people.get(id).key)}`;
}
function whoIs(req) {
  const [body, mark] = String(req.headers.authorization || '').replace(/^Bearer /, '').split('.');
  if (!body || !mark) return null;
  try {
    const [id, until] = JSON.parse(Buffer.from(body, 'base64url').toString()), person = people.get(id);
    return person && until > Date.now() && same(mark, seal(body, person.key)) ? person : null;
  } catch { return null; }
}
const misses = new Map();
function blocked(key, limit) { const m = misses.get(key); if (m && m.until < Date.now()) misses.delete(key); return (misses.get(key)?.n || 0) >= limit; }
function miss(key) {
  if (misses.size > 5000) for (const [k, v] of misses) if (v.until < Date.now()) misses.delete(k);
  const m = misses.get(key) || { n: 0, until: Date.now() + 15 * 60000 }; m.n++; misses.set(key, m);
}

function sendJson(res, status, data) { res.status(status).set('Cache-Control', 'no-store').json(data); }
app.use((req, res, nextStep) => {
  const origin = req.headers.origin;
  if (origin && origin !== 'null' && !allowedOrigins.includes(origin)) return sendJson(res, 403, { error: 'This site is not allowed to use the rate connector.' });
  res.set('Access-Control-Allow-Origin', origin && origin !== 'null' ? origin : '*');
  res.set('Vary', 'Origin');
  res.set('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.set('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  res.set('Access-Control-Max-Age', '86400');
  if (req.method === 'OPTIONS') return res.sendStatus(204);
  nextStep();
});
app.get('/health', (_req, res) => res.json({ ok: true, service: 'FIT Rate Desk live rates', version: 4, login: true, gst: Boolean(GST_KEY) }));
app.post('/api/login', express.json({ limit: '2kb' }), (req, res) => {
  if (!people.size) return sendJson(res, 503, { error: 'Logins are not set up yet. Ask the app owner.' });
  const id = String(req.body?.name || '').trim().toLowerCase().slice(0, 100), code = String(req.body?.code || '').trim(), person = people.get(id);
  if (blocked('name ' + id, 10) || blocked('ip ' + req.ip, 40)) return sendJson(res, 429, { error: 'Too many wrong tries. Wait 15 minutes.' });
  const right = same(code, person ? person.code : 'no such person ' + Math.random());
  if (!person || !right) { miss('name ' + id); miss('ip ' + req.ip); return sendJson(res, 401, { error: 'That name or passcode is not right.' }); }
  misses.delete('name ' + id);
  sendJson(res, 200, { name: person.name, token: makeToken(id) });
});
app.get('/api/stay', async (req, res) => {
  if (!whoIs(req)) return sendJson(res, 401, { error: 'Sign in to read rates.' });
  const id = Number(req.query.hotel), hotel = hotels[id], arrive = String(req.query.arrive || ''), depart = String(req.query.depart || '');
  const adults = Number(req.query.adults || 2), need = Math.max(1, Math.floor(Number(req.query.need)) || 1);
  const length = (Date.parse(`${depart}T00:00:00Z`) - Date.parse(`${arrive}T00:00:00Z`)) / 86400000;
  if (!hotel || !validDate(arrive) || !validDate(depart) || !Number.isInteger(length) || length < 1 || length > 31 || !Number.isInteger(adults) || adults < 1 || adults > 8) {
    return sendJson(res, 400, { error: 'Choose a supported hotel, a stay of 1 to 31 nights, and 1 to 8 adults per room.' });
  }
  const now = Date.now(), ip = req.ip || 'unknown', prior = (hits.get(ip) || []).filter(t => now - t < 60000);
  if (prior.length >= 40) return sendJson(res, 429, { error: 'Too many searches at once. Try again in a minute.' });
  prior.push(now); hits.set(ip, prior);
  if (hits.size > 1000) for (const [k, v] of hits) if (now - v[v.length - 1] > 60000) hits.delete(k);
  if (cache.size > 300) for (const [k, v] of cache) if (now - v.time > CACHE_MS) cache.delete(k);

  const dates = Array.from({ length }, (_, i) => new Date(Date.parse(`${arrive}T00:00:00Z`) + i * 86400000).toISOString().slice(0, 10));
  const key = [id, arrive, depart, adults].join('|'), hit = cache.get(key);
  const answer = value => sendJson(res, 200, { version: 2, hotel: id, arrive, depart, dates, source: buildUrl(id, hotel, arrive, depart, adults), ...value,
    plans: value.plans.map(({ stock, ...p }) => ({ ...p, enough: stock >= need })) });
  if (hit && req.query.fresh !== '1' && now - hit.time < CACHE_MS) return answer(hit.value);

  const job = stay(key, async () => { const value = await readStay(id, hotel, arrive, depart, adults, dates); cache.set(key, { time: Date.now(), value }); return value; });
  job.people++;
  let here = true;
  const leave = () => { if (here) { here = false; job.people--; } };
  res.on('close', leave);
  next();
  try {
    const value = await job.done;
    if (here && value) answer(value);
  } catch (e) {
    console.error('Rate read failed', key, e.message);
    if (here) sendJson(res, 502, { error: 'The hotel booking page could not be read right now. Try again, or open its official page.' });
  }
});
/* GST details. GST_API_KEY is set in Render only. The lookup is run by GSTVerify (gst.getbusiness.co.in), because
   the government portal has no name search and asks for a captcha. Every lookup costs a credit, so answers are kept for a day. */
const GST_BASE = process.env.GST_API_BASE || 'https://gst.getbusiness.co.in/api/v1';
const gstCache = new Map(), gstUse = new Map();
const text = (v, max = 200) => String(v ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
async function gstCall(path) {
  const r = await fetch(GST_BASE + path, { headers: { 'X-API-Key': GST_KEY, Accept: 'application/json' }, signal: AbortSignal.timeout(20000) });
  const j = await r.json().catch(() => null);
  if (!r.ok || !j || j.success === false) throw Object.assign(new Error(`The GST service answered ${r.status}.`), { status: r.status });
  return j.data;
}
const company = d => ({ gstin: text(d.gstin, 15), legalName: text(d.legal_name), tradeName: text(d.trade_name), status: text(d.status, 40), state: text(d.state, 60),
  address: [text(d.address, 400), text(d.pincode, 10)].filter((v, i, a) => v && (i === 0 || !a[0].includes(v))).join(', ') });
app.get('/api/gst', async (req, res) => {
  const person = whoIs(req);
  if (!person) return sendJson(res, 401, { error: 'Sign in to look up GST details.' });
  const gstin = String(req.query.gstin || '').toUpperCase().trim(), name = text(req.query.name, 80);
  if (gstin ? !/^\d{2}[A-Z]{5}\d{4}[A-Z][0-9A-Z]{3}$/.test(gstin) : name.length < 3) return sendJson(res, 400, { error: 'Enter a company name or a 15-character GSTIN.' });
  if (!GST_KEY) return sendJson(res, 503, { error: 'GST lookup is not switched on yet. Type the details in, or check them on the GST portal.' });
  const now = Date.now(), key = gstin || 'name ' + name.toLowerCase(), hit = gstCache.get(key);
  if (hit && now - hit.time < 86400000) return sendJson(res, 200, hit.value);
  const used = (gstUse.get(person.name) || []).filter(t => now - t < 3600000);
  if (used.length >= 40) return sendJson(res, 429, { error: 'Too many GST lookups this hour. Type the details in, or try later.' });
  used.push(now); gstUse.set(person.name, used);
  try {
    let value;
    if (gstin) {
      const d = await gstCall('/verify/' + gstin);
      if (text(d?.gstin, 15).toUpperCase() !== gstin) throw new Error('The GST service answered for a different GSTIN.');
      value = { company: company(d) };
    } else {
      const list = await gstCall('/search/name/' + encodeURIComponent(name));
      value = { matches: (Array.isArray(list) ? list : []).map(company).filter(m => m.gstin)
        .sort((a, b) => /^active$/i.test(b.status) - /^active$/i.test(a.status)).slice(0, 25) };
    }
    if (gstCache.size > 500) gstCache.clear();
    gstCache.set(key, { time: now, value });
    sendJson(res, 200, value);
  } catch (e) {
    console.error('GST lookup failed', e.message);
    const [status, error] = e.status === 404 ? [404, 'No GST registration was found. Check the details, or type them in.']
      : e.status === 422 ? [400, 'The GST service did not accept that. Check it, or type the details in.']
      : e.status === 401 || e.status === 402 || e.status === 403 ? [503, 'The GST lookup account needs attention. Tell the app owner, and type the details in for now.']
      : e.status === 429 ? [429, 'The GST service is busy. Try again in a minute.'] : [502, 'The GST service did not answer. Try again, or type the details in.'];
    sendJson(res, status, { error });
  }
});
app.use((err, _req, res, _next) => sendJson(res, err.status === 413 || err.status === 400 ? 400 : 500, { error: 'That request could not be read.' }));
app.listen(port, '0.0.0.0', () => { console.log(`FIT Rate Desk live API listening on ${port}`); getContext().catch(e => console.error('Browser did not start:', e.message)); });
