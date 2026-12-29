import { DurableObject } from 'cloudflare:workers';
import { SHELTER, endOf, isLive } from '../alerts.js';
import { newKeys, send, unb64 } from './push.js';

const MAX_PHONES = 20; // keeps each check inside the free plan's 50 outgoing requests
const PUSH_HOSTS = /^(fcm\.googleapis\.com|updates\.push\.services\.mozilla\.com|web\.push\.apple\.com|[\w.-]+\.push\.apple\.com|[\w.-]+\.notify\.windows\.com)$/;

class Refused extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

// One warning is re-issued many times under new ids; its VTEC event number stays the same.
export function alertKey(a) {
  const vtec = a.parameters?.VTEC?.[0]?.match(/\.(\w{4}\.\w{2}\.\w\.\d{4})\./)?.[1];
  return vtec || a.id;
}

function readSubscription(body, origin) {
  const { subscription: s, lat, lon, place } = body ?? {};
  let host = '';
  try { const u = new URL(s.endpoint); if (u.protocol === 'https:' && !u.port) host = u.hostname; } catch {}
  if (!PUSH_HOSTS.test(host) || s.endpoint.length > 2000) throw new Refused(400, 'Unknown push service');
  try {
    if (unb64(s.keys.p256dh).length !== 65 || unb64(s.keys.auth).length !== 16) throw 0;
  } catch { throw new Refused(400, 'Bad subscription keys'); }
  if (!Number.isFinite(lat) || !Number.isFinite(lon) || Math.abs(lat) > 90 || Math.abs(lon) > 180) throw new Refused(400, 'Bad location');
  return { endpoint: s.endpoint, p256dh: s.keys.p256dh, auth: s.keys.auth, origin,
    lat: +lat.toFixed(3), lon: +lon.toFixed(3), place: String(place ?? '').slice(0, 80) };
}

