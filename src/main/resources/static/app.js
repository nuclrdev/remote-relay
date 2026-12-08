'use strict';

// Nuclr Remote: watches - and, when allowed, drives - the chat windows of one Nuclr Commander
// through the relay.
//
// The pairing link's fragment, which the browser does not send when it loads the page, holds
// the room to meet the desktop in and a one-time pairing code. The phone makes a key of its
// own, sends it to the desktop sealed with that code, and keeps it; from then on every
// connection starts a session keyed from it, and everything said is sealed (crypto.js).
// The relay only ever passes sealed messages on.

const ROOM_KEY = 'nuclr.remote.room';
const DEVICE_KEY = 'nuclr.remote.device.';
const $ = (id) => document.getElementById(id);

const ui = {
	back: $('back'), title: $('title'), subtitle: $('subtitle'), link: $('link'), bell: $('bell'),
	pair: $('pair'), windows: $('windows'), conversation: $('conversation'),
	composer: $('composer'), text: $('text'), send: $('send'), stop: $('stop'), toast: $('toast'),
	activity: $('activity'), typing: $('typing'), verb: $('verb'), clock: $('clock'), banner: $('banner'), jump: $('jump'),
	chips: $('chips'), pills: $('pills'), mic: $('mic'), install: $('install'),
	attach: $('attach'), files: $('files'), attachments: $('attachments'),
	tabs: $('tabs'), sheet: $('sheet'), historyView: $('history'), mark: $('mark'),
	heading: document.querySelector('header .heading'),
};

// The projects this phone may use, for its tabs: { id, name, control, agents: [{ id, name }] }.
let projects = [];
// Whether the history screen is the one shown.
let historyShown = false;

// What the agent in the open window is doing, said in the bar under the header.
let verb = 'Working';
// The agent's suggested next messages in the open window, the likeliest first; empty when none stands.
let suggestions = [];
// Output that arrived below while the user had scrolled up.
let unseen = 0;
// How many events of the open window stayed on the desktop, older than its snapshot.
let earlierEvents = 0;
// When each window was last looked at, for the list's unread dots.
const seenAt = JSON.parse(localStorage.getItem('nuclr.remote.seen') || '{}');

// The one-time code from a pairing link, until it is used.
let pairingCode = null;
let room = roomFromLink() || localStorage.getItem(ROOM_KEY);
// This phone's id and key for the desktop in this room, once paired: { id, key }.
let device = loadDevice();
// A pairing under way: the id and key offered, kept once the desktop says yes.
let offered = null;
// The session of this connection: { key, sent, received, ready, cn }.
let session = null;
// Sealing and opening are asynchronous; these keep messages in the order they came.
let incoming = Promise.resolve();
let outgoing = Promise.resolve();
let socket = null;
let retries = 0;
let retryTimer = null;
let desktopOnline = false;
let windows = [];
// Projects open in Commander that this phone may not use: { projectId, project }.
let locked = [];
let current = null;

// What the open conversation is drawing into.
let tools = new Map();
let permissions = new Map();
let reply = null;
let thought = null;
// The fold the agent's tool calls and thinking go into until it says something else:
// { node, summary, steps, kinds: Map(icon -> count), failed }.
let actions = null;
// What ends a fold: anything that shows on its own between the agent's steps.
const SHOWN_ALONE = new Set(['user', 'message', 'permission', 'turnEnded', 'notice', 'image', 'generatedFile',
	'filesChanged', 'forked']);
/**
 * Whether the page keeps to the newest as it arrives. Asked of the reader's last move
 * rather than of where the page is: a reply streaming fast grows faster than a finger
 * can leave the bottom, so "near the end" would pull them back down every time.
 */
let following = true;
let lastScrollY = 0;
let renderQueued = new Set();
let renderRequest = null;
// Blocks that arrived while a reply was still unfolding, kept out of sight until it has.
let heldBack = [];
const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)');
// Natural token streaming already arrives gently. Some backends deliver a whole answer in
// one event instead; reveal only those large jumps, quickly enough not to hold the reader up.
const LARGE_REPLY_CHUNK = 240;
// Permission requests of the open window still waiting for an answer.
let waiting = new Set();

