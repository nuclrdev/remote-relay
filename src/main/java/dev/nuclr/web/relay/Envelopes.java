package dev.nuclr.web.relay;

import tools.jackson.databind.JsonNode;
import tools.jackson.databind.json.JsonMapper;

/** The relay's own messages, and the envelope a viewer's message reaches the desktop in. */
final class Envelopes {

	static final JsonMapper JSON = JsonMapper.builder().build();

	private Envelopes() {
	}

	/** To a viewer: whether the desktop it watches is connected. */
	static String desktopOnline(boolean online) {
		return JSON.createObjectNode().put("op", "desktop").put("online", online).toString();
	}

	/**
	 * To the desktop: a viewer came in, and from where - as Cloudflare saw it. The desktop
	 * shows this as the relay's word, since it cannot check it.
	 */
	static String joined(String viewerId, String ip, String country) {
		var message = JSON.createObjectNode().put("op", "joined").put("viewer", viewerId);
		if (ip != null) {
			message.put("ip", ip);
		}
		if (country != null) {
			message.put("country", country);
		}
		return message.toString();
	}

	/** To the desktop: a viewer went. */
	static String left(String viewerId) {
		return JSON.createObjectNode().put("op", "left").put("viewer", viewerId).toString();
	}

	/** To the desktop: what a viewer said. */
	static String from(String viewerId, JsonNode body) {
		var envelope = JSON.createObjectNode().put("op", "from").put("viewer", viewerId);
		envelope.set("body", body);
		return envelope.toString();
	}
}
