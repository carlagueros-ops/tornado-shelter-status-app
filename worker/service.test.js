// Runs the built service in Cloudflare's local runtime with a pretend weather service and push service.
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import * as ece from 'http_ece';
import { Miniflare, Response, convertV4MiniflareOptions } from 'miniflare';

let mf, weather, pushStatus, pushes, queries;
const alert = (event, etn = '0001', extra = {}) => ({ properties: { id: crypto.randomUUID(), event, status: 'Actual', messageType: 'Alert',
  ends: new Date(Date.now() + 18e5).toISOString(), parameters: { VTEC: [`/O.NEW.KOUN.TO.W.${etn}.000000T0000Z-261229T2000Z/`] }, ...extra } });

function phone(name) {
  const ecdh = crypto.createECDH('prime256v1'); ecdh.generateKeys();
  const auth = crypto.randomBytes(16);
  return { ecdh, auth, sub: { endpoint: 'https://fcm.googleapis.com/fcm/send/' + name, keys: { p256dh: ecdh.getPublicKey('base64url'), auth: auth.toString('base64url') } } };
}
const read = (p, push) => JSON.parse(ece.decrypt(push.body, { version: 'aes128gcm', privateKey: p.ecdh, authSecret: p.auth }));
const post = (path, body) => mf.dispatchFetch('https://app.test/api/' + path, { method: 'POST', body: JSON.stringify(body) });
const join = (p, lat = 35.4) => post('subscribe', { subscription: p.sub, lat, lon: -97.5, place: 'Moore, OK' });
const tick = async () => (await mf.getWorker()).scheduled({ cron: '* * * * *' });

beforeEach(() => {
  weather = []; pushStatus = 201; pushes = []; queries = [];
  mf = new Miniflare(convertV4MiniflareOptions({ modules: true, scriptPath: '.build/index.js', compatibilityDate: '2026-11-01',
    durableObjects: { WATCHER: { className: 'Watcher', useSQLite: true } },
    async outboundService(req) {
      if (req.url.startsWith('https://api.weather.gov/')) {
        queries.push(req.url);
        return weather === 'down' ? new Response('no', { status: 500 }) : Response.json({ features: weather });
      }
      pushes.push({ url: req.url, headers: req.headers, body: Buffer.from(await req.arrayBuffer()) });
      return new Response(null, { status: pushStatus });
    } }));
});
afterEach(() => mf.dispose());

test('sends one readable, correctly signed notification per tornado warning', async () => {
  const p = phone('a');
  assert.equal((await join(p)).status, 200);
  await tick(); assert.equal(pushes.length, 0);
  weather = [alert('Flood Warning', '0009'), alert('Tornado Watch', '0008'), alert('Tornado Warning')];
  await tick();
  assert.equal(pushes.length, 1);
  const m = read(p, pushes[0]);
  assert.equal(m.title, 'SHELTER IN PLACE');
  assert.match(m.body, /^Tornado Warning near Moore, OK/);
  assert.equal(pushes[0].headers.get('urgency'), 'high');
  assert.ok(+pushes[0].headers.get('ttl') > 1700);

  const { key } = await (await mf.dispatchFetch('https://app.test/api/key')).json();
  const [, jwt, k] = pushes[0].headers.get('authorization').match(/^vapid t=(.+), k=(.+)$/);
  assert.equal(k, key);
  const raw = Buffer.from(key, 'base64url'), [h, b, s] = jwt.split('.');
  const pub = crypto.createPublicKey({ format: 'jwk', key: { kty: 'EC', crv: 'P-256', x: raw.subarray(1, 33).toString('base64url'), y: raw.subarray(33).toString('base64url') } });
  assert.ok(crypto.verify('sha256', Buffer.from(h + '.' + b), { key: pub, dsaEncoding: 'ieee-p1363' }, Buffer.from(s, 'base64url')));
  assert.equal(JSON.parse(Buffer.from(b, 'base64url')).aud, 'https://fcm.googleapis.com');

  weather = [alert('Tornado Warning', '0001', { messageType: 'Update' })]; // same storm, re-issued under a new id
  await tick(); assert.equal(pushes.length, 1);
  weather.push(alert('Tornado Warning', '0002'));
  await tick(); assert.equal(pushes.length, 2);
});

test('retries after the weather service or the push service fails', async () => {
  await join(phone('a'));
  weather = 'down'; await tick(); assert.equal(pushes.length, 0);
  weather = [alert('Tornado Warning')]; pushStatus = 500; await tick();
  pushStatus = 201; await tick(); await tick();
  assert.equal(pushes.length, 2);
});

test('ignores test, cancelled and expired alerts', async () => {
  await join(phone('a'));
  weather = [alert('Tornado Warning', '1', { status: 'Test' }), alert('Tornado Warning', '2', { messageType: 'Cancel' }), alert('Tornado Warning', '3', { ends: '2020-01-01T00:00:00Z' })];
  await tick(); assert.equal(pushes.length, 0);
});

test('follows location updates, and stops for phones that turned off', async () => {
  const p = phone('a');
  await join(p); await join(p, 40.71284); await tick();
  assert.deepEqual(queries, ['https://api.weather.gov/alerts/active?point=40.713,-97.5']);
  assert.ok((await (await join(p, 40.71284)).json()).checked > Date.now() - 6e4);
  weather = [alert('Tornado Warning')]; pushStatus = 410; await tick(); await tick();
  assert.equal(pushes.length, 1);
  await join(p); await post('unsubscribe', { endpoint: p.sub.endpoint }); await tick();
  assert.equal(pushes.length, 1);
});

test('test button works only for signed-up phones, and bad sign-ups are refused', async () => {
  const p = phone('a');
  assert.equal((await post('test', { endpoint: p.sub.endpoint })).status, 404);
  await join(p);
  assert.equal((await post('test', { endpoint: p.sub.endpoint })).status, 200);
  assert.match(read(p, pushes[0]).title, /Not a real alert/);
  for (const endpoint of ['https://evil.example/x', 'http://fcm.googleapis.com/x', 'https://fcm.googleapis.com.evil.example/x', 'nope'])
    assert.equal((await post('subscribe', { subscription: { ...p.sub, endpoint }, lat: 35, lon: -97 })).status, 400);
  assert.equal((await post('subscribe', { subscription: p.sub, lat: 'x', lon: -97 })).status, 400);
  assert.equal((await post('subscribe', null)).status, 400);
  assert.equal((await mf.dispatchFetch('https://app.test/api/subscribe', { method: 'POST', body: '{' })).status, 400);
});

test('limits sign-ups, and serves phones in the same place with one weather check', async () => {
  for (let i = 0; i < 20; i++) assert.equal((await join(phone('p' + i))).status, 200);
  assert.equal((await join(phone('extra'))).status, 503);
  weather = [alert('Tornado Warning')]; await tick();
  assert.equal(queries.length, 1); assert.equal(pushes.length, 20);
});