function roomFromLink() {
	const match = /[#&]r=([A-Za-z0-9_-]{22,64})/.exec(location.hash);
	if (!match) {
		return null;
	}
	const code = /[#&]p=([A-Za-z0-9_-]{16,64})/.exec(location.hash);
	pairingCode = code ? code[1] : null;
	localStorage.setItem(ROOM_KEY, match[1]);
	history.replaceState(null, '', location.pathname);
	return match[1];
}

// A pairing link opened where the page already is changes only the fragment, which does not
// reload the page: reload it, so the link's room and code are read.
window.addEventListener('hashchange', () => {
	if (/[#&]r=/.test(location.hash)) {
		location.reload();
	}
});

function loadDevice() {
	try {
		const stored = room && JSON.parse(localStorage.getItem(DEVICE_KEY + room) || 'null');
		return stored && stored.id && stored.key ? stored : null;
	} catch {
		return null;
	}
}

function deviceName() {
	const ua = navigator.userAgent;
	const system = /Android/.test(ua) ? 'Android' : /iPhone|iPad/.test(ua) ? 'iPhone'
		: /Windows/.test(ua) ? 'Windows' : /Mac OS/.test(ua) ? 'Mac' : /Linux/.test(ua) ? 'Linux' : 'Phone';
	const browser = /Edg\//.test(ua) ? 'Edge' : /Firefox\//.test(ua) ? 'Firefox' : /Chrome\//.test(ua) ? 'Chrome'
		: /Safari\//.test(ua) ? 'Safari' : 'browser';
	return `${system} · ${browser}`;
}

// ---- connection -------------------------------------------------------------------------

function connect() {
	clearTimeout(retryTimer);
	if (!room || (socket && socket.readyState <= WebSocket.OPEN)) {
		return;
	}
	const base = location.pathname.replace(/[^/]*$/, '');
	const scheme = location.protocol === 'https:' ? 'wss' : 'ws';
	socket = new WebSocket(`${scheme}://${location.host}${base}ws/viewer?room=${room}`);
	socket.onopen = () => {
		retries = 0;
		showLink();
	};
	socket.onmessage = (message) => {
		let body;
		try {
			body = JSON.parse(message.data);
		} catch {
			return;
		}
		incoming = incoming.then(() => fromRelay(body)).catch((error) => console.warn('Remote:', error));
	};
	socket.onclose = () => {
		socket = null;
		session = null;
		desktopOnline = false;
		showLink();
		const delay = Math.min(30, 2 ** retries++) * 1000;
		retryTimer = setTimeout(connect, delay);
	};
}

/** Send a body as it is: pairing, the handshake, a ping. */
function sendPlain(body) {
	if (socket && socket.readyState === WebSocket.OPEN) {
		socket.send(JSON.stringify(body));
	}
}

/** Send a message to the desktop, sealed with this connection's session; dropped without one. */
function send(body) {
	const current = session;
	if (!current || !current.ready) {
		return;
	}
	const sequence = ++current.sent;
	outgoing = outgoing
		.then(() => RemoteCrypto.seal(current.key, device.id, sequence, JSON.stringify(body)))
		.then((sealed) => {
			if (session === current) {
				sendPlain({ op: 'e2e', s: sequence, c: sealed });
			}
		})
		.catch((error) => console.warn('Remote:', error));
}

setInterval(() => sendPlain({ op: 'ping' }), 25000);

document.addEventListener('visibilitychange', () => {
	if (document.visibilityState === 'visible') {
		retries = 0;
		connect();
	}
});

/** What came from the relay: its own news, the pairing and handshake replies, and sealed messages. */
async function fromRelay(body) {
	switch (body.op) {
		case 'desktop':
			desktopOnline = body.online;
			session = null;
			showLink();
			if (desktopOnline) {
				await secure();
			}
			if (!current) {
				showWindows();
			}
			break;
		case 'paired':
			if (offered && body.d === offered.id) {
				device = offered;
				offered = null;
				pairingCode = null;
				localStorage.setItem(DEVICE_KEY + room, JSON.stringify(device));
				toast('Paired with Commander.');
				handshake();
			}
			break;
		case 'pairFailed':
			offered = null;
			pairingCode = null;
			toast(body.reason || 'Pairing failed.');
			if (device) {
				handshake();
			} else {
				showNotPaired();
			}
			break;
		case 'unpaired':
			// The desktop does not know this phone, or no longer: start again from a QR code.
			if (device) {
				localStorage.removeItem(DEVICE_KEY + room);
				device = null;
			}
			session = null;
			if (!offered) {
				showNotPaired();
			}
			break;
		case 'session': {
			const pending = session;
			if (!device || !pending || pending.ready || body.d !== device.id) {
				return;
			}
			const key = await RemoteCrypto.sessionKey(RemoteCrypto.unb64(device.key), pending.cn,
				RemoteCrypto.unb64(body.sn));
			// The desktop proves it holds this phone's key: its first message opens, and says ready.
			let proof;
			try {
				proof = JSON.parse(await RemoteCrypto.open(key, device.id, body.s, body.c));
			} catch {
				toast('Whoever answered is not your Commander.');
				return;
			}
			if (body.s !== 0 || proof.op !== 'ready') {
				return;
			}
			session = { key, sent: 0, received: 0, ready: true };
			showLink();
			send({ op: 'hello' });
			if (current) {
				send({ op: 'open', window: current });
			}
			break;
		}
		case 'e2e': {
			const open = session;
			if (!open || !open.ready || !(body.s > open.received)) {
				return;
			}
			let inner;
			try {
				inner = JSON.parse(await RemoteCrypto.open(open.key, device.id, body.s, body.c));
			} catch {
				return;
			}
			open.received = body.s;
			received(inner);
			break;
		}
	}
}

/** The desktop came online: pair when a pairing link brought us here, else start a session. */
async function secure() {
	if (offered) {
		// Asked already: Commander is still deciding, or will refuse once it sees this connection gone.
		showWaiting();
	} else if (pairingCode) {
		await showPairForm();
	} else if (device) {
		handshake();
	} else {
		showNotPaired();
	}
}

function handshake() {
	// A new connection is a new session on the desktop, which has dropped whatever was half sent.
	for (const item of attachments) {
		if (item.state === 'sending') {
			item.state = 'failed';
		}
	}
	renderAttachments();
	const cn = RemoteCrypto.random(16);
	session = { cn, ready: false };
	sendPlain({ op: 'handshake', d: device.id, cn: RemoteCrypto.b64(cn) });
}

/** What the phone says it is: its model where the browser tells, and the browser. */
async function phoneModel() {
	let model = '';
	try {
		const hints = await navigator.userAgentData?.getHighEntropyValues(['model']);
		model = (hints && hints.model || '').trim();
	} catch {
		// No hints in this browser.
	}
	const name = deviceName();
	return model ? `${model} · ${name.split(' · ')[1]}` : name;
}

/** Pairing: name this phone, then send Commander its key, sealed with the code from the QR code. */
async function showPairForm() {
	const model = await phoneModel();
	ui.pair.replaceChildren();
	ui.pair.append(el('h2', null, 'Pair with Nuclr Commander'));
	ui.pair.append(el('p', null, 'Commander will ask whoever is at the computer to approve this phone.'));
	const label = el('label', 'field', 'Name this phone');
	const name = el('input');
	name.value = localStorage.getItem('nuclr.remote.name') || model;
	name.maxLength = 60;
	label.append(name);
	ui.pair.append(label);
	const pair = el('button', 'choice allow', 'Pair');
	pair.onclick = () => startPairing(name.value.trim() || model, model);
	ui.pair.append(pair);
	showPairing();
	ui.subtitle.textContent = 'Pairing';
}

async function startPairing(name, model) {
	if (!desktopOnline || !pairingCode) {
		toast('Commander is not connected; try again in a moment.');
		return;
	}
	localStorage.setItem('nuclr.remote.name', name);
	const id = RemoteCrypto.b64(RemoteCrypto.random(16));
	const key = RemoteCrypto.random(32);
	const code = pairingCode;
	offered = { id, key: RemoteCrypto.b64(key), verification: await RemoteCrypto.verification(code, id, key) };
	const sealed = await RemoteCrypto.sealPairing(code, id, key, name, model);
	sendPlain({ op: 'pair', d: id, n: sealed.n, c: sealed.c });
	showWaiting();
}

/** Paired, but not yet approved: the code to compare with the one Commander shows. */
function showWaiting() {
	ui.pair.replaceChildren();
	ui.pair.append(el('h2', null, 'Approve on the computer'));
	ui.pair.append(el('p', null, 'Commander is asking whether to pair this phone. Check that it shows the same code:'));
	ui.pair.append(el('div', 'verification', offered ? offered.verification : ''));
	ui.pair.append(el('p', 'hint', 'If the code is different, deny it there: someone else is pairing.'));
	showPairing();
	ui.subtitle.textContent = 'Waiting for approval';
}

/** This phone is not paired: say how to pair it. */
function showNotPaired() {
	ui.pair.replaceChildren();
	ui.pair.append(el('p', null, 'This phone is not paired with Nuclr Commander.'));
	ui.pair.append(el('p', null, 'In Commander, open an AI project, click Remote, tick the first box and scan the QR code with this phone\'s camera.'));
	showPairing();
}

/** Show the pairing area, whatever it holds now. */
function showPairing() {
	ui.tabs.hidden = true;
	document.body.classList.remove('tabbed');
	ui.windows.hidden = true;
	ui.conversation.hidden = true;
	hideJump();
	ui.composer.hidden = true;
	ui.back.hidden = true;
	ui.pair.hidden = false;
	brandHeading();
	ui.subtitle.textContent = 'Not paired';
}

/** What the desktop said, once opened. */
function received(body) {
	switch (body.op) {
		case 'windows':
			windows = body.windows || [];
			locked = body.locked || [];
			pushKey = body.pushKey || null;
			pushOn = !!body.push;
			projects = body.projects || [];
			showTabs();
			showBell();
			if (pendingOpen && windows.some((w) => w.id === pendingOpen)) {
				const target = pendingOpen;
				pendingOpen = null;
				openWindow(target);
				break;
			}
			if (current && !windows.some((w) => w.id === current)) {
				history.back();
			}
			current ? showHeading() : showWindows();
			break;
		case 'snapshot':
			if (body.window === current) {
				drawSnapshot(body);
			}
			break;
		case 'event':
			if (body.window === current) {
				const follow = following;
				if (body.event.type === 'permission') {
					waiting.add(body.event.requestId);
					buzz([30, 50, 30]);
				} else if (body.event.type === 'turnEnded') {
					buzz(body.event.error ? [60, 60, 60] : 40);
				}
				apply(body.event);
				if (follow) {
					scrollDown();
				} else {
					if (body.event.type !== 'toolOutput') {
						unseen++;
					}
					updateJump();
				}
				if (['permission', 'permissionResolved', 'suggestion', 'user'].includes(body.event.type)) {
					renderChips();
					updateBanner();
				}
				if (!ui.activity.hidden) {
					tickClock();
				}
				markSeen(current);
			}
			break;
		case 'refused':
			toast(body.reason || 'The desktop refused that.');
			break;
		case 'done':
			closeSheet();
			toast(body.text || 'Done.');
			break;
		case 'opened': {
			// The chat takes the sheet's place in the history, so Back from it lands on the list.
			const fromSheet = !ui.sheet.hidden && history.state && history.state.sheet;
			ui.sheet.hidden = true;
			if (windows.some((w) => w.id === body.window)) {
				if (historyShown) {
					historyShown = false;
					ui.historyView.hidden = true;
				}
				openWindow(body.window, fromSheet);
			}
			break;
		}
		case 'history':
			if (historyShown && body.project === projectFor(false)?.id) {
				drawHistory(body.items || []);
			}
			break;
		case 'uploadAck':
		case 'uploaded':
		case 'uploadFailed':
			attachmentAnswered(body);
			break;
		case 'thumb':
			thumbArrived(body);
			break;
		case 'diff':
			diffArrived(body);
			break;
		case 'fileInfo':
			fileInfoArrived(body);
			break;
		case 'downloadPart':
			downloadPart(body);
			break;
		case 'downloadFailed':
			downloadFailed(body);
			break;
		case 'newChatChoices':
			if (newChoices && newChoices.agent === body.agent) {
				newChoices.fill(body);
			}
			break;
		case 'settings':
			if (body.window === current && settingAsked) {
				const what = settingAsked;
				settingAsked = null;
				openSheet((panel) => settingSheet(panel, what, body));
			}
			break;
	}
}

function showLink() {
	const secured = desktopOnline && session && session.ready;
	showBell();
	ui.link.className = 'dot' + (secured ? ' desktop' : socket && socket.readyState === WebSocket.OPEN ? ' relay' : '');
	ui.link.title = secured ? 'Connected to Commander, encrypted' : desktopOnline ? 'Opening an encrypted connection'
		: socket ? 'Desktop offline' : 'Relay unreachable';
}

// ---- the list of windows ---------------------------------------------------------------

function showWindows() {
	ui.back.hidden = true;
	ui.composer.hidden = true;
	ui.historyView.hidden = true;
	historyShown = false;
	markTab('chats');
	if (desktopOnline && (pairingCode || offered)) {
		// Pairing owns the screen until Commander has answered.
		return;
	}
	if (desktopOnline && !device) {
		showNotPaired();
		return;
	}
	ui.pair.hidden = true;
	ui.conversation.hidden = true;
	hideJump();
	ui.windows.hidden = false;
	showTabs();
	brandHeading();
	ui.subtitle.textContent = desktopOnline ? `${windows.length} chat window${windows.length === 1 ? '' : 's'}` : 'Desktop offline';
	ui.windows.replaceChildren();
	if (!desktopOnline) {
		const empty = el('div', 'empty', 'Waiting for Commander to connect to the relay…');
		empty.append(el('p', 'hint', 'In Commander, open an AI project, click Remote and tick '
			+ '“Let a phone or a browser watch the chats”. Commander must be running.'));
		ui.windows.append(empty);
		return;
	}
	if (!session || !session.ready) {
		ui.windows.append(el('div', 'empty', offered ? 'Pairing with Commander…' : 'Opening an encrypted connection…'));
		return;
	}
	if (windows.length === 0 && locked.length === 0) {
		ui.windows.append(el('div', 'empty', 'No chat windows are open in Commander.'));
		return;
	}
	// Windows waiting for an answer first, then each project's, then the locked projects.
	const needs = windows.filter((w) => w.needsYou);
	if (needs.length) {
		ui.windows.append(el('div', 'group urgent', '🔐 Needs you'));
		needs.forEach((w) => ui.windows.append(windowRow(w)));
	}
	const projects = new Map();
	for (const w of windows.filter((item) => !item.needsYou)) {
		if (!projects.has(w.project)) {
			projects.set(w.project, []);
		}
		projects.get(w.project).push(w);
	}
	for (const [project, list] of projects) {
		ui.windows.append(el('div', 'group', project || 'Project'));
		list.sort((a, b) => (b.lastAt || 0) - (a.lastAt || 0)).forEach((w) => ui.windows.append(windowRow(w)));
	}
	if (locked.length) {
		ui.windows.append(el('div', 'group', 'No access yet'));
	}
	// Projects open in Commander that this phone may not use yet.
	for (const project of locked) {
		const row = el('div', 'window locked');
		row.append(el('div', 'name', '🔒 ' + project.project));
		row.append(el('div', 'meta', 'This phone has no access to this project.'));
		const ask = el('button', 'choice', 'Ask for access');
		ask.onclick = () => {
			send({ op: 'requestAccess', project: project.projectId });
			toast('Asked Commander - approve it on the computer.');
		};
		row.append(ask);
		ui.windows.append(row);
	}
}

/** One window in the list: who, how it stands, the last thing said, how long ago, and whether it is news. */
function windowRow(w) {
	const button = el('button', 'window' + (w.needsYou ? ' needs' : '') + (w.status === 'RUNNING' ? ' busy' : ''));
	if (w.lastAt && w.lastAt > (seenAt[w.id] || 0) && w.id !== current) {
		button.append(el('span', 'unread'));
	}
	button.append(avatar(w));
	const body = el('div', 'body');
	const status = el('span', 'status ' + (w.status || ''), w.needsYou ? 'Needs you' : w.statusLabel || '');
	body.append(status);
	body.append(el('div', 'name', w.agent || 'Agent'));
	body.append(el('div', 'meta', [w.title, w.control ? null : 'watch only', ago(w.lastAt)].filter(Boolean).join(' · ')));
	if (w.preview) {
		body.append(el('div', 'preview', w.preview));
	}
	button.append(body);
	button.onclick = () => openWindow(w.id);
	return button;
}

// The CLIs whose logo the page has. A plain shape is drawn in the text colour; the rest as they are.
const LOGOS = { 'claude-code': false, codex: false, opencode: true, pi: true };

/** A window's face: its CLI's logo, or the agent's initial on a colour of its own. */
function avatar(w) {
	const face = el('span', 'avatar');
	if (w.cli in LOGOS) {
		const picture = el('i', LOGOS[w.cli] ? 'shape' : 'picture');
		picture.style.setProperty('--logo', `url("agents/${w.cli}.png")`);
		face.append(picture);
		face.title = w.cli;
	} else {
		const name = (w.agent || 'Agent').trim();
		let hash = 0;
		for (const ch of name) {
			hash = (hash * 31 + ch.codePointAt(0)) | 0;
		}
		face.classList.add('initial');
		face.style.setProperty('--hue', String(Math.abs(hash) % 360));
		face.textContent = (name.match(/\p{L}|\p{N}/u) || ['?'])[0].toUpperCase();
	}
	return face;
}

/** The Nuclr atom, as nuclr.dev draws it. */
function logo() {
	const holder = el('span', 'logo');
	holder.innerHTML = '<svg viewBox="0 0 64 64" xmlns="http://www.w3.org/2000/svg">'
		+ '<rect width="64" height="64" rx="14" fill="#002c73"/>'
		+ '<g fill="none" stroke="#f5c518" stroke-width="3.4" stroke-linecap="round">'
		+ '<ellipse cx="32" cy="32" rx="11.5" ry="27"/>'
		+ '<ellipse cx="32" cy="32" rx="11.5" ry="27" transform="rotate(60 32 32)"/>'
		+ '<ellipse cx="32" cy="32" rx="11.5" ry="27" transform="rotate(120 32 32)"/></g>'
		+ '<g fill="#f5c518"><circle cx="32" cy="4.6" r="3"/><circle cx="8.9" cy="25" r="2.7"/><circle cx="55.1" cy="39" r="2.7"/></g>'
		+ '<g fill="none" stroke="#f5c518" stroke-width="3.2" stroke-linecap="round" stroke-linejoin="round">'
		+ '<polyline points="26.5,25.5 31.5,31 26.5,36.5"/><line x1="33.6" y1="37" x2="40" y2="37"/></g></svg>';
	return holder;
}

/** The header of the screens that are not a chat: the atom, and Nuclr Remote as nuclr.dev writes its name. */
function brandHeading() {
	ui.mark.replaceChildren(logo());
	ui.title.classList.add('brand');
	ui.title.replaceChildren('Nuclr ', el('span', 'brand-sub', 'Remote'));
	ui.heading.classList.remove('prompts');
}

/** How long ago, as short as a phone wants it: now, 4m, 2h, 3d. */
function ago(at) {
	if (!at) {
		return null;
	}
	const seconds = Math.max(0, (Date.now() - at) / 1000);
	return seconds < 45 ? 'now' : seconds < 3600 ? Math.round(seconds / 60) + 'm' : seconds < 86400
		? Math.round(seconds / 3600) + 'h' : Math.round(seconds / 86400) + 'd';
}

function markSeen(id) {
	seenAt[id] = Date.now();
	localStorage.setItem('nuclr.remote.seen', JSON.stringify(seenAt));
}

function enter(section, direction) {
	section.classList.remove('enter', 'back');
	void section.offsetWidth;
	section.classList.add(direction);
}

function openWindow(id, replace) {
	if (id !== current) {
		clearAttachments(true);
	}
	current = id;
	markSeen(id);
	if (replace) {
		history.replaceState({ window: id }, '');
	} else {
		history.pushState({ window: id }, '');
	}
	ui.windows.hidden = true;
	ui.conversation.hidden = false;
	ui.back.hidden = false;
	ui.install.hidden = true;
	resetConversation();
	ui.historyView.hidden = true;
	showTabs();
	const skeleton = el('div', 'empty skeleton');
	for (const width of ['bubble', '', '', 'short']) {
		const line = el('div', width);
		if (width === 'short') {
			line.style.width = '55%';
		}
		skeleton.append(line);
	}
	ui.conversation.append(skeleton);
	enter(ui.conversation, 'enter');
	showHeading();
	send({ op: 'open', window: id });
}

function showHeading() {
	const w = windows.find((item) => item.id === current);
	if (!w) {
		return;
	}
	ui.title.textContent = w.agent || 'Agent';
	ui.title.classList.remove('brand');
	ui.heading.classList.add('prompts');
	ui.mark.replaceChildren(avatar(w));
	ui.subtitle.textContent = [w.statusLabel, w.context, w.spent].filter(Boolean).join(' · ');
	ui.composer.hidden = !w.control;
	ui.stop.hidden = !(w.status === 'RUNNING' || w.status === 'WAITING_INPUT');
	ui.activity.hidden = w.status !== 'RUNNING';
	ui.typing.hidden = ui.activity.hidden;
	tickClock();
	renderChips();
	renderPills();
	updateBanner();
}

/** The bar under the header: what the agent is doing, and for how long. */
function tickClock() {
	const w = windows.find((item) => item.id === current);
	ui.verb.textContent = verb;
	ui.activity.dataset.kind = ui.typing.dataset.kind = verbKind(verb);
	ui.typing.lastChild.textContent = verb === 'Thinking' ? 'thinking' : '';
	ui.clock.textContent = w && w.since ? duration(Date.now() - w.since) : '';
}
setInterval(() => {
	if (current && !ui.activity.hidden) {
		tickClock();
	}
}, 1000);
// The list's "4m ago" ages too.
setInterval(() => {
	if (!current && !ui.windows.hidden && session && session.ready) {
		showWindows();
	}
}, 30000);

/** The colour family of a verb: thinking, reading, writing, running, or waiting for you. */
function verbKind(text) {
	if (text === 'Thinking') {
		return 'think';
	}
	if (/^(Reading|Searching|Browsing)/.test(text)) {
		return 'read';
	}
	if (/^(Editing|Writing)/.test(text)) {
		return 'write';
	}
	if (text === 'Waiting for you') {
		return 'wait';
	}
	return 'run';
}

/** What a tool call says the agent is doing. */
function toolVerb(name) {
	const tool = (name || '').toLowerCase();
	if (/^(read|view|cat)/.test(tool)) {
		return 'Reading';
	}
	if (/(edit|write|patch|notebook)/.test(tool)) {
		return 'Editing';
	}
	if (/(bash|shell|powershell|exec|run|command)/.test(tool)) {
		return 'Running ' + name;
	}
	if (/(grep|glob|search|find|ls)/.test(tool)) {
		return 'Searching';
	}
	if (/(web|fetch|browse|http)/.test(tool)) {
		return 'Browsing';
	}
	if (/(task|agent)/.test(tool)) {
		return 'Delegating';
	}
	return 'Using ' + name;
}

/** One emoji, joined or varied as it may be, and the space after it, at the start of a suggestion. */
const LEADING_EMOJI = /^\p{Extended_Pictographic}[️‍\p{Extended_Pictographic}\p{Emoji_Modifier}]*\s+(?=\S)/u;

/** The quick replies over the box: the agent's own suggestions first, then the usual ones. */
function renderChips() {
	ui.chips.replaceChildren();
	if (!control()) {
		return;
	}
	const replies = [...suggestions];
	for (const usual of ['Continue', 'Yes', 'Run the tests', 'Commit it']) {
		if (!replies.some((reply) => reply.replace(LEADING_EMOJI, '') === usual)) {
			replies.push(usual);
		}
	}
	replies.forEach((text, i) => {
		const suggested = i < suggestions.length;
		// A suggestion that opens with its own emoji shows that one instead of the sparkle; neither is sent.
		const words = text.replace(LEADING_EMOJI, '');
		const mark = suggested && words === text ? '✨ ' : '';
		const chip = el('button', suggested ? 'suggested' : '', mark + text);
		chip.type = 'button';
		chip.onclick = () => sendPrompt(words);
		ui.chips.append(chip);
	});
}

/** The answer the agent waits for, pinned under the header wherever the conversation is scrolled. */
function updateBanner() {
	const open = [...waiting].map((id) => permissions.get(id)).filter((request) => request && request.event);
	if (!current || !open.length || !control()) {
		ui.banner.hidden = true;
		return;
	}
	const request = open[open.length - 1];
	const event = request.event;
	const asks = event.questions && event.questions.length;
	ui.banner.replaceChildren();
	ui.banner.append(el('div', 'ask', asks ? '❓ The agent asks you' : '🔐 Needs approval' + (event.toolName ? ': ' + event.toolName : '')));
	ui.banner.append(el('div', 'what', asks ? event.questions[0].question : event.title || ''));
	const choices = el('div', 'choices');
	if (asks) {
		const go = el('button', 'choice allow', 'Answer');
		go.onclick = () => request.block.scrollIntoView({ behavior: 'smooth', block: 'center' });
		choices.append(go);
	} else {
		const options = event.options && event.options.length ? event.options
			: [{ id: 'allow', label: 'Allow', kind: 'ALLOW_ONCE' }, { id: 'deny', label: 'Deny', kind: 'REJECT_ONCE' }];
		const allow = options.find((o) => o.kind === 'ALLOW_ONCE') || options[0];
		const deny = options.find((o) => o.kind === 'REJECT_ONCE') || options[options.length - 1];
		for (const option of [allow, deny]) {
			const allows = option.kind === 'ALLOW_ONCE' || option.kind === 'ALLOW_ALWAYS';
			const button = el('button', 'choice ' + (allows ? 'allow' : 'deny'), option.label);
			button.onclick = () => {
				buzz(12);
				send({ op: 'answer', window: current, request: event.requestId, option: option.id });
			};
			choices.append(button);
		}
		if (options.length > 2) {
			const more = el('button', 'choice', 'More…');
			more.onclick = () => request.block.scrollIntoView({ behavior: 'smooth', block: 'center' });
			choices.append(more);
		}
	}
	ui.banner.append(choices);
	ui.banner.hidden = false;
}

/** A short buzz, where the phone has one. */
function buzz(pattern) {
	try {
		navigator.vibrate?.(pattern);
	} catch {
		// No vibration here.
	}
}

function sendPrompt(text) {
	if (!text && !attachments.length || !current) {
		return;
	}
	if (!desktopOnline) {
		toast('The desktop is offline; the message was not sent.');
		return;
	}
	if (attachments.some((item) => item.state === 'failed')) {
		toast('An attachment did not get through. Remove it, or attach it again.');
		return;
	}
	if (attachments.some((item) => item.state === 'sending')) {
		// Sent the moment the last one is up.
		sendWhenReady = text || true;
		toast('Sending once the attachments are up…');
		return;
	}
	buzz(10);
	const body = { op: 'prompt', window: current, text };
	if (attachments.length) {
		body.attachments = attachments.map((item) => item.id);
		clearAttachments(false);
	}
	send(body);
	suggestions = [];
	renderChips();
}

/** Whether this phone may act on the open window, as the desktop allows it. */
function control() {
	const w = windows.find((item) => item.id === current);
	return !!(w && w.control && desktopOnline);
}

ui.composer.onsubmit = (event) => {
	event.preventDefault();
	const text = ui.text.value.trim();
	if (!text && !attachments.length || !current || !desktopOnline) {
		if ((text || attachments.length) && !desktopOnline) {
			toast('The desktop is offline; the message was not sent.');
		}
		return;
	}
	sendPrompt(text);
	ui.text.value = '';
	fitText();
};

// ---- attachments: photos and files sent with the next message -----------------------------

/** The largest file Commander takes, and the piece each is sent in: what fits a relay message once sealed. */
const MOST_ATTACHMENT_BYTES = 25 * 1024 * 1024;
const PART_BYTES = 30000;
const PARTS_IN_FLIGHT = 6;
const MOST_ATTACHMENTS = 20;
/** The longest edge a photo is sent with, as the desktop sends a picture. */
const PHOTO_EDGE = 2000;

/** What the next message carries: { id, name, type, bytes, thumb, sent, acked, parts, state } in order. */
let attachments = [];

ui.attach.onclick = () => {
	if (!control()) {
		return;
	}
	buzz(8);
	ui.files.click();
};

ui.files.onchange = async () => {
	const picked = [...ui.files.files];
	ui.files.value = '';
	for (const file of picked) {
		if (attachments.length >= MOST_ATTACHMENTS) {
			toast(`A message carries at most ${MOST_ATTACHMENTS} attachments.`);
			break;
		}
		await addAttachment(file);
	}
};

async function addAttachment(file) {
	let blob = file;
	let name = file.name || 'attachment';
	if (/^image\/(jpeg|png|webp|heic|heif)$/.test(file.type)) {
		try {
			blob = await shrinkPhoto(file);
			if (blob.type === 'image/jpeg' && !/\.jpe?g$/i.test(name)) {
				name = name.replace(/\.[^.]*$/, '') + '.jpg';
			}
		} catch {
			// One the browser cannot draw goes as it is; Commander decides what it is.
			blob = file;
		}
	}
	if (blob.size > MOST_ATTACHMENT_BYTES) {
		toast(`${name} is larger than ${MOST_ATTACHMENT_BYTES / (1024 * 1024)} MB.`);
		return;
	}
	const item = {
		id: RemoteCrypto.b64(RemoteCrypto.random(12)),
		name,
		type: blob.type || 'application/octet-stream',
		bytes: new Uint8Array(await blob.arrayBuffer()),
		thumb: blob.type.startsWith('image/') ? URL.createObjectURL(blob) : null,
		sent: 0,
		acked: 0,
		state: 'sending',
	};
	item.parts = Math.max(1, Math.ceil(item.bytes.length / PART_BYTES));
	attachments.push(item);
	renderAttachments();
	pumpAttachment(item);
}

/** A photo made as small as a model wants it: the longest edge at most PHOTO_EDGE, as a JPEG. */
async function shrinkPhoto(file) {
	const bitmap = await createImageBitmap(file);
	const scale = Math.min(1, PHOTO_EDGE / Math.max(bitmap.width, bitmap.height));
	if (scale === 1 && file.type !== 'image/heic' && file.type !== 'image/heif' && file.size < 1.5 * 1024 * 1024) {
		bitmap.close();
		return file;
	}
	const canvas = document.createElement('canvas');
	canvas.width = Math.round(bitmap.width * scale);
	canvas.height = Math.round(bitmap.height * scale);
	const g = canvas.getContext('2d');
	g.fillStyle = '#fff';
	g.fillRect(0, 0, canvas.width, canvas.height);
	g.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
	bitmap.close();
	return new Promise((resolve, reject) => canvas.toBlob((blob) => (blob ? resolve(blob) : reject(new Error('no blob'))),
		'image/jpeg', 0.85));
}

/** Send the next pieces of a file, a few ahead of what Commander has taken. */
function pumpAttachment(item) {
	while (item.state === 'sending' && item.sent < item.parts && item.sent - item.acked < PARTS_IN_FLIGHT) {
		const part = item.sent++;
		const body = {
			op: 'upload', window: current, id: item.id, part,
			data: RemoteCrypto.b64(item.bytes.subarray(part * PART_BYTES, (part + 1) * PART_BYTES)),
		};
		if (part === 0) {
			Object.assign(body, { name: item.name, type: item.type, size: item.bytes.length, parts: item.parts });
		}
		send(body);
	}
}

/** What Commander said about a piece. */
function attachmentAnswered(body) {
	const item = attachments.find((each) => each.id === body.id);
	if (!item) {
		return;
	}
	if (body.op === 'uploadFailed') {
		item.state = 'failed';
		toast(body.reason || `${item.name} could not be sent.`);
	} else if (body.op === 'uploaded') {
		item.state = 'ready';
		item.acked = item.parts;
		item.bytes = null;
	} else {
		item.acked = Math.max(item.acked, body.part + 1);
		pumpAttachment(item);
	}
	renderAttachments();
	if (body.op === 'uploaded' && sendWhenReady && attachments.every((each) => each.state !== 'sending')) {
		const text = sendWhenReady;
		sendWhenReady = null;
		sendPrompt(text === true ? '' : text);
	}
}

/** The words waiting for the attachments to finish, or true for none; null when nothing waits. */
let sendWhenReady = null;

function removeAttachment(item) {
	attachments = attachments.filter((each) => each !== item);
	item.state = 'dropped';
	send({ op: 'uploadDrop', id: item.id });
	if (item.thumb) {
		URL.revokeObjectURL(item.thumb);
	}
	renderAttachments();
}

/** Forget them all: sent with a message, or left behind with the chat. */
function clearAttachments(drop) {
	for (const item of attachments) {
		if (drop) {
			send({ op: 'uploadDrop', id: item.id });
		}
		if (item.thumb) {
			URL.revokeObjectURL(item.thumb);
		}
		item.state = 'dropped';
	}
	attachments = [];
	sendWhenReady = null;
	renderAttachments();
}

/**
 * The strip above the box: a thumbnail or a file card each, with how far it has got and an ✕.
 * A card is made once and then only updated, so its picture and entrance are not redone at
 * every piece Commander takes.
 */
function renderAttachments() {
	const shown = new Set(attachments.map((item) => item.card).filter(Boolean));
	for (const card of [...ui.attachments.children]) {
		if (!shown.has(card)) {
			card.remove();
		}
	}
	for (const item of attachments) {
		if (!item.card) {
			item.card = attachmentCard(item);
		}
		const card = item.card;
		card.className = 'attachment ' + item.state;
		card.querySelector('.progress').style.setProperty('--done', `${Math.round(100 * item.acked / item.parts)}%`);
		if (card.parentNode !== ui.attachments) {
			ui.attachments.append(card);
		}
	}
	ui.attach.classList.toggle('has', attachments.length > 0);
}

function attachmentCard(item) {
	const card = el('div', 'attachment');
	if (item.thumb) {
		const img = el('img');
		img.src = item.thumb;
		img.alt = item.name;
		card.append(img);
	} else {
		card.append(el('span', 'kind', fileIcon(item.name)), el('span', 'name', item.name));
	}
	card.append(el('span', 'progress'), el('span', 'failed', '!'));
	const remove = el('button', 'remove', '✕');
	remove.type = 'button';
	remove.setAttribute('aria-label', 'Remove ' + item.name);
	remove.onclick = () => removeAttachment(item);
	card.append(remove);
	return card;
}

function fileIcon(name) {
	const extension = (name.split('.').pop() || '').toLowerCase();
	return /^(pdf)$/.test(extension) ? '📕' : /^(zip|gz|tgz|7z|rar|jar)$/.test(extension) ? '🗜' : /^(log|txt|md|csv|json|xml|ya?ml)$/.test(extension)
		? '📄' : /^(mp3|wav|m4a|ogg)$/.test(extension) ? '🎵' : /^(mp4|mov|webm)$/.test(extension) ? '🎬' : '📎';
}

// Dictation: Chrome turns speech into text on the phone itself.
const Speech = window.SpeechRecognition || window.webkitSpeechRecognition;
let listening = null;
ui.mic.hidden = !Speech;
ui.mic.onclick = () => {
	if (listening) {
		listening.stop();
		return;
	}
	const recognition = new Speech();
	recognition.lang = navigator.language || 'en-US';
	recognition.interimResults = true;
	recognition.continuous = false;
	const before = ui.text.value ? ui.text.value.replace(/\s*$/, ' ') : '';
	recognition.onresult = (event) => {
		let heard = '';
		for (const result of event.results) {
			heard += result[0].transcript;
		}
		ui.text.value = before + heard;
		fitText();
	};
	recognition.onerror = (event) => {
		if (event.error === 'not-allowed') {
			toast('The microphone is blocked for this site in the browser settings.');
		}
	};
	recognition.onend = () => {
		listening = null;
		ui.mic.classList.remove('listening');
		ui.text.focus();
	};
	listening = recognition;
	ui.mic.classList.add('listening');
	buzz(15);
	recognition.start();
};

ui.jump.onclick = () => {
	scrollDown();
	hideJump();
};
window.addEventListener('scroll', () => {
	const y = window.scrollY;
	const end = document.documentElement.scrollHeight - window.innerHeight;
	// Up is the reader leaving the newest, and it stays put until they come back down.
	// Not the bounce at the end, which also moves up, nor content added below, which does not move.
	if (y < lastScrollY - 2 && lastScrollY <= end + 1) {
		following = false;
	} else if (atBottom(24)) {
		following = true;
	}
	lastScrollY = y;
	updateJump();
}, { passive: true });

function hideJump() {
	unseen = 0;
	ui.jump.hidden = true;
}

/**
 * The pill back to the newest, shown while an open chat is scrolled up from its end: how
 * much arrived below since, or just the way back down when nothing has.
 */
function updateJump() {
	if (ui.conversation.hidden || atBottom()) {
		hideJump();
		return;
	}
	ui.jump.textContent = unseen ? `↓ ${unseen} new` : '↓ Scroll to bottom';
	ui.jump.hidden = false;
}

// Installing the page as an app, where the browser offers it.
let installPrompt = null;
window.addEventListener('beforeinstallprompt', (event) => {
	event.preventDefault();
	installPrompt = event;
	ui.install.hidden = !!current;
});
window.addEventListener('appinstalled', () => {
	installPrompt = null;
	ui.install.hidden = true;
	toast('Installed: Nuclr Remote is on your home screen.');
});
ui.install.onclick = async () => {
	if (!installPrompt) {
		return;
	}
	installPrompt.prompt();
	await installPrompt.userChoice;
	installPrompt = null;
	ui.install.hidden = true;
};

// A tap on a code block's Copy copies it; a tap on a message shows when it was sent.
ui.conversation.addEventListener('click', (event) => {
	const copy = event.target.closest('.copy');
	if (copy) {
		const code = copy.parentElement.querySelector('code');
		navigator.clipboard?.writeText(code ? code.textContent : '').then(() => {
			copy.textContent = 'Copied';
			buzz(8);
			setTimeout(() => (copy.textContent = 'Copy'), 1500);
		});
		return;
	}
	const bubble = event.target.closest('.user');
	if (bubble) {
		bubble.classList.toggle('timed');
	}
});

ui.text.addEventListener('input', fitText);
ui.text.addEventListener('keydown', (event) => {
	// Enter sends on a keyboard with Ctrl or Cmd; on a phone Enter is a new line.
	if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
		ui.composer.requestSubmit();
	}
});

ui.stop.onclick = () => {
	if (current) {
		send({ op: 'stop', window: current });
	}
};

function fitText() {
	ui.text.style.height = 'auto';
	const most = window.innerHeight * 0.4;
	ui.text.style.height = Math.min(ui.text.scrollHeight, most) + 'px';
	ui.text.style.overflowY = ui.text.scrollHeight > most ? 'auto' : 'hidden';
}

let toastTimer = null;
function toast(text) {
	ui.toast.textContent = text;
	ui.toast.hidden = false;
	clearTimeout(toastTimer);
	toastTimer = setTimeout(() => (ui.toast.hidden = true), 4000);
}

window.addEventListener('popstate', () => {
	if (closingSheet) {
		// The step back that closing a sheet takes: nothing else to undo.
		closingSheet = false;
		// A frame later, once the browser has put the scroll back where that entry left it.
		const then = afterSheet;
		afterSheet = null;
		if (then) {
			requestAnimationFrame(then);
		}
		return;
	}
	if (!ui.sheet.hidden) {
		ui.sheet.hidden = true;
		return;
	}
	if (!current && historyShown) {
		hideHistory();
		return;
	}
	if (current) {
		send({ op: 'close' });
		markSeen(current);
		current = null;
		clearAttachments(true);
		resetConversation();
		ui.activity.hidden = true;
		ui.typing.hidden = true;
		ui.banner.hidden = true;
		hideJump();
		showWindows();
		enter(ui.windows, 'back');
		ui.install.hidden = !installPrompt;
	}
});

ui.back.onclick = () => history.back();

// ---- a conversation --------------------------------------------------------------------

function resetConversation() {
	ui.conversation.replaceChildren();
	earlierEvents = 0;
	tools = new Map();
	permissions = new Map();
	waiting = new Set();
	reply = null;
	thought = null;
	actions = null;
	if (renderRequest !== null) {
		cancelAnimationFrame(renderRequest);
		renderRequest = null;
	}
	renderQueued.clear();
	heldBack = [];
	forgetThumbCards();
	verb = 'Working';
	suggestions = [];
	ui.banner.hidden = true;
}

function drawSnapshot(body) {
	resetConversation();
	waiting = new Set(body.open || []);
	earlierEvents = body.earlier || 0;
	if (body.earlier > 0) {
		ui.conversation.append(el('div', 'earlier', `${body.earlier} earlier events are on the desktop`));
	}
	for (const event of body.events || []) {
		apply(event);
	}
	if (!body.events || body.events.length === 0) {
		ui.conversation.append(el('div', 'empty', 'Nothing said yet.'));
	}
	flushRenders(true);
	scrollDown();
	renderChips();
	updateBanner();
}

function apply(event) {
	switch (event.type) {
		case 'tool':
			verb = toolVerb(event.name);
			break;
		case 'thought':
			verb = 'Thinking';
			break;
		case 'message':
			verb = 'Writing';
			break;
		case 'user':
			verb = 'Working';
			suggestions = [];
			break;
		case 'permission':
			verb = 'Waiting for you';
			break;
		case 'suggestion':
			suggestions = (event.choices && event.choices.length ? event.choices : [event.text || ''])
				.map((text) => text.trim()).filter(Boolean);
			break;
	}
	if (event.type !== 'message') {
		reply = null;
	}
	if (event.type !== 'thought') {
		thought = null;
	}
	// The reader's own prompt, a question for them, or the next reply is not kept waiting.
	if ((event.type === 'user' || event.type === 'permission' || event.type === 'message' && !reply) && revealing()) {
		flushRenders(true);
	}
	if (SHOWN_ALONE.has(event.type) && actions) {
		actions.summary.querySelector('.last')?.remove();
		actions = null;
	}
	switch (event.type) {
		case 'user': {
			dropRetry();
			const block = el('div', 'block user', event.text || '');
			block.prompt = { text: (event.text || '').trim(), at: event.at, files: (event.attachments || []).length };
			for (const attachment of event.attachments || []) {
				const name = attachment.name || fileName(attachment.path) || 'attachment';
				const icon = attachment.kind === 'IMAGE' ? '🖼' : attachment.kind === 'TEXT' ? '📋' : fileIcon(name);
				block.append(attachment.path ? fileCard(attachment.path, icon + ' ' + name) : el('div', 'line', '📎 ' + name));
			}
			const when = time(event.at);
			if (when) {
				block.append(el('div', 'time', when));
			}
			add(block);
			break;
		}
		case 'message': {
			if (!reply) {
				reply = { node: el('div', 'block reply'), text: '', shown: 0, reveal: null };
				add(reply.node);
			}
			const text = event.text || '';
			reply.text += text;
			queueRender(reply, text.length);
			break;
		}
		case 'thought':
			if (!thought) {
				const details = el('details', 'block thought');
				details.append(el('summary', null, 'Thinking'));
				thought = el('div');
				details.append(thought);
				addAction(details, '💭', 'Thinking');
			}
			thought.textContent += event.text || '';
			break;
		case 'tool': {
			const details = el('details', 'block tool');
			const summary = el('summary');
			summary.append(el('span', 'name', `${toolIcon(event.name)} ${event.name || 'tool'}`));
			if (event.title) {
				summary.append(el('span', 'title', event.title));
			}
			details.append(summary);
			if (event.detail) {
				details.append(el('pre', null, event.detail));
			}
			const output = el('pre');
			output.hidden = true;
			details.append(output);
			tools.set(event.id, { details, output, fold: addAction(details, toolIcon(event.name), event.title || event.name) });
			break;
		}
		case 'toolOutput':
		case 'toolResult': {
			const tool = tools.get(event.id);
			if (tool) {
				tool.output.hidden = !event.output;
				tool.output.textContent = event.output || '';
				const failed = !!event.error;
				if (failed !== tool.details.classList.contains('error')) {
					tool.details.classList.toggle('error', failed);
					tool.fold.failed += failed ? 1 : -1;
					foldSummary(tool.fold);
				}
			}
			break;
		}
		case 'permission': {
			const block = el('div', 'block permission');
			block.append(el('div', 'ask', event.questions && event.questions.length
				? 'The agent asks:' : `Waiting for approval: ${event.toolName || ''}`));
			if (event.title) {
				block.append(el('div', null, event.title));
			}
			for (const question of event.questions || []) {
				block.append(el('div', null, '• ' + question.question));
			}
			if (event.detail) {
				block.append(el('pre', null, event.detail));
			}
			const open = waiting.has(event.requestId);
			const answer = el('div', 'line', open ? 'Answer on the desktop' : 'No longer waiting');
			block.append(answer);
			const choices = open && control() ? answerControls(event) : null;
			if (choices) {
				answer.hidden = true;
				block.append(choices);
			}
			if (!open) {
				block.classList.add('resolved');
			}
			permissions.set(event.requestId, { block, answer, choices, event });
			add(block);
			break;
		}
		case 'permissionResolved': {
			waiting.delete(event.requestId);
			const request = permissions.get(event.requestId);
			if (request) {
				request.block.classList.add('resolved');
				request.choices?.remove();
				request.answer.hidden = false;
				request.answer.textContent = `${event.allowed ? 'Allowed' : 'Refused'}${event.label ? ': ' + event.label : ''}`;
			}
			break;
		}
		case 'turnEnded': {
			const parts = [];
			const when = time(event.at);
			if (when) {
				parts.push(when);
			}
			if (event.durationMs) {
				parts.push(duration(event.durationMs));
			}
			// costUsd is what the agent's whole run has cost so far; turnCostUsd is this turn's own.
			if (event.turnCostUsd) {
				parts.push(dollars(event.turnCostUsd));
			}
			dropRetry();
			if (!event.error) {
				add(el('div', 'block line', ['Done', ...parts].join(' · ')));
				break;
			}
			const failed = el('div', 'block line error', ['Turn failed' + (event.message ? ': ' + event.message : ''), ...parts].join(' · '));
			if (windows.find((item) => item.id === current)?.control) {
				// What the desktop's Retry button does: tell the agent to carry on.
				retryButton = el('button', 'retry', '↻ Retry');
				retryButton.type = 'button';
				retryButton.onclick = () => {
					dropRetry();
					buzz(8);
					send({ op: 'retry', window: current });
				};
				failed.append(retryButton);
			}
			add(failed);
			break;
		}
		case 'notice':
			add(el('div', 'block line' + (event.error ? ' error' : ''), event.text || ''));
			break;
		case 'image':
			add(event.path ? fileCard(event.path, '🖼 ' + (event.name || fileName(event.path)))
				: el('div', 'block line', '🖼 ' + (event.name || 'image') + ' (on the desktop)'));
			break;
		case 'generatedFile':
			add(fileCard(event.path, '📄 ' + fileName(event.path)));
			break;
		case 'filesChanged': {
			const list = event.files || [];
			const files = list.length + (event.more || 0);
			const added = list.reduce((sum, f) => sum + Math.max(0, f.added), 0);
			const removed = list.reduce((sum, f) => sum + Math.max(0, f.removed), 0);
			const card = el('details', 'block files');
			const summary = el('summary', null, `📝 ${files} file${files === 1 ? '' : 's'} changed  `);
			summary.append(el('span', 'plus', '+' + added), ' ', el('span', 'minus', '−' + removed));
			card.append(summary);
			for (const file of list) {
				const row = el('div', 'file');
				row.append(el('span', 'st', file.status || ''));
				row.append(el('span', 'path', file.path || ''));
				if (file.added >= 0) {
					row.append(el('span', 'plus', '+' + file.added), el('span', 'minus', '−' + file.removed));
				} else {
					row.append(el('span', 'st bin', 'bin'));
				}
				card.append(row);
				// A text file of a turn's own changes opens into its diff, as Review changes does at the desk.
				if (file.added >= 0 && file.path && event.from && event.to && !event.restore) {
					row.classList.add('opens');
					row.setAttribute('role', 'button');
					row.tabIndex = 0;
					const box = el('div', 'diff');
					box.hidden = true;
					card.append(box);
					const toggle = () => toggleDiff(box, row, event.from, event.to, file.path);
					row.onclick = toggle;
					row.onkeydown = (key) => {
						if (key.key === 'Enter' || key.key === ' ') {
							key.preventDefault();
							toggle();
						}
					};
				}
			}
			if (event.more) {
				card.append(el('div', 'line', `and ${event.more} more`));
			}
			add(card);
			break;
		}
		case 'forked':
			add(el('div', 'block line', event.into ? `Forked into “${event.title || 'a conversation'}”` : `Forked from “${event.title || 'a conversation'}”`));
			break;
	}
}

// What answers a request on the phone: a button per option, or the agent's questions.
function answerControls(event) {
	const box = el('div', 'choices');
	if (event.questions && event.questions.length) {
		const pickers = event.questions.map((question, q) => {
			const group = el('fieldset', 'question');
			group.append(el('legend', null, question.header || question.question));
			if (question.header) {
				group.append(el('div', null, question.question));
			}
			const name = `q-${event.requestId}-${q}`;
			for (const option of question.options || []) {
				const label = el('label');
				const input = el('input');
				input.type = question.multiSelect ? 'checkbox' : 'radio';
				input.name = name;
				input.value = option.label;
				label.append(input, ' ' + option.label);
				if (option.description) {
					label.append(el('div', 'line', option.description));
				}
				group.append(label);
			}
			const other = el('input', 'other');
			other.placeholder = 'Or type an answer';
			group.append(other);
			box.append(group);
			return () => {
				const typed = other.value.trim();
				if (typed) {
					return [typed];
				}
				return [...group.querySelectorAll('input:checked')].map((input) => input.value);
			};
		});
		const submit = el('button', 'choice allow', 'Answer');
		submit.onclick = () => {
			const answers = pickers.map((pick) => pick());
			if (answers.some((chosen) => chosen.length === 0)) {
				toast('Answer every question first.');
				return;
			}
			send({ op: 'answerQuestions', window: current, request: event.requestId, answers });
		};
		box.append(submit);
		return box;
	}
	const options = event.options && event.options.length ? event.options
		: [{ id: 'allow', label: 'Allow', kind: 'ALLOW_ONCE' }, { id: 'deny', label: 'Deny', kind: 'REJECT_ONCE' }];
	for (const option of options) {
		const allows = option.kind === 'ALLOW_ONCE' || option.kind === 'ALLOW_ALWAYS';
		const button = el('button', 'choice ' + (allows ? 'allow' : 'deny'), option.label);
		button.onclick = () => send({ op: 'answer', window: current, request: event.requestId, option: option.id });
		box.append(button);
	}
	return box;
}

/** Puts one of the agent's steps in the fold of the steps around it, starting one when none is open. */
function addAction(node, icon, label) {
	if (!actions) {
		const fold = el('details', 'block actions');
		const summary = el('summary');
		const body = el('div', 'steps');
		fold.append(summary, body);
		actions = { node: fold, summary, body, steps: 0, kinds: new Map(), failed: 0 };
		add(fold);
	}
	actions.body.append(node);
	actions.steps++;
	actions.kinds.set(icon, (actions.kinds.get(icon) || 0) + 1);
	foldSummary(actions, label);
	return actions;
}

/** A fold's line: how many steps of each kind, the failed ones, and while it grows the latest step. */
function foldSummary(fold, label) {
	const last = fold.summary.querySelector('.last');
	fold.summary.replaceChildren(el('span', 'count', `⚙ ${fold.steps} step${fold.steps === 1 ? '' : 's'}`));
	fold.summary.append(el('span', 'kinds', [...fold.kinds].map(([icon, n]) => n > 1 ? `${icon} ${n}` : icon).join('  ')));
	if (fold.failed) {
		fold.summary.append(el('span', 'failed', `${fold.failed} failed`));
	}
	if (fold === actions && (label || last)) {
		fold.summary.append(el('span', 'last', label || last.textContent));
	}
}

/** The Retry button under the last turn, while it failed and nothing was sent since. */
let retryButton = null;

function dropRetry() {
	retryButton?.remove();
	retryButton = null;
}

function add(node) {
	const placeholder = ui.conversation.querySelector(':scope > .empty');
	if (placeholder) {
		placeholder.remove();
	}
	if (revealing()) {
		node.style.display = 'none';
		heldBack.push(node);
	}
	ui.conversation.append(node);
}

function queueRender(target, added) {
	const now = performance.now();
	if (!reducedMotion.matches && added >= LARGE_REPLY_CHUNK) {
		const duration = Math.max(380, Math.min(900, added * .75));
		if (target.reveal) {
			// A second large delivery joins the reveal already under way instead of flashing in.
			target.reveal.to = target.text.length;
			target.reveal.duration = Math.min(1200,
				target.reveal.duration + Math.max(180, duration * .5));
		} else {
			target.reveal = { from: target.shown, to: target.text.length, started: now, duration, lastDraw: 0 };
		}
	} else if (target.reveal) {
		// Small genuine stream updates can arrive behind a large one; keep their order.
		target.reveal.to = target.text.length;
	} else {
		target.shown = target.text.length;
	}
	renderQueued.add(target);
	scheduleRender();
}

function scheduleRender() {
	if (renderRequest !== null) {
		return;
	}
	renderRequest = requestAnimationFrame((now) => {
		renderRequest = null;
		const follow = following;
		flushRenders(false, now);
		if (follow) {
			scrollDown();
		}
		if (renderQueued.size) {
			scheduleRender();
		}
	});
}

/** Draw queued Markdown now, or advance a large live delivery by one word-sized step. */
function flushRenders(immediate = false, now = performance.now()) {
	for (const target of [...renderQueued]) {
		if (immediate || reducedMotion.matches) {
			target.shown = target.text.length;
			target.reveal = null;
		} else if (target.reveal) {
			const reveal = target.reveal;
			const progress = Math.min(1, (now - reveal.started) / reveal.duration);
			// Rebuilding Markdown is considerably dearer than painting a frame. About 30 updates
			// a second still reads as fluid on a phone without making a long answer janky.
			if (progress < 1 && now - reveal.lastDraw < 32) {
				continue;
			}
			reveal.lastDraw = now;
			const wanted = reveal.from + Math.ceil((reveal.to - reveal.from) * progress);
			target.shown = Math.max(target.shown, revealBoundary(target.text, wanted, reveal.to));
			if (progress === 1) {
				target.shown = target.text.length;
				target.reveal = null;
			}
		}
		target.node.innerHTML = markdown(target.text.slice(0, target.shown));
		if (!target.reveal && target.shown >= target.text.length) {
			renderQueued.delete(target);
		}
	}
	if (immediate && renderRequest !== null) {
		cancelAnimationFrame(renderRequest);
		renderRequest = null;
	}
	if (heldBack.length && !revealing()) {
		for (const node of heldBack) {
			node.style.display = '';
		}
		heldBack = [];
	}
}

function revealing() {
	for (const target of renderQueued) {
		if (target.reveal) {
			return true;
		}
	}
	return false;
}

/** Prefer ending a reveal step between words, without making a long URL stall it. */
function revealBoundary(text, wanted, end) {
	if (wanted >= end) {
		return end;
	}
	const nearby = text.slice(wanted, Math.min(end, wanted + 24)).search(/\s/);
	if (nearby >= 0) {
		return wanted + nearby + 1;
	}
	// Never between the two halves of an emoji.
	const code = text.charCodeAt(wanted - 1);
	return code >= 0xD800 && code <= 0xDBFF ? wanted + 1 : wanted;
}

function atBottom(slack = 120) {
	return window.innerHeight + window.scrollY >= document.body.scrollHeight - slack;
}

function scrollDown() {
	following = true;
	window.scrollTo(0, document.body.scrollHeight);
	lastScrollY = window.scrollY;
}

// ---- small things ----------------------------------------------------------------------

function el(tag, className, text) {
	const node = document.createElement(tag);
	if (className) {
		node.className = className;
	}
	if (text !== undefined && text !== null) {
		node.textContent = text;
	}
	return node;
}

function duration(ms) {
	const seconds = Math.round(ms / 1000);
	return seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
}

/** A cost in dollars: cents, or a fraction of a cent when it is that small - as Commander shows it. */
function dollars(usd) {
	return '$' + usd.toFixed(usd < 0.01 ? 4 : 2);
}

/** When, as a phone shows it: the time today, else the day and the time. */
function time(at) {
	if (!at) {
		return null;
	}
	const date = new Date(typeof at === 'number' && at < 1e12 ? at * 1000 : at);
	if (isNaN(date)) {
		return null;
	}
	const sameDay = date.toDateString() === new Date().toDateString();
	return sameDay ? date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
		: date.toLocaleString([], { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
}

/** A picture for a tool, so a run of them reads at a glance. */
function toolIcon(name) {
	const tool = (name || '').toLowerCase();
	return /^(read|view)/.test(tool) ? '📖' : /(edit|write|patch|notebook)/.test(tool) ? '✏️'
		: /(bash|shell|powershell|exec|command)/.test(tool) ? '▶' : /(grep|glob|search|find)/.test(tool) ? '🔎'
			: /(web|fetch|browse)/.test(tool) ? '🌐' : /(task|agent)/.test(tool) ? '🤖' : /todo/.test(tool) ? '☑' : '🔧';
}

const KEYWORDS = new Set(('abstract and as async await break case catch class const continue def default del do elif else '
	+ 'enum export extends false final finally fn for from func function go if impl implements import in instanceof '
	+ 'interface is lambda let match mod mut new nil none not null or package private protected pub public record '
	+ 'return self static struct super switch this throw throws true try type typeof use val var void while with yield '
	+ 'select insert update delete where join create table into values set').split(' '));

/**
 * Light colouring for code: comments, strings, numbers and the keywords most languages share.
 * Each piece is escaped before it is wrapped, so nothing in the code can become markup.
 */
function highlight(code, language) {
	const hashComments = /^(py|python|sh|bash|shell|zsh|yaml|yml|toml|rb|ruby|r|perl|ps1|powershell|dockerfile|makefile|ini|conf)$/.test(language);
	const pattern = hashComments
		? /(#[^\n]*)|("(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*')|(\b\d[\d_.xXa-fA-F]*\b)|([A-Za-z_][A-Za-z0-9_]*)/g
		: /(\/\/[^\n]*|\/\*[\s\S]*?\*\/|--[^\n]*)|("(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'|`(?:[^`\\]|\\.)*`)|(\b\d[\d_.xXa-fA-F]*\b)|([A-Za-z_][A-Za-z0-9_]*)/g;
	let out = '';
	let last = 0;
	for (const match of code.matchAll(pattern)) {
		out += escape(code.slice(last, match.index));
		const [text, comment, string, number, word] = match;
		out += comment ? `<span class="tk-c">${escape(comment)}</span>`
			: string ? `<span class="tk-s">${escape(string)}</span>`
				: number ? `<span class="tk-n">${escape(number)}</span>`
					: word && KEYWORDS.has(word) ? `<span class="tk-k">${escape(word)}</span>` : escape(text);
		last = match.index + text.length;
	}
	return out + escape(code.slice(last));
}

function fileName(path) {
	return (path || '').split(/[\\/]/).pop();
}

// ---- pictures of files -------------------------------------------------------------------
// An image the agent showed, or a file it made, gets a card with its name; Commander draws a
// picture of what it holds, as its own card does, once the card scrolls into view. A desktop
// too old to draw one never answers, and the card keeps its name alone.

/** What Commander sent for each path: a picture's data URL, a text file's first lines, or null for nothing; the oldest let go. */
const thumbs = new Map();
const THUMBS_KEPT = 80;
const THUMBS_IN_FLIGHT = 3;
const THUMB_WAIT_MS = 20000;
/** Paths asked for and not answered yet, each with its own token, so a late timeout frees nothing. */
const thumbAsked = new Map();
/** Paths in view, waiting for a free turn to be asked for. */
let thumbQueue = [];
/** The cards waiting for a picture, by path. */
const thumbCards = new Map();

const thumbWatch = 'IntersectionObserver' in window ? new IntersectionObserver((entries) => {
	for (const entry of entries) {
		if (entry.isIntersecting) {
			thumbWatch.unobserve(entry.target);
			wantThumb(entry.target.dataset.path);
		}
	}
}, { rootMargin: '400px 0px' }) : null;

function fileCard(path, label) {
	const card = el('div', 'block file-card');
	card.dataset.path = path;
	const name = el('div', 'name');
	name.append(el('span', 'label', label));
	card.append(name);
	if (fileInfos.has(path)) {
		showFileInfo(card, fileInfos.get(path));
	}
	if (thumbs.has(path)) {
		showThumb(card, thumbs.get(path), false);
		return card;
	}
	if (!thumbCards.has(path)) {
		thumbCards.set(path, new Set());
	}
	thumbCards.get(path).add(card);
	if (thumbWatch) {
		thumbWatch.observe(card);
	} else {
		wantThumb(path);
	}
	return card;
}

/** Show what Commander sent for a card: a picture's data URL, or the first lines of a text file. */
function showThumb(card, shown, arrived) {
	if (!shown) {
		return;
	}
	if (typeof shown === 'object') {
		showText(card, shown, arrived);
		return;
	}
	const url = shown;
	const img = el('img');
	img.alt = '';
	img.decoding = 'async';
	if (arrived && following) {
		img.onload = () => {
			if (following) {
				scrollDown();
			}
		};
	}
	img.src = url;
	card.append(img);
	card.classList.add('drawn');
}

/** A text file's first lines, folded to a few until tapped. */
function showText(card, shown, arrived) {
	const long = shown.more || shown.text.split('\n').length > 7;
	const preview = el('div', 'text-preview' + (shown.markdown ? ' markdown' : '') + (long ? ' long' : ''));
	if (shown.markdown) {
		preview.innerHTML = markdown(shown.text);
	} else {
		preview.append(el('pre', null, shown.text));
	}
	if (shown.more) {
		preview.append(el('div', 'more', '… the rest is on the computer'));
	}
	if (long) {
		preview.onclick = () => preview.classList.toggle('open');
	}
	card.append(preview);
	card.classList.add('drawn');
	if (arrived && following) {
		scrollDown();
	}
}

function wantThumb(path) {
	if (!path || thumbs.has(path) || thumbAsked.has(path) || thumbQueue.includes(path)) {
		return;
	}
	thumbQueue.push(path);
	askThumbs();
}

function askThumbs() {
	while (thumbAsked.size < THUMBS_IN_FLIGHT && thumbQueue.length > 0 && current) {
		const path = thumbQueue.shift();
		if (thumbs.has(path) || thumbAsked.has(path)) {
			continue;
		}
		const token = {};
		thumbAsked.set(path, token);
		send({ op: 'thumb', window: current, path });
		setTimeout(() => {
			if (thumbAsked.get(path) === token) {
				thumbAsked.delete(path);
				askThumbs();
			}
		}, THUMB_WAIT_MS);
	}
}

// The diffs asked for and not yet answered: 'from to path' -> the boxes waiting for it.
const diffsAsked = new Map();

/** Open or close one file's diff under its row; the first opening asks the desktop for it. */
function toggleDiff(box, row, from, to, path) {
	box.hidden = !box.hidden;
	row.classList.toggle('open', !box.hidden);
	if (box.hidden || box.dataset.state) {
		return;
	}
	box.dataset.state = 'asked';
	box.replaceChildren(el('div', 'line', 'Reading the diff…'));
	const key = from + ' ' + to + ' ' + path;
	const waiting = diffsAsked.get(key);
	if (waiting) {
		waiting.push(box);
		return;
	}
	diffsAsked.set(key, [box]);
	send({ op: 'diff', window: current, from, to, path });
	// A desktop older than this page does not answer at all.
	setTimeout(() => {
		if (diffsAsked.has(key)) {
			diffArrived({ from, to, path });
		}
	}, 30000);
}

function diffArrived(body) {
	const key = body.from + ' ' + body.to + ' ' + body.path;
	const boxes = diffsAsked.get(key) || [];
	diffsAsked.delete(key);
	for (const box of boxes) {
		if (!box.isConnected) {
			continue;
		}
		if (typeof body.text !== 'string') {
			// Asked again on the next opening: the window may have been left, or the desktop busy.
			delete box.dataset.state;
			box.replaceChildren(el('div', 'line', body.binary ? 'Not a text file.'
				: 'Commander could not read this diff. Its snapshots may be gone.'));
			continue;
		}
		box.dataset.state = 'shown';
		box.replaceChildren(...diffLines(body.text));
		if (body.more) {
			box.append(el('div', 'line', 'The rest is on the desktop, under Review changes.'));
		}
	}
}

/** A diff as git prints it, as one element a line: its header left out, hunks and changes marked. */
function diffLines(text) {
	const lines = text.split('\n');
	if (lines.length && lines[lines.length - 1] === '') {
		lines.pop();
	}
	const out = [];
	let inHunk = false;
	for (const line of lines) {
		if (line.startsWith('@@')) {
			inHunk = true;
			out.push(el('div', 'hunk', line));
		} else if (!inHunk) {
			// "diff --git", "index", "---", "+++", and a rename's lines: the row above says them.
			continue;
		} else if (line.startsWith('+')) {
			out.push(el('div', 'add', line));
		} else if (line.startsWith('-')) {
			out.push(el('div', 'del', line));
		} else if (line.startsWith('\\')) {
			out.push(el('div', 'hunk', line.slice(2)));
		} else {
			out.push(el('div', null, line));
		}
	}
	if (!out.length) {
		out.push(el('div', 'line', 'No change in its text.'));
	}
	return out;
}

function thumbArrived(body) {
	thumbAsked.delete(body.path);
	// A refusal for a window left behind says nothing about the file: it may be asked for again there.
	if (body.data || body.window === current) {
		const shown = body.data ? `data:${body.type};base64,` + body.data.replace(/-/g, '+').replace(/_/g, '/')
			: typeof body.text === 'string' ? { text: body.text, more: !!body.more, markdown: !!body.markdown } : null;
		thumbs.delete(body.path);
		thumbs.set(body.path, shown);
		while (thumbs.size > THUMBS_KEPT) {
			thumbs.delete(thumbs.keys().next().value);
		}
		for (const card of thumbCards.get(body.path) || []) {
			if (card.isConnected) {
				showThumb(card, shown, true);
			}
		}
		thumbCards.delete(body.path);
	}
	askThumbs();
}

// ---- downloading files -------------------------------------------------------------------
// Commander says how large a card's file is, and whether this phone may download it. It comes
// in pieces, each confirmed before more are sent, and is saved to the phone's downloads; a
// file that came is kept a while, for the share sheet.

/** What Commander said about each card's file, by path. */
const fileInfos = new Map();
/** Downloads under way, by id. */
const downloads = new Map();
/** Files downloaded, by path; the oldest let go. */
const downloaded = new Map();
const DOWNLOADS_KEPT = 4;
const DOWNLOAD_STALL_MS = 30000;

function fileInfoArrived(body) {
	fileInfos.set(body.path, body);
	for (const card of cardsOf(body.path)) {
		showFileInfo(card, body);
	}
}

function cardsOf(path) {
	return [...ui.conversation.querySelectorAll('.file-card')].filter((card) => card.dataset.path === path);
}

function showFileInfo(card, info) {
	const name = card.querySelector('.name');
	if (name.querySelector('.size')) {
		return;
	}
	name.append(el('span', 'size', bytesLabel(info.size)));
	if (info.download) {
		const get = el('button', 'get');
		get.type = 'button';
		get.onclick = () => getFile(info.path);
		name.append(get);
		showGet(card);
	}
}

function bytesLabel(size) {
	return size < 1024 ? `${size} B` : size < 1024 * 1024 ? `${Math.round(size / 1024)} KB`
		: `${(size / (1024 * 1024)).toFixed(1)} MB`;
}

/** A card's button as its file stands: to download, on its way, or to share. */
function showGet(card) {
	const get = card.querySelector('.get');
	if (!get) {
		return;
	}
	const path = card.dataset.path;
	const running = runningFor(path);
	const file = downloaded.get(path);
	const info = fileInfos.get(path);
	get.classList.toggle('busy', !!running);
	get.classList.toggle('large', !!info && info.size > info.most);
	get.style.setProperty('--done', running ? `${Math.round(100 * running.chunks.length / (running.parts || 1))}%` : '0%');
	if (running) {
		get.textContent = '✕';
		get.setAttribute('aria-label', 'Stop downloading ' + fileName(path));
	} else if (file && canShare(file)) {
		get.textContent = '↗';
		get.setAttribute('aria-label', 'Share ' + file.name);
	} else {
		get.textContent = '⬇';
		get.setAttribute('aria-label', 'Download ' + fileName(path));
	}
}

function showGets(path) {
	for (const card of cardsOf(path)) {
		showGet(card);
	}
}

function runningFor(path) {
	return [...downloads.values()].find((each) => each.path === path);
}

function canShare(file) {
	return !!(navigator.canShare && navigator.canShare({ files: [file] }));
}

function getFile(path) {
	const running = runningFor(path);
	if (running) {
		send({ op: 'downloadCancel', id: running.id });
		stopDownload(running);
		toast('Download stopped.');
		return;
	}
	const file = downloaded.get(path);
	if (file) {
		canShare(file) ? share(file) : save(file);
		return;
	}
	const info = fileInfos.get(path);
	if (!info || !current) {
		return;
	}
	if (info.size > info.most) {
		toast(`${fileName(path)} is ${bytesLabel(info.size)}, too large to download to a phone: the most is `
			+ `${bytesLabel(info.most)}. Open it on the computer.`);
		return;
	}
	const download = { id: RemoteCrypto.b64(RemoteCrypto.random(12)), path, info, chunks: [], parts: 0, timer: null };
	downloads.set(download.id, download);
	stalled(download);
	send({ op: 'download', window: current, path, id: download.id });
	buzz(15);
	showGets(path);
}

/** Give up on a download that has heard nothing for a while: Commander or the connection went. */
function stalled(download) {
	clearTimeout(download.timer);
	download.timer = setTimeout(() => {
		if (downloads.get(download.id) === download) {
			send({ op: 'downloadCancel', id: download.id });
			stopDownload(download);
			toast(`Downloading ${fileName(download.path)} stopped; try again.`);
		}
	}, DOWNLOAD_STALL_MS);
}

function stopDownload(download) {
	clearTimeout(download.timer);
	downloads.delete(download.id);
	showGets(download.path);
}

function downloadPart(body) {
	const download = downloads.get(body.id);
	if (!download) {
		send({ op: 'downloadCancel', id: body.id });
		return;
	}
	if (body.part !== download.chunks.length) {
		send({ op: 'downloadCancel', id: body.id });
		stopDownload(download);
		toast(`A piece of ${fileName(download.path)} went missing; try again.`);
		return;
	}
	download.chunks.push(RemoteCrypto.unb64(body.data || ''));
	download.parts = body.parts;
	send({ op: 'downloadAck', id: body.id, part: body.part });
	stalled(download);
	if (download.chunks.length < download.parts) {
		showGets(download.path);
		return;
	}
	stopDownload(download);
	const file = new File(download.chunks, fileName(download.path), { type: download.info.type || 'application/octet-stream' });
	downloaded.delete(download.path);
	downloaded.set(download.path, file);
	while (downloaded.size > DOWNLOADS_KEPT) {
		downloaded.delete(downloaded.keys().next().value);
	}
	save(file);
	showGets(download.path);
}

function downloadFailed(body) {
	const download = downloads.get(body.id);
	if (download) {
		stopDownload(download);
	}
	toast(body.reason || 'The download failed.');
}

/** Save a file to the phone's downloads, as a link to it would. */
function save(file) {
	const url = URL.createObjectURL(file);
	const link = el('a');
	link.href = url;
	link.download = file.name;
	document.body.append(link);
	link.click();
	link.remove();
	setTimeout(() => URL.revokeObjectURL(url), 60000);
	toast(`${file.name} downloaded.` + (canShare(file) ? ' Tap ↗ to share it.' : ''));
}

function share(file) {
	navigator.share({ files: [file], title: file.name }).catch((error) => {
		if (error.name !== 'AbortError') {
			save(file);
		}
	});
}

/** The conversation is redrawn or left: its cards no longer want pictures. */
function forgetThumbCards() {
	if (thumbWatch) {
		thumbWatch.disconnect();
	}
	thumbCards.clear();
	thumbQueue = [];
	thumbAsked.clear();
}

function escape(text) {
	return text.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
}

// Enough Markdown for what agents write: fences, headings, lists, tables, quotes and
// inline code, bold, italics and links. Everything is escaped before it is marked up.
function markdown(source) {
	const lines = source.replace(/\r/g, '').split('\n');
	const out = [];
	let paragraph = [];
	let list = null;

	const endParagraph = () => {
		if (paragraph.length) {
			out.push('<p>' + paragraph.map(inline).join('<br>') + '</p>');
			paragraph = [];
		}
	};
	const endList = () => {
		if (list) {
			out.push(`<${list.tag}>${list.items.map((item) => '<li>' + inline(item) + '</li>').join('')}</${list.tag}>`);
			list = null;
		}
	};

	for (let i = 0; i < lines.length; i++) {
		const line = lines[i];
		const fence = /^\s*(```|~~~)/.exec(line);
		if (fence) {
			endParagraph();
			endList();
			const code = [];
			for (i++; i < lines.length && !lines[i].trim().startsWith(fence[1]); i++) {
				code.push(lines[i]);
			}
			const language = line.trim().slice(fence[1].length).trim().split(/\s/)[0].toLowerCase();
			out.push('<div class="code"><button class="copy" type="button">Copy</button><pre><code>'
				+ highlight(code.join('\n'), language) + '</code></pre>'
				+ (language ? '<span class="lang">' + escape(language) + '</span>' : '') + '</div>');
			continue;
		}
		const heading = /^(#{1,6})\s+(.*)$/.exec(line);
		if (heading) {
			endParagraph();
			endList();
			const level = Math.min(3, heading[1].length);
			out.push(`<h${level}>${inline(heading[2])}</h${level}>`);
			continue;
		}
		if (/^\s*\|.*\|\s*$/.test(line)) {
			endParagraph();
			endList();
			const rows = [];
			for (; i < lines.length && /^\s*\|.*\|\s*$/.test(lines[i]); i++) {
				if (!/^\s*\|[\s:|-]+\|\s*$/.test(lines[i])) {
					rows.push(lines[i].trim().slice(1, -1).split('|').map((cell) => inline(cell.trim())));
				}
			}
			i--;
			out.push('<table>' + rows.map((cells, r) => '<tr>' + cells.map((c) => r === 0 ? `<th>${c}</th>` : `<td>${c}</td>`).join('') + '</tr>').join('') + '</table>');
			continue;
		}
		const item = /^\s*(?:([-*+])|(\d+)[.)])\s+(.*)$/.exec(line);
		if (item) {
			endParagraph();
			const tag = item[1] ? 'ul' : 'ol';
			if (!list || list.tag !== tag) {
				endList();
				list = { tag, items: [] };
			}
			list.items.push(item[3]);
			continue;
		}
		if (/^\s*>\s?/.test(line)) {
			endParagraph();
			endList();
			out.push('<p style="color:var(--dim)">' + inline(line.replace(/^\s*>\s?/, '')) + '</p>');
			continue;
		}
		if (line.trim() === '') {
			endParagraph();
			endList();
			continue;
		}
		if (list && /^\s+/.test(line)) {
			list.items[list.items.length - 1] += ' ' + line.trim();
			continue;
		}
		endList();
		paragraph.push(line);
	}
	endParagraph();
	endList();
	return out.join('');
}

function inline(text) {
	return text.split(/(`[^`]+`)/).map((part) => {
		if (part.length > 1 && part.startsWith('`') && part.endsWith('`')) {
			return '<code>' + escape(part.slice(1, -1)) + '</code>';
		}
		return escape(part)
			.replace(/\*\*(.+?)\*\*/g, '<b>$1</b>')
			.replace(/(^|[^*])\*([^*\s][^*]*?)\*/g, '$1<i>$2</i>')
			.replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g, '<a href="$2" target="_blank" rel="noopener noreferrer">$1</a>');
	}).join('');
}

// ---- start -----------------------------------------------------------------------------

if ('serviceWorker' in navigator) {
	navigator.serviceWorker.register('sw.js').catch(() => {});
	// A notification tapped while the page is open: go to its window.
	navigator.serviceWorker.addEventListener('message', (event) => {
		const target = event.data && event.data.open;
		if (target && windows.some((w) => w.id === target)) {
			if (current) {
				history.back();
			}
			setTimeout(() => openWindow(target), 0);
		}
	});
}

// ---- notifications -----------------------------------------------------------------------

// Commander's key to subscribe with, and whether it has this phone's subscription.
let pushKey = null;
let pushOn = false;
// The window a tapped notification asked for, opened once the list arrives.
let pendingOpen = new URLSearchParams(location.search).get('open');
if (pendingOpen) {
	history.replaceState(null, '', location.pathname);
}

function pushSupported() {
	return 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;
}

function showBell() {
	ui.bell.hidden = !pushSupported() || !pushKey || !(session && session.ready);
	ui.bell.classList.toggle('on', pushOn);
	ui.bell.innerHTML = pushOn ? '&#128276;' : '&#128277;';
	ui.bell.title = pushOn ? 'Notifications on: tap to turn off' : 'Notify me when an agent needs me or finishes';
}

ui.bell.onclick = async () => {
	try {
		const registration = await navigator.serviceWorker.ready;
		const existing = await registration.pushManager.getSubscription();
		if (pushOn) {
			if (existing) {
				await existing.unsubscribe();
			}
			send({ op: 'pushUnsubscribe' });
			toast('Notifications off.');
			return;
		}
		if (await Notification.requestPermission() !== 'granted') {
			toast('Notifications are blocked for this site in the browser settings.');
			return;
		}
		// A subscription made for another Commander key cannot carry this one's messages.
		if (existing && !sameKey(existing.options.applicationServerKey, RemoteCrypto.unb64(pushKey))) {
			await existing.unsubscribe();
		}
		const subscription = existing && sameKey(existing.options.applicationServerKey, RemoteCrypto.unb64(pushKey))
			? existing
			: await registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: RemoteCrypto.unb64(pushKey) });
		const keys = subscription.toJSON().keys || {};
		send({ op: 'pushSubscribe', endpoint: subscription.endpoint, p256dh: keys.p256dh, auth: keys.auth });
		toast('Notifications on: Commander will tell you when an agent needs you or finishes.');
	} catch (error) {
		toast('Could not turn notifications on: ' + (error && error.message || error));
	}
};

function sameKey(buffer, bytes) {
	if (!buffer) {
		return false;
	}
	const have = new Uint8Array(buffer);
	return have.length === bytes.length && have.every((byte, i) => byte === bytes[i]);
}

brandHeading();
if (room) {
	ui.pair.hidden = true;
	showWindows();
	connect();
} else {
	showNotPaired();
}
showLink();

// ---- the tabs: New, History, Broadcast and More, as the desktop's function bar has them -----

/** The tabs show on the list and the history, once this phone may use a project. */
function showTabs() {
	const show = !current && session && session.ready && projects.length > 0 && ui.pair.hidden;
	ui.tabs.hidden = !show;
	document.body.classList.toggle('tabbed', !!show);
	const controls = projects.some((project) => project.control);
	for (const name of ['new', 'broadcast', 'more']) {
		ui.tabs.querySelector(`[data-tab="${name}"]`).disabled = !controls;
	}
}

function markTab(name) {
	for (const tab of ui.tabs.querySelectorAll('button')) {
		tab.classList.toggle('on', tab.dataset.tab === name);
	}
	showTabs();
}

ui.tabs.addEventListener('click', (event) => {
	const tab = event.target.closest('button');
	if (!tab || tab.disabled) {
		return;
	}
	buzz(8);
	switch (tab.dataset.tab) {
		case 'chats':
			if (historyShown) {
				history.back();
			}
			break;
		case 'history':
			showHistory();
			break;
		case 'new':
			openSheet(newChatSheet);
			break;
		case 'broadcast':
			openSheet(broadcastSheet);
			break;
		case 'more':
			openSheet(moreSheet);
			break;
	}
});

/** The project a command is for: the one chosen last, if this phone may still use it. */
function projectFor(needsControl) {
	const usable = projects.filter((project) => !needsControl || project.control);
	const chosen = localStorage.getItem('nuclr.remote.project');
	return usable.find((project) => project.id === chosen) || usable[0] || null;
}

/** A project picker, when there is more than one to pick from. */
function projectPicker(needsControl, onChange) {
	const usable = projects.filter((project) => !needsControl || project.control);
	if (usable.length < 2) {
		return null;
	}
	const select = el('select');
	const chosen = projectFor(needsControl);
	for (const project of usable) {
		const option = el('option', null, project.name);
		option.value = project.id;
		option.selected = chosen && project.id === chosen.id;
		select.append(option);
	}
	select.onchange = () => {
		localStorage.setItem('nuclr.remote.project', select.value);
		onChange();
	};
	return select;
}

function openSheet(fill) {
	const panel = ui.sheet.querySelector('.panel');
	panel.replaceChildren(el('div', 'grip'));
	fill(panel);
	if (ui.sheet.hidden) {
		ui.sheet.hidden = false;
		history.pushState({ sheet: true }, '');
	}
}

let closingSheet = false;
// What to do once the step back that closes the sheet has landed, so it is not undone by it.
let afterSheet = null;

function closeSheet(then) {
	if (!ui.sheet.hidden) {
		ui.sheet.hidden = true;
		if (history.state && history.state.sheet) {
			closingSheet = true;
			afterSheet = then || null;
			history.back();
			return;
		}
	}
	then?.();
}

ui.sheet.addEventListener('click', (event) => {
	if (event.target === ui.sheet) {
		closeSheet();
	}
});
document.addEventListener('keydown', (event) => {
	if (event.key === 'Escape' && !ui.sheet.hidden) {
		closeSheet();
	}
});

// ---- the prompts of the open chat, to jump back to ----------------------------------------

ui.heading.onclick = () => {
	if (current && ui.heading.classList.contains('prompts')) {
		buzz(8);
		openSheet(promptsSheet);
		requestAnimationFrame(() => ui.sheet.querySelector('.prompt.here')?.scrollIntoView({ block: 'center' }));
	}
};

/** How far down the bars that stay on top of the conversation reach. */
function barsBottom() {
	let bottom = 0;
	for (const bar of [document.querySelector('header'), ui.activity, ui.banner]) {
		if (!bar.hidden) {
			bottom = Math.max(bottom, bar.getBoundingClientRect().bottom);
		}
	}
	return bottom;
}

/** Prompts: everything said to the agent in this chat, oldest first; one tapped is scrolled to. */
function promptsSheet(panel) {
	const blocks = [...ui.conversation.querySelectorAll(':scope > .block.user')];
	// The heading and the filter stay put while the list scrolls under them.
	const head = el('div', 'prompt-head');
	head.append(el('h2', null, `🧑 Prompts (${blocks.length})`));
	if (earlierEvents > 0) {
		head.append(el('p', 'hint', 'Older prompts are on the desktop.'));
	}
	panel.append(head);
	if (!blocks.length) {
		panel.append(el('p', 'hint', 'Nothing said to the agent yet.'));
		return;
	}
	// The one being read: the last that starts above the middle of what shows under the bars.
	const top = barsBottom();
	const middle = top + (window.innerHeight - top) / 2;
	let here = blocks[0];
	for (const block of blocks) {
		if (block.getBoundingClientRect().top <= middle) {
			here = block;
		}
	}
	const list = el('div', 'prompt-list');
	blocks.forEach((block, i) => {
		const prompt = block.prompt || { text: block.textContent };
		const row = el('button', 'prompt' + (block === here ? ' here' : ''));
		row.type = 'button';
		row.append(el('span', 'n', String(i + 1)));
		const body = el('span', 'body');
		body.append(el('span', 'text', prompt.text || '(attachments only)'));
		const meta = [time(prompt.at), prompt.files ? `📎 ${prompt.files}` : null].filter(Boolean).join(' · ');
		if (meta) {
			body.append(el('span', 'meta', meta));
		}
		row.append(body);
		row.search = (prompt.text || '').toLowerCase();
		row.onclick = () => closeSheet(() => jumpToPrompt(block));
		list.append(row);
	});
	if (blocks.length > 10) {
		const filter = el('input', 'prompt-filter');
		filter.type = 'search';
		filter.placeholder = 'Filter prompts';
		filter.oninput = () => {
			const words = filter.value.toLowerCase().split(/\s+/).filter(Boolean);
			for (const row of list.children) {
				row.hidden = !words.every((word) => row.search.includes(word));
			}
		};
		head.append(filter);
	}
	panel.append(list);
}

/** Scrolls a prompt to just under the bars and flashes it, so the eye finds it. */
function jumpToPrompt(block) {
	if (!block.isConnected) {
		return;
	}
	following = false;
	const y = window.scrollY + block.getBoundingClientRect().top - barsBottom() - 8;
	window.scrollTo({ top: Math.max(0, y), behavior: 'smooth' });
	block.classList.remove('flash');
	void block.offsetWidth;
	block.classList.add('flash');
	clearTimeout(block.flashTimer);
	block.flashTimer = setTimeout(() => block.classList.remove('flash'), 1500);
}

/** The New sheet's options while it is open: which agent they are for, and how to fill them. */
let newChoices = null;

/** New: a chat set up like one of the project's agents, with a first message if you like. */
function newChatSheet(panel) {
	const project = projectFor(true);
	panel.append(el('h2', null, '➕ New chat'));
	const picker = projectPicker(true, () => openSheet(newChatSheet));
	if (picker) {
		panel.append(picker);
	}
	if (!project || !(project.agents || []).length) {
		panel.append(el('p', 'hint', 'This project has no chat agent to start a chat like.'));
		return;
	}
	// The project's agents to start a chat like, then a fresh chat of each CLI: tiles with their logos.
	const agent = el('select');
	agent.hidden = true;
	const tiles = new Map();
	const pick = (id) => {
		agent.value = id;
		for (const [each, tile] of tiles) {
			tile.classList.toggle('on', each === id);
		}
	};
	for (const [title, list] of [[`Like an agent in ${project.name}`, project.agents.filter((each) => !each.fresh)],
		['Start fresh', project.agents.filter((each) => each.fresh)]]) {
		if (!list.length) {
			continue;
		}
		panel.append(el('p', 'hint', title));
		const grid = el('div', 'tiles');
		for (const each of list) {
			const option = el('option', null, each.name);
			option.value = each.id;
			agent.append(option);
			const tile = el('button', 'tile');
			tile.type = 'button';
			tile.append(avatar({ cli: each.cli, agent: each.name }), el('span', null, each.name));
			tile.onclick = () => {
				if (agent.value !== each.id) {
					buzz(8);
					pick(each.id);
					agent.onchange();
				}
			};
			tiles.set(each.id, tile);
			grid.append(tile);
		}
		panel.append(grid);
	}
	panel.append(agent);
	pick(project.agents[0].id);

	// Profile, model, thinking and access: the agent's own unless chosen here.
	const options = el('details', 'options');
	const summary = el('summary', null, '⚙ As the agent is set up');
	const status = el('p', 'hint', 'Asking Commander…');
	options.append(summary, status);
	const profile = labelled(options, 'Profile');
	const model = labelled(options, 'Model');
	const effort = labelled(options, 'Thinking');
	const access = labelled(options, 'Access');
	const warning = el('p', 'hint warn', '⚠ Full access never asks and is not sandboxed.');
	warning.hidden = true;
	options.append(warning);
	panel.append(options);
	// The profile the agent has, so only a different one is sent.
	let firstProfile = null;

	const describe = () => {
		const chosen = [model, effort, access].filter((select) => select.value)
			.map((select) => select.selectedOptions[0].textContent);
		if (firstProfile !== null && profile.value !== firstProfile && profile.selectedIndex >= 0) {
			chosen.unshift(profile.selectedOptions[0].textContent.replace(/ \(.*\)$/, ''));
		}
		summary.textContent = '⚙ ' + (chosen.length ? chosen.join(' · ') : 'As the agent is set up');
		warning.hidden = access.value !== 'full-access';
	};
	const ask = (withProfile) => {
		status.hidden = false;
		status.textContent = 'Asking Commander…';
		const body = { op: 'newChatChoices', project: project.id, agent: agent.value };
		if (withProfile) {
			body.profile = profile.value;
		}
		if (model.value) {
			body.model = model.value;
		}
		send(body);
	};
	newChoices = {
		agent: agent.value,
		fill(body) {
			if (firstProfile === null) {
				firstProfile = body.profile || '';
			}
			fillSelect(profile, body.profiles || [], body.profile || '', null);
			fillSelect(model, body.models || [], model.value, 'Default' + (body.defaultModel ? ` (${body.defaultModel})` : ''));
			fillSelect(effort, body.efforts || [], effort.value, 'Default' + (body.defaultEffort ? ` (${body.defaultEffort})` : ''));
			fillSelect(access, (body.accesses || []).filter((each) => each.id !== 'default'), access.value,
				'As configured' + (body.defaultAccess ? ` (${body.defaultAccess})` : ''));
			profile.parentNode.hidden = profile.options.length < 2;
			for (const select of [model, effort, access]) {
				select.parentNode.hidden = select.options.length < 2;
			}
			const listed = (body.models || []).length > 0;
			status.hidden = !!body.provider && listed;
			status.textContent = !body.provider ? 'This agent has no model or access of its own to set.'
				: body.note || `${body.provider} did not list its models.`;
			describe();
		},
	};
	agent.onchange = () => {
		newChoices.agent = agent.value;
		firstProfile = null;
		model.value = effort.value = access.value = '';
		ask(false);
	};
	profile.onchange = () => ask(true);
	model.onchange = () => {
		describe();
		ask(true);
	};
	effort.onchange = describe;
	access.onchange = describe;
	ask(false);

	const text = el('textarea');
	text.placeholder = 'First message (optional)';
	panel.append(text);
	const start = el('button', 'choice allow', 'Start chat');
	start.type = 'button';
	start.onclick = () => {
		if (access.value === 'full-access' && !confirm('Full access never asks and is not sandboxed. Start with it?')) {
			return;
		}
		start.disabled = true;
		const body = { op: 'newChat', project: project.id, agent: agent.value, text: text.value.trim() };
		if (firstProfile !== null && profile.value !== firstProfile) {
			body.profile = profile.value;
		}
		for (const [name, select] of [['model', model], ['effort', effort], ['access', access]]) {
			if (select.value) {
				body[name] = select.value;
			}
		}
		send(body);
	};
	panel.append(start);
}

/** A select under a small label, in the New sheet's options. */
function labelled(into, label) {
	const wrap = el('label', 'field');
	wrap.append(el('span', null, label));
	const select = el('select');
	wrap.append(select);
	into.append(wrap);
	return select;
}

/** Fill a select with choices, keeping the value when it is still one of them. */
function fillSelect(select, choices, value, none) {
	select.replaceChildren();
	if (none !== null) {
		const option = el('option', null, none);
		option.value = '';
		select.append(option);
	}
	for (const choice of choices) {
		const option = el('option', null, choice.label || choice.id);
		option.value = choice.id;
		select.append(option);
	}
	select.value = choices.some((choice) => choice.id === value) ? value : none !== null ? '' : (choices[0]?.id ?? '');
}

// ---- a chat's model, thinking and access ---------------------------------------------------

/** Which pill was tapped, waiting for the desktop's choices. */
let settingAsked = null;

const SETTINGS = {
	model: { icon: '🧠', title: 'Model', none: 'Default model' },
	effort: { icon: '💭', title: 'Thinking', none: 'Default thinking' },
	access: { icon: '🔒', title: 'Access', none: 'As configured' },
};

/** The row above the box: the model, thinking and access the chat runs with, each a tap away. */
function renderPills() {
	const w = windows.find((item) => item.id === current);
	const now = w && w.control && w.settings ? w.settings : {};
	ui.pills.replaceChildren();
	for (const what of ['model', 'effort', 'access']) {
		if (!(what in now)) {
			continue;
		}
		const label = now[what] || SETTINGS[what].none;
		const risky = what === 'access' && label === 'Full access';
		const pill = el('button', 'pill' + (risky ? ' risky' : ''), `${risky ? '⚠' : SETTINGS[what].icon} ${label} ▾`);
		pill.type = 'button';
		pill.onclick = () => {
			settingAsked = what;
			buzz(8);
			send({ op: 'settings', window: current });
		};
		ui.pills.append(pill);
	}
	if (!w || !w.control) {
		return;
	}
	// What the desktop's buttons above the chat do: compact it, or begin another.
	if (w.canCompact) {
		const compact = el('button', 'pill', '🗜 Compact');
		compact.type = 'button';
		compact.onclick = () => {
			buzz(8);
			send({ op: 'compact', window: current });
			toast('Compacting the conversation…');
		};
		ui.pills.append(compact);
	}
	const fresh = el('button', 'pill', '✚ New');
	fresh.type = 'button';
	fresh.onclick = () => {
		if (confirm(`Begin a new conversation with ${w.agent || 'the agent'}?

The current one stays in the history.`)) {
			buzz(8);
			send({ op: 'newConversation', window: current });
		}
	};
	ui.pills.append(fresh);
}

/** One setting's choices; the one in use is marked. */
function settingSheet(panel, what, body) {
	const setting = SETTINGS[what];
	panel.append(el('h2', null, `${setting.icon} ${setting.title}`));
	const choices = what === 'model' ? body.models : what === 'effort' ? body.efforts : body.accesses;
	const now = body[what] || (what === 'access' ? 'default' : '');
	if (!choices || !choices.length) {
		panel.append(el('p', 'hint', body.note || `${body.provider || 'The agent'} did not say what it offers.`));
	}
	const list = el('div', 'option-list');
	for (const choice of choices || []) {
		const button = el('button', 'option' + (choice.id === now ? ' on' : ''));
		button.type = 'button';
		button.append(el('span', 'label', choice.label || choice.id));
		if (choice.description) {
			button.append(el('span', 'description', choice.description));
		}
		button.onclick = () => changeSetting(what, choice.id, choice.label || choice.id, choice.id === now);
		list.append(button);
	}
	panel.append(list);
	if (what === 'model') {
		// A model the CLI did not list, by its name.
		const other = el('textarea');
		other.rows = 1;
		other.className = 'one-line';
		other.placeholder = 'Or name another model';
		const use = el('button', 'choice', 'Use this model');
		use.type = 'button';
		use.onclick = () => {
			const name = other.value.trim();
			if (name) {
				changeSetting('model', name, name, name === now);
			}
		};
		panel.append(other, use);
	}
}

/** Apply a setting, after the warning the desktop would give. */
function changeSetting(what, value, label, same) {
	if (same) {
		closeSheet();
		return;
	}
	const talked = ui.conversation.querySelector('.user');
	if (talked && what === 'model' && !confirm(`Switch to ${label}?\n\n`
		+ 'The next turn reads the whole conversation again at the full input price. Later turns are cached again.')) {
		return;
	}
	if (talked && what === 'effort' && !confirm(`Change thinking to ${label}?\n\n`
		+ 'On Claude the next turn reads the conversation again at the full input price.')) {
		return;
	}
	if (value === 'full-access' && !confirm('Full access never asks and is not sandboxed. Use it?')) {
		return;
	}
	buzz(15);
	closeSheet();
	send({ op: 'setting', window: current, what, value });
	toast(`${SETTINGS[what].title}: ${label}`);
}

/** Broadcast: one message to every agent of a project. */
function broadcastSheet(panel) {
	const project = projectFor(true);
	panel.append(el('h2', null, '📣 Broadcast'));
	const picker = projectPicker(true, () => openSheet(broadcastSheet));
	if (picker) {
		panel.append(picker);
	}
	panel.append(el('p', 'hint', `Every agent in ${project ? project.name : 'the project'} gets this message.`));
	const text = el('textarea');
	text.placeholder = 'e.g. Wrap up and summarise where you are';
	panel.append(text);
	const go = el('button', 'choice allow', 'Send to every agent');
	go.type = 'button';
	go.onclick = () => {
		const message = text.value.trim();
		if (!message) {
			toast('Write the message first.');
			return;
		}
		go.disabled = true;
		send({ op: 'broadcast', project: project.id, text: message });
	};
	panel.append(go);
	setTimeout(() => text.focus(), 250);
}

/** More: stop every agent at once. */
function moreSheet(panel) {
	const project = projectFor(true);
	panel.append(el('h2', null, '⋯ More'));
	const picker = projectPicker(true, () => openSheet(moreSheet));
	if (picker) {
		panel.append(picker);
	}
	const stop = el('button', 'choice danger', '■ Stop all agents');
	stop.type = 'button';
	stop.onclick = () => {
		if (confirm(`Stop every running agent in ${project.name}?\n\nWhatever they are partway through is lost. Their transcripts are kept.`)) {
			buzz([20, 40, 20]);
			send({ op: 'stopAll', project: project.id });
		}
	};
	panel.append(stop);
}

/** History: the project's conversations, newest first; one tapped is reopened on the desktop and here. */
function showHistory() {
	const project = projectFor(false);
	if (!project) {
		return;
	}
	if (!historyShown) {
		history.pushState({ history: true }, '');
	}
	historyShown = true;
	ui.windows.hidden = true;
	ui.historyView.hidden = false;
	enter(ui.historyView, 'enter');
	markTab('history');
	ui.title.textContent = 'History';
	ui.title.classList.remove('brand');
	ui.heading.classList.remove('prompts');
	ui.mark.replaceChildren(logo());
	ui.subtitle.textContent = project.name;
	ui.historyView.replaceChildren();
	const picker = projectPicker(false, showHistory);
	if (picker) {
		ui.historyView.append(picker);
	}
	const skeleton = el('div', 'skeleton');
	for (let i = 0; i < 5; i++) {
		skeleton.append(el('div'));
	}
	ui.historyView.append(skeleton);
	send({ op: 'history', project: project.id });
}

function drawHistory(items) {
	ui.historyView.querySelector('.skeleton')?.remove();
	if (!items.length) {
		ui.historyView.append(el('div', 'empty', 'No conversations yet.'));
		return;
	}
	const project = projectFor(false);
	for (const item of items) {
		const row = el('button', 'window item');
		if (item.open) {
			row.append(el('span', 'badge', 'open'));
		}
		row.append(el('div', 'name', item.title || 'Untitled'));
		row.append(el('div', 'meta', [item.agent, ago(item.lastAt)].filter(Boolean).join(' · ')));
		row.onclick = () => {
			buzz(8);
			send({ op: 'reopen', project: project.id, conversation: item.id });
		};
		ui.historyView.append(row);
	}
}

function hideHistory() {
	historyShown = false;
	ui.historyView.hidden = true;
	showWindows();
	enter(ui.windows, 'back');
}
