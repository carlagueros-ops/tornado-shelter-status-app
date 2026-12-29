// The "Turn on notifications" controls. They stay hidden where the notification service isn't running.
const $ = id => document.getElementById(id);
const post = async (path, body) => {
  const r = await fetch('api/' + path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(15000) });
  const out = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(out.error || 'The notification service did not answer');
  return out;
};
const b64 = buf => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const bytes = s => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), c => c.charCodeAt(0));

let key = null, reg = null, sub = null, spot = null, savedAt = 0, saved = '', able = true;
const say = t => { $('nstat').textContent = t; };
const clock = t => new Date(t).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });

function draw() {
  $('non').hidden = !!sub || !able; $('ntest').hidden = $('noff').hidden = !sub;
  $('non').disabled = !spot;
}

async function save() {
  const { checked } = await post('subscribe', { subscription: sub.toJSON(), ...spot });
  savedAt = Date.now(); saved = spot.lat + ',' + spot.lon;
  const where = spot.place ? 'near ' + spot.place : 'at your current location';
  if (checked && Date.now() - checked > 5 * 60e3)
    say(`Notifications may not be working. The service last checked the weather ${new Date(checked).toLocaleString()}.`);
  else say(`Notifications are on for tornado warnings ${where}.${checked ? ` Service last checked at ${clock(checked)}.` : ''} If you travel, open this app there to update your location.`);
}

async function turnOn() {
  $('non').disabled = true;
  try {
    // Must come first: phones only allow this question straight after a tap.
    if (await Notification.requestPermission() !== 'granted') return say('Notifications are blocked. Allow them for this app in your phone’s settings, then try again.');
    say('Turning on…');
    sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: bytes(key) });
    await save();
  } catch (e) {
    await sub?.unsubscribe().catch(() => {}); sub = null;
    say(`Notifications are off. ${e.message}.`);
  } finally { draw(); }
}

async function turnOff() {
  try {
    const endpoint = sub.endpoint;
    await sub.unsubscribe(); sub = null; saved = '';
    say('Notifications are off.');
    await post('unsubscribe', { endpoint });
  } catch (e) { if (sub) say(`Could not turn off. ${e.message}.`); }
  draw();
}

async function test() {
  $('ntest').disabled = true;
  try { await post('test', { endpoint: sub.endpoint }); say('Test sent. It should appear within a few seconds.'); }
  catch (e) { say(`The test failed. ${e.message}.`); }
  $('ntest').disabled = false;
}

// Called after every good weather check, so the service follows the phone while the app is open.
export async function located(where) {
  spot = where; draw();
  if (!sub || (saved === spot.lat + ',' + spot.lon && Date.now() - savedAt < 5 * 60e3)) return;
  try { await save(); } catch (e) { say(`Your location could not be updated for notifications. ${e.message}.`); }
}

export async function start() {
  try {
    const r = await fetch('api/key', { cache: 'no-store', signal: AbortSignal.timeout(15000) });
    if (r.ok) key = (await r.json()).key;
  } catch {}
  if (!key) return;
  $('notify').hidden = false;
  if (!('serviceWorker' in navigator) || !('PushManager' in window) || !('Notification' in window)) {
    able = false; draw();
    return say(/iPhone|iPad|Macintosh/.test(navigator.userAgent)
      ? 'To get notifications on iPhone: tap Share, then Add to Home Screen, and open the app from there.'
      : 'This browser can’t receive notifications.');
  }
  $('non').onclick = turnOn; $('noff').onclick = turnOff; $('ntest').onclick = test;
  try {
    await navigator.serviceWorker.register('sw.js');
    reg = await navigator.serviceWorker.ready;
    sub = await reg.pushManager.getSubscription();
    if (sub && (Notification.permission !== 'granted' || b64(sub.options.applicationServerKey) !== key)) {
      await sub.unsubscribe(); sub = null;
      say('Notifications have stopped working on this phone. Turn them on again.');
    }
  } catch (e) { say(`Notifications can’t start. ${e.message}.`); }
  draw();
  if (spot) located(spot);
}
