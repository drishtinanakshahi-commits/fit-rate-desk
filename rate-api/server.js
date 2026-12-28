import express from 'express';
import { chromium } from 'playwright';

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
  5281: { brand: 'T', theme: 'TridentGurgaon' },
  5278: { brand: 'T', theme: 'TridentBandraKurla' },
  5271: { brand: 'T', theme: 'InitialThemeTridentNew' },
  5263: { brand: 'T', theme: 'TridentAgra' },
  5262: { brand: 'T', theme: 'TridentUdaipur' },
  5260: { brand: 'T', theme: 'TridentChennai' },
  5284: { brand: 'T', theme: 'TridentHyderabad' },
  5268: { brand: 'T', theme: 'TridentBhubaneswar' }
};
const cache = new Map();
const hits = new Map();
const CACHE_MS = 10 * 60000;
const READ_MS = 80000;

// One browser and one context stay open so the booking site's scripts are reused, and pictures are
// switched off. The free server is too small to load more than one page at a time, so reads queue.
let contextPromise = null;
function getContext() {
  contextPromise ||= (async () => {
    const browser = await chromium.launch({ headless: true, args: ['--no-sandbox', '--disable-dev-shm-usage', '--disable-extensions', '--blink-settings=imagesEnabled=false'] });
    browser.on('disconnected', () => { contextPromise = null; });
    return browser.newContext({ locale: 'en-IN', timezoneId: 'Asia/Kolkata' });
  })().catch(e => { contextPromise = null; throw e; });
  return contextPromise;
}
let queue = Promise.resolve();
function inTurn(job) {
  const run = queue.then(job);
  queue = run.catch(() => {});
  return run;
}

