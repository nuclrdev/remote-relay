'use strict';

// Makes the page installable and lets it open without a network: the page itself is
// fetched fresh when it can be, and the last copy is used when it cannot.

const CACHE = 'nuclr-remote-26';
const SHELL = ['./', 'crypto.js', 'app.js', 'app.css', 'manifest.webmanifest', 'icon.svg', 'icon-192.png', 'icon-96.png'];

self.addEventListener('install', (event) => {
	event.waitUntil(caches.open(CACHE).then((cache) => cache.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (event) => {
	event.waitUntil(caches.keys()
		.then((keys) => Promise.all(keys.filter((key) => key !== CACHE).map((key) => caches.delete(key))))
		.then(() => self.clients.claim()));
});

self.addEventListener('fetch', (event) => {
	const request = event.request;
	if (request.method !== 'GET' || new URL(request.url).origin !== location.origin) {
		return;
	}
	event.respondWith(fetch(request)
		.then((response) => {
			if (response.ok) {
				const copy = response.clone();
				caches.open(CACHE).then((cache) => cache.put(request, copy));
			}
			return response;
		})
		.catch(() => caches.match(request, { ignoreSearch: true })));
});

// Notifications Commander sends, encrypted to this browser: Commander needs an answer, or
// an agent finished. A newer one for the same window replaces the older.
self.addEventListener('push', (event) => {
	let message = {};
	try {
		message = event.data ? event.data.json() : {};
	} catch {
		// Not ours to read; still say something, as every push must.
	}
	event.waitUntil(self.registration.showNotification(message.title || 'Nuclr Commander', {
		body: message.body || '',
		tag: message.tag || 'nuclr',
		renotify: true,
		icon: 'icon-192.png',
		badge: 'icon-96.png',
		vibrate: [40, 60, 40],
		data: { window: message.window || null },
	}));
});

// Tapped: bring the page forward on that window, opening the page when it is closed.
self.addEventListener('notificationclick', (event) => {
	event.notification.close();
	const target = event.notification.data && event.notification.data.window;
	event.waitUntil((async () => {
		const pages = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
		for (const page of pages) {
			if (new URL(page.url).origin === location.origin) {
				await page.focus();
				page.postMessage({ open: target });
				return;
			}
		}
		await self.clients.openWindow(target ? './?open=' + encodeURIComponent(target) : './');
	})());
});
