// Lets the site open with no signal. Serves the saved copy, then refreshes it.
const CACHE = 'tracker-v59';
const SHELL = ['./', 'index.html', 'workout.html', 'styles.css', 'app.js', 'workout-session.js', 'workout-dumbbells.gif', 'budget-bills.gif', 'homework-pens.gif', 'firebase-config.js',
  ...['app', 'auth', 'firestore'].map(n => `https://www.gstatic.com/firebasejs/11.10.0/firebase-${n}.js`)];
self.addEventListener('install', e => e.waitUntil(caches.open(CACHE).then(c => c.addAll(SHELL)).then(() => self.skipWaiting())));
self.addEventListener('activate', e => e.waitUntil(caches.keys().then(keys => Promise.all(keys.filter(k => k.startsWith('tracker-') && k !== CACHE).map(k => caches.delete(k)))).then(() => self.clients.claim())));
self.addEventListener('fetch', e => {
  const u = new URL(e.request.url);
  const ours = u.origin === location.origin && !u.pathname.startsWith('/__/');
  if (['localhost', '127.0.0.1'].includes(location.hostname)) return;
  if (e.request.method !== 'GET' || !(ours || u.host === 'www.gstatic.com')) return;
  e.respondWith(caches.open(CACHE).then(async c => {
    const hit = await c.match(e.request);
    try {
      const response = await fetch(e.request);
      if (response.ok) c.put(e.request, response.clone());
      return response;
    } catch (error) {
      if (hit) return hit;
      throw error;
    }
  }));
});
