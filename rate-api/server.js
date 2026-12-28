import express from 'express';
import { chromium } from 'playwright';

const app = express();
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
let browserPromise;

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
  return `https://res.${hotel.brand === 'O' ? 'oberoihotels' : 'tridenthotels'}.com/?${q}`;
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
  browserPromise ||= chromium.launch({ headless: true, args: ['--no-sandbox'] });
  const browser = await browserPromise;
  const context = await browser.newContext({ locale: 'en-IN', timezoneId: 'Asia/Kolkata' });
  const page = await context.newPage();
  try {
    await page.goto(buildUrl(id, hotel, arrive, depart, adults, rooms), { waitUntil: 'domcontentloaded', timeout: 45000 });
    await page.locator('[id^="auto-parent-card-"]').first().waitFor({ timeout: 16000 }).catch(() => {});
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
    if (/closed for (?:upgradation|renovation)|temporarily closed/i.test(body)) return { status: 'closed', date: arrive, fetchedAt: new Date().toISOString(), source: buildUrl(id, hotel, arrive, depart, adults, rooms), categories: [] };
    return { status: 'not_checked', date: arrive, fetchedAt: new Date().toISOString(), source: buildUrl(id, hotel, arrive, depart, adults, rooms), categories: [], message: 'The official page returned no room cards and did not confirm a sold-out result.' };
  } finally {
    await context.close();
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
        if (cached && now - cached.time < 30000) nights[ix] = { ...cached.value, cached: true };
        else {
          const value = await scrape(id, h, date, dates[ix + 1] || depart, adults, rooms);
          cache.set(key, { time: now, value });
          nights[ix] = value;
        }
      }
    }
    await Promise.all([worker(), worker(), worker()]);
    return sendJson(res, 200, { status: 'ok', hotel: id, arrive, depart, fetchedAt: new Date().toISOString(), nights });
  } catch (e) {
    return sendJson(res, 502, { error: 'The hotel booking page could not be read right now. Retry or open its official page.', detail: String(e.message || e).slice(0, 240) });
  }
});
app.listen(port, '0.0.0.0', () => console.log(`FIT Rate Desk live API listening on ${port}`));
