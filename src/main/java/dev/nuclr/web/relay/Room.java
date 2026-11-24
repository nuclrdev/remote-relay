package dev.nuclr.web.relay;

import java.io.IOException;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

import org.springframework.web.socket.CloseStatus;
import org.springframework.web.socket.TextMessage;
import org.springframework.web.socket.WebSocketSession;

import lombok.extern.slf4j.Slf4j;
import tools.jackson.databind.JsonNode;

/**
 * One desktop and the viewers watching it. The relay never reads what passes between them
 * beyond the envelope: who a message is for, and who it came from.
 *
 * <p>The room belongs to the first desktop to connect to it; later desktops must bring the
 * same token. Rooms live in memory, so after the relay restarts the first desktop claims
 * the room again.
 */
@Slf4j
final class Room {

	private final String id;
	/** Who made the room ({@link ClientAddress#owner}), so {@link Rooms} can count what each holds. */
	private final String owner;
	private final RelayMetrics metrics;
	private final Map<String, WebSocketSession> viewers = new LinkedHashMap<>();
	/** Where each viewer connected from, as the edge in front of the relay reported it. */
	private final Map<String, String[]> origins = new LinkedHashMap<>();
	private byte[] tokenHash;
	private WebSocketSession desktop;
	private volatile long lastActive = System.currentTimeMillis();

	Room(String id, String owner, RelayMetrics metrics) {
		this.id = id;
		this.owner = owner;
		this.metrics = metrics;
	}

	String id() {
		return id;
	}

	String owner() {
		return owner;
	}

	/**
	 * Let a desktop in, putting out the one before it.
	 *
	 * @return whether its token is the room's
	 */
	boolean attachDesktop(byte[] presentedHash, WebSocketSession session) {
		WebSocketSession previous;
		List<WebSocketSession> watching;
		var announced = new ArrayList<String>();
		synchronized (this) {
			if (tokenHash == null) {
				tokenHash = presentedHash;
			} else if (!java.security.MessageDigest.isEqual(tokenHash, presentedHash)) {
				return false;
			}
			previous = desktop;
			desktop = session;
			watching = new ArrayList<>(viewers.values());
			// The desktop learns of the viewers already here, and where they came from.
			origins.forEach((viewerId, origin) -> announced.add(Envelopes.joined(viewerId, origin[0], origin[1])));
			touch();
		}
		if (previous != null) {
			close(previous, CloseStatus.POLICY_VIOLATION.withReason("Another desktop took the room"));
		}
		for (var joined : announced) {
			send(session, joined);
		}
		for (var viewer : watching) {
			send(viewer, Envelopes.desktopOnline(true));
		}
		return true;
	}

	void detachDesktop(WebSocketSession session) {
		List<WebSocketSession> watching;
		synchronized (this) {
			if (desktop != session) {
				return;
			}
			desktop = null;
			watching = new ArrayList<>(viewers.values());
			touch();
		}
		for (var viewer : watching) {
			send(viewer, Envelopes.desktopOnline(false));
		}
	}

	/**
	 * @param ip      the viewer's address, or {@code null} when not known
	 * @param country its two-letter country, or {@code null} when not known
	 * @return whether the viewer got in, which it does not when the room is full
	 */
	boolean attachViewer(String viewerId, WebSocketSession session, int maxViewers, String ip, String country) {
		WebSocketSession host;
		synchronized (this) {
			if (viewers.size() >= maxViewers) {
				return false;
			}
			viewers.put(viewerId, session);
			origins.put(viewerId, new String[] { ip, country });
			host = desktop;
			touch();
		}
		send(session, Envelopes.desktopOnline(host != null));
		if (host != null) {
			send(host, Envelopes.joined(viewerId, ip, country));
		}
		return true;
	}

	void detachViewer(String viewerId) {
		WebSocketSession host;
		synchronized (this) {
			if (viewers.remove(viewerId) == null) {
				return;
			}
			origins.remove(viewerId);
			host = desktop;
			touch();
		}
		if (host != null) {
			send(host, Envelopes.left(viewerId));
		}
	}

	/** A viewer's message, passed to the desktop with the viewer's id on it. */
	void fromViewer(String viewerId, JsonNode body) {
		WebSocketSession host;
		synchronized (this) {
			host = desktop;
			touch();
		}
		if (host != null) {
			send(host, Envelopes.from(viewerId, body));
		}
	}

	/**
	 * A desktop's message, passed to the viewers it names.
	 *
	 * @param to   the viewers, or {@code null} for all of them
	 * @param body what they are sent
	 */
	void fromDesktop(WebSocketSession session, List<String> to, String body) {
		var targets = new ArrayList<WebSocketSession>();
		synchronized (this) {
			if (desktop != session) {
				return;
			}
			if (to == null) {
				targets.addAll(viewers.values());
			} else {
				for (var viewerId : to) {
					var viewer = viewers.get(viewerId);
					if (viewer != null) {
						targets.add(viewer);
					}
				}
			}
			touch();
		}
		for (var viewer : targets) {
			send(viewer, body);
		}
	}

	synchronized boolean hasDesktop() {
		return desktop != null;
	}

	synchronized int viewerCount() {
		return viewers.size();
	}

	/** Whether no one is connected and nothing has happened for a while. */
	synchronized boolean idleSince(long cutoff) {
		return desktop == null && viewers.isEmpty() && lastActive < cutoff;
	}

	private void touch() {
		lastActive = System.currentTimeMillis();
	}

	private void send(WebSocketSession session, String text) {
		if (!session.isOpen()) {
			return;
		}
		try {
			session.sendMessage(new TextMessage(text));
		} catch (IOException | RuntimeException e) {
			log.debug("Could not pass a message on: {}", e.getMessage());
			metrics.dropped();
			close(session, CloseStatus.SESSION_NOT_RELIABLE);
		}
	}

	private static void close(WebSocketSession session, CloseStatus status) {
		try {
			session.close(status);
		} catch (IOException e) {
			// Gone already.
		}
	}
}