// A single object holds everything, so two checks can never send the same warning twice.
export class Watcher extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.sql.exec(`CREATE TABLE IF NOT EXISTS phones(endpoint TEXT PRIMARY KEY, p256dh TEXT, auth TEXT, origin TEXT, lat REAL, lon REAL, place TEXT, checked INTEGER);
      CREATE TABLE IF NOT EXISTS sent(endpoint TEXT, alert TEXT, until INTEGER, PRIMARY KEY(endpoint, alert));`);
    ctx.blockConcurrencyWhile(async () => {
      this.keys = await ctx.storage.get('keys');
      if (!this.keys) await ctx.storage.put('keys', this.keys = await newKeys());
    });
  }

  async fetch(request) {
    const url = new URL(request.url);
    try {
      if (request.method === 'GET' && url.pathname === '/api/key') return Response.json({ key: this.keys.publicKey });
      if (request.method !== 'POST') throw new Refused(404, 'Not found');
      const body = await request.json().catch(() => { throw new Refused(400, 'Bad request'); });
      if (url.pathname === '/api/subscribe') return Response.json(this.subscribe(readSubscription(body, url.origin)));
      const phone = this.sql.exec('SELECT * FROM phones WHERE endpoint = ?', String(body?.endpoint)).toArray()[0];
      if (url.pathname === '/api/unsubscribe') { if (phone) this.forget(phone.endpoint); return Response.json({ ok: true }); }
      if (url.pathname === '/api/test') {
        if (!phone) throw new Refused(404, 'This phone is not signed up');
        const ok = await this.push(phone, { title: 'TEST. Not a real alert.', body: 'Notifications are working on this phone.', tag: 'test' }, 300);
        if (!ok) throw new Refused(502, 'The push service refused the message');
        return Response.json({ ok: true });
      }
      throw new Refused(404, 'Not found');
    } catch (e) {
      if (!e.status) console.error(e);
      return Response.json({ error: e.status ? e.message : 'Server error' }, { status: e.status || 500 });
    }
  }

  subscribe(p) {
    const old = this.sql.exec('SELECT lat, lon, checked FROM phones WHERE endpoint = ?', p.endpoint).toArray()[0];
    if (!old && this.sql.exec('SELECT count(*) AS n FROM phones').one().n >= MAX_PHONES) throw new Refused(503, 'Too many phones are signed up');
    const checked = old && old.lat === p.lat && old.lon === p.lon ? old.checked : null;
    this.sql.exec('INSERT OR REPLACE INTO phones VALUES (?,?,?,?,?,?,?,?)', p.endpoint, p.p256dh, p.auth, p.origin, p.lat, p.lon, p.place, checked);
    return { checked: old?.checked ?? null };
  }

  forget(endpoint) {
    this.sql.exec('DELETE FROM phones WHERE endpoint = ?', endpoint);
    this.sql.exec('DELETE FROM sent WHERE endpoint = ?', endpoint);
  }

  async push(phone, message, ttl) {
    try {
      const r = await send(phone, message, ttl, this.keys);
      if (r.status === 404 || r.status === 410) this.forget(phone.endpoint); // notifications were turned off on the phone
      if (!r.ok) console.error('push failed', r.status, (await r.text()).slice(0, 200));
      return r.ok;
    } catch (e) { console.error('push failed', String(e)); return false; }
  }

  async check() {
    if (this.checking) return;
    this.checking = true;
    try {
      this.sql.exec('DELETE FROM sent WHERE until < ?', Date.now() - 3600e3);
      const places = Map.groupBy(this.sql.exec('SELECT * FROM phones').toArray(), p => p.lat + ',' + p.lon);
      await Promise.all([...places].map(([at, phones]) => this.checkPlace(at, phones)));
    } finally { this.checking = false; }
  }

  async checkPlace(at, phones) {
    let alerts;
    try {
      const r = await fetch('https://api.weather.gov/alerts/active?point=' + at, {
        headers: { 'User-Agent': 'tornado-shelter-check', Accept: 'application/geo+json' }, signal: AbortSignal.timeout(20000) });
      if (!r.ok) throw new Error('status ' + r.status);
      alerts = (await r.json()).features.map(f => f.properties).filter(isLive);
    } catch (e) { console.error('weather check failed, retrying next minute', String(e)); return; }
    this.sql.exec('UPDATE phones SET checked = ? WHERE lat = ? AND lon = ?', Date.now(), phones[0].lat, phones[0].lon);
    const shelter = alerts.filter(a => SHELTER.includes(a.event)).sort((a, b) => SHELTER.indexOf(a.event) - SHELTER.indexOf(b.event));
    await Promise.all(phones.map(async phone => {
      const fresh = shelter.filter(a => !this.sql.exec('SELECT 1 FROM sent WHERE endpoint = ? AND alert = ?', phone.endpoint, alertKey(a)).toArray().length);
      if (!fresh.length) return;
      const until = Math.max(...fresh.map(a => endOf(a) || Date.now() + 3600e3));
      const names = [...new Set(fresh.map(a => a.event))].join(', ');
      const ok = await this.push(phone, {
        title: 'SHELTER IN PLACE',
        body: `${names}${phone.place ? ' near ' + phone.place : ' at your saved location'}. ` + (fresh[0].event === 'Tornado Warning'
          ? 'Go to a basement or small inside room on the lowest floor now.' : 'Get inside now. Tap for details.'),
        tag: alertKey(fresh[0]), until
      }, Math.max(60, Math.floor((until - Date.now()) / 1000)));
      // Marked only once accepted, so a failed send is tried again next minute.
      if (ok) for (const a of fresh) this.sql.exec('INSERT OR REPLACE INTO sent VALUES (?,?,?)', phone.endpoint, alertKey(a), endOf(a) || until);
    }));
  }
}

const watcher = env => env.WATCHER.get(env.WATCHER.idFromName('main'));

export default {
  fetch: (request, env) => new URL(request.url).pathname.startsWith('/api/') ? watcher(env).fetch(request) : new Response('Not found', { status: 404 }),
  scheduled: (event, env) => watcher(env).check()
};