function sendJson(res, status, data) {
  res.status(status).set('Cache-Control', 'no-store').json(data);
}
function validDate(s) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s || '')) return false;
  const d = new Date(`${s}T00:00:00Z`);
  return Number.isFinite(d.valueOf()) && d.toISOString().slice(0, 10) === s;
}
function buildUrl(id, hotel, arrive, depart, adults, rooms) {
  const q = new URLSearchParams({ adult: String(adults), arrive, chain: '24188', child: '0', currency: 'INR', depart,
    hotel: String(id), level: 'hotel', locale: 'en-US', pagetype: 'others', productcurrency: 'INR', rooms: String(rooms),
    theme: hotel.theme, themecode: hotel.theme });
  if (hotel.brand === 'O') {
    q.set('brand', 'OB');
    q.set('config', hotel.cfg);
    q.set('configcode', hotel.cfg);
  }
  const base = process.env.TEST_BOOKING_URL || `https://res.${hotel.brand === 'O' ? 'oberoihotels' : 'tridenthotels'}.com/`;
  return `${base}?${q}`;
}
function classifyRate(roomName, title, text) {
  const t = `${title} ${text}`.toLowerCase();
  if (/rack rate/.test(t)) return 'rack';
  if (/suite/.test(roomName.toLowerCase()) && /best available rate/.test(t)) return 'suite';
  if (/room only rate|room only$/.test(t)) return 'ro';
  if (/room and breakfast rate|room with breakfast|breakfast rate/.test(t)) return 'bb';
  return null;
}
function parseMoney(text) {
  const m = text.match(/₹\s*([\d,]+)(?:\.\d{1,2})?/);
  return m ? Number(m[1].replaceAll(',', '')) : null;
}
async function scrape(id, hotel, arrive, depart, adults, rooms) {
  const page = await (await getContext()).newPage();
  try {
    await page.goto(buildUrl(id, hotel, arrive, depart, adults, rooms), { waitUntil: 'commit', timeout: 40000 });
    await page.waitForFunction(() => document.querySelector('[id^="auto-parent-card-"]') ||
      /we are closed on|not available|no rooms? available|no availability/i.test(document.body?.innerText || ''), null, { timeout: READ_MS - 10000, polling: 500 }).catch(() => {});
    await page.waitForTimeout(300);
    const data = await page.evaluate(() => {
      const visible = el => !!(el.offsetWidth || el.offsetHeight || el.getClientRects().length);
      const headingText = el => Array.from(el.querySelectorAll('h1,h2,h3,h4,h5,h6')).map(h => h.innerText.trim()).filter(Boolean);
      const cards = Array.from(document.querySelectorAll('[id^="auto-parent-card-"]')).filter(visible);
      const rooms = cards.map(card => {
        const heads = headingText(card);
        const name = heads.find(h => !/^details for\b/i.test(h)) || '';
        const plans = Array.from(card.querySelectorAll('[id^="auto-child-card-"]')).filter(visible).map(plan => ({
          title: headingText(plan).find(h => /^details for\b/i.test(h)) || '',
          text: plan.innerText || '',
          includes: Array.from(plan.querySelectorAll('li')).map(item => item.innerText.trim()).filter(Boolean)
        }));
        return { name, plans };
      }).filter(x => x.name);
      return { rooms, body: document.body.innerText || '', pageTitle: document.title };
    });
    const categories = [];
    for (const room of data.rooms) {
      let ro = null, bb = null, suite = null, incRo = '', incBb = '';
      for (const plan of room.plans) {
        const type = classifyRate(room.name, plan.title, plan.text);
        const price = parseMoney(plan.text);
        if (price == null) continue;
        const includes = plan.includes || [];
        if (type === 'ro') { ro = price; incRo = includes.join(', '); }
        else if (type === 'bb') { bb = price; incBb = includes.join(', '); }
        else if (type === 'suite') suite = price;
      }
      if (ro != null || bb != null) categories.push([room.name, ro, bb, '', incRo, incBb]);
      else if (suite != null) categories.push([room.name, null, suite, 'suite', '', 'Accommodation, Daily breakfast, Internet access']);
    }
    if (categories.length) return { status: 'rates', date: arrive, fetchedAt: new Date().toISOString(), source: buildUrl(id, hotel, arrive, depart, adults, rooms), categories };
    const body = data.body;
    const dateText = new Date(`${arrive}T00:00:00Z`).toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric', timeZone: 'UTC' });
    const explicitDateUnavailable = body.includes(dateText) && /not available|no rooms? available|no availability/i.test(body);
    if (explicitDateUnavailable) return { status: 'soldout', date: arrive, fetchedAt: new Date().toISOString(), source: buildUrl(id, hotel, arrive, depart, adults, rooms), categories: [] };
    if (/we are closed on|closed for (?:upgradation|renovation)|temporarily closed/i.test(body)) return { status: 'closed', date: arrive, fetchedAt: new Date().toISOString(), source: buildUrl(id, hotel, arrive, depart, adults, rooms), categories: [] };
    return { status: 'not_checked', date: arrive, fetchedAt: new Date().toISOString(), source: buildUrl(id, hotel, arrive, depart, adults, rooms), categories: [], message: 'The official page returned no room cards and did not confirm a sold-out result.' };
  } finally {
    await page.close().catch(() => {});
  }
}
function allowedOrigin(origin) {
  return !origin || origin === 'null' || allowedOrigins.includes(origin);
}
app.use((req, res, next) => {
  const origin = req.headers.origin;
  if (origin && !allowedOrigin(origin)) return sendJson(res, 403, { error: 'This site is not allowed to use the rate connector.' });
  res.set('Access-Control-Allow-Origin', origin && origin !== 'null' ? origin : '*');
  res.set('Vary', 'Origin');
  res.set('Access-Control-Allow-Methods', 'GET, OPTIONS');
  res.set('Access-Control-Allow-Headers', 'Content-Type');
  if (req.method === 'OPTIONS') return res.sendStatus(204);
  next();
});
app.get('/health', (_req, res) => res.json({ ok: true, service: 'FIT Rate Desk live rates' }));
app.get('/api/stay', async (req, res) => {
  const id = Number(req.query.hotel);
  const h = hotels[id];
  const arrive = String(req.query.arrive || '');
  const depart = String(req.query.depart || '');
  const adults = Number(req.query.adults || 2);
  const rooms = Number(req.query.rooms || 1);
  const length = (new Date(`${depart}T00:00:00Z`) - new Date(`${arrive}T00:00:00Z`)) / 86400000;
  if (!h || !validDate(arrive) || !validDate(depart) || !Number.isInteger(length) || length < 1 || length > 31 || !Number.isInteger(adults) || adults < 1 || adults > 8 || !Number.isInteger(rooms) || rooms < 1 || rooms > 5) {
    return sendJson(res, 400, { error: 'Choose a supported hotel, a 1–31 night stay, 1–8 adults, and 1–5 rooms.' });
  }
  const ip = req.ip || 'unknown';
  const now = Date.now();
  const prior = (hits.get(ip) || []).filter(t => now - t < 60000);
  if (prior.length >= 40) return sendJson(res, 429, { error: 'Rate checks are temporarily limited. Try again in a minute.' });
  prior.push(now); hits.set(ip, prior);
  if (hits.size > 1000) for (const [k, v] of hits) if (now - v[v.length - 1] > 60000) hits.delete(k);
  if (cache.size > 2000) for (const [k, v] of cache) if (now - v.time > CACHE_MS) cache.delete(k);
  let gone = false;
  res.on('close', () => { if (!res.writableEnded) gone = true; });
  try {
    const dates = Array.from({ length }, (_, i) => {
      const d = new Date(`${arrive}T00:00:00Z`); d.setUTCDate(d.getUTCDate() + i); return d.toISOString().slice(0, 10);
    });
    const nights = new Array(dates.length);
    let cursor = 0;
    async function worker() {
      while (cursor < dates.length) {
        const ix = cursor++;
        const date = dates[ix];
        const key = `${id}|${date}|${adults}|${rooms}`;
        const cached = cache.get(key);
        if (cached && req.query.fresh !== '1' && now - cached.time < CACHE_MS) nights[ix] = { ...cached.value, cached: true };
        else {
          // Skip the work if the person has already moved on to another search.
          const value = await inTurn(() => gone ? null : scrape(id, h, date, dates[ix + 1] || depart, adults, rooms));
          if (!value) return;
          if (value.status !== 'not_checked') cache.set(key, { time: Date.now(), value });
          nights[ix] = value;
        }
      }
    }
    await worker();
    if (gone) return;
    return sendJson(res, 200, { status: 'ok', hotel: id, arrive, depart, fetchedAt: new Date().toISOString(), nights });
  } catch (e) {
    if (gone) return;
    return sendJson(res, 502, { error: 'The hotel booking page could not be read right now. Retry or open its official page.', detail: String(e.message || e).slice(0, 240) });
  }
});
app.listen(port, '0.0.0.0', () => { console.log(`FIT Rate Desk live API listening on ${port}`); getContext().catch(e => console.error('Browser did not start:', e.message)); });
