'use strict';

// The phone's half of the encryption between it and Nuclr Commander, on WebCrypto alone.
// It must match RemoteCrypto in the AI Projects plugin byte for byte:
//   pairing key  = HKDF-SHA256(code from the QR code, salt = device id, "nuclr-remote pair v1")
//   session key  = HKDF-SHA256(device key, salt = phone nonce || desktop nonce, "nuclr-remote session v1")
//   message      = AES-256-GCM, nonce = direction byte, 3 zero bytes, 8-byte big-endian number,
//                  associated data = the device id
// The relay sees only what these seal.

const RemoteCrypto = (() => {
	const FROM_DESKTOP = 1;
	const FROM_PHONE = 2;
	const encoder = new TextEncoder();
	const decoder = new TextDecoder();

	function b64(bytes) {
		let text = '';
		for (const byte of new Uint8Array(bytes)) {
			text += String.fromCharCode(byte);
		}
		return btoa(text).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
	}

	function unb64(text) {
		const plain = atob(text.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((text.length + 3) % 4));
		return Uint8Array.from(plain, (c) => c.charCodeAt(0));
	}

	function random(length) {
		return crypto.getRandomValues(new Uint8Array(length));
	}

	async function hkdfKey(ikm, salt, info) {
		const base = await crypto.subtle.importKey('raw', ikm, 'HKDF', false, ['deriveKey']);
		return crypto.subtle.deriveKey({ name: 'HKDF', hash: 'SHA-256', salt, info: encoder.encode(info) },
			base, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
	}

	function nonce(direction, sequence) {
		const bytes = new Uint8Array(12);
		bytes[0] = direction;
		new DataView(bytes.buffer).setBigUint64(4, BigInt(sequence));
		return bytes;
	}

	/** Seal the phone's own key with the one-time code, to pair. */
	async function sealPairing(code, deviceId, deviceKey, name, model) {
		const key = await hkdfKey(unb64(code), encoder.encode(deviceId), 'nuclr-remote pair v1');
		const iv = random(12);
		const offer = encoder.encode(JSON.stringify({ key: b64(deviceKey), name, model }));
		const sealed = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: encoder.encode(deviceId) },
			key, offer);
		return { n: b64(iv), c: b64(sealed) };
	}

	/** One connection's key, from the device key and both sides' random numbers. */
	async function sessionKey(deviceKey, phoneNonce, desktopNonce) {
		const salt = new Uint8Array(phoneNonce.length + desktopNonce.length);
		salt.set(phoneNonce);
		salt.set(desktopNonce, phoneNonce.length);
		return hkdfKey(deviceKey, salt, 'nuclr-remote session v1');
	}

	async function seal(key, deviceId, sequence, text) {
		const sealed = await crypto.subtle.encrypt(
			{ name: 'AES-GCM', iv: nonce(FROM_PHONE, sequence), additionalData: encoder.encode(deviceId) },
			key, encoder.encode(text));
		return b64(sealed);
	}

	/** Open what the desktop sealed; throws when it was not, or was changed. */
	async function open(key, deviceId, sequence, sealed) {
		const plain = await crypto.subtle.decrypt(
			{ name: 'AES-GCM', iv: nonce(FROM_DESKTOP, sequence), additionalData: encoder.encode(deviceId) },
			key, unb64(sealed));
		return decoder.decode(plain);
	}

	/**
	 * The six digits the user compares with Commander's popup: SHA-256 of the code, the
	 * device id and its key; the first four bytes, as a number, modulo a million.
	 */
	async function verification(code, deviceId, deviceKey) {
		const id = encoder.encode(deviceId);
		const codeBytes = unb64(code);
		const all = new Uint8Array(codeBytes.length + id.length + deviceKey.length);
		all.set(codeBytes);
		all.set(id, codeBytes.length);
		all.set(deviceKey, codeBytes.length + id.length);
		const hash = new DataView(await crypto.subtle.digest('SHA-256', all));
		const digits = String(hash.getUint32(0) % 1000000).padStart(6, '0');
		return digits.slice(0, 3) + ' ' + digits.slice(3);
	}

	return { b64, unb64, random, sealPairing, sessionKey, seal, open, verification };
})();
