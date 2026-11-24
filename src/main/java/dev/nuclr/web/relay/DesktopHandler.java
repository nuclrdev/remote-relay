package dev.nuclr.web.relay;

import java.util.ArrayList;
import java.util.List;

import org.springframework.web.socket.CloseStatus;
import org.springframework.web.socket.TextMessage;
import org.springframework.web.socket.WebSocketSession;
import org.springframework.web.socket.handler.ConcurrentWebSocketSessionDecorator;
import org.springframework.web.socket.handler.TextWebSocketHandler;

import dev.nuclr.web.relay.RelayMetrics.Outcome;
import dev.nuclr.web.relay.RelayMetrics.Role;
import lombok.extern.slf4j.Slf4j;
import tools.jackson.core.JacksonException;

/**
 * A desktop's connection. It proves it owns its room with a bearer token, then sends
 * envelopes - {@code {"to": [viewer ids], "body": {...}}}, {@code to} left out for every
 * viewer - whose body goes on unread.
 */
@Slf4j
class DesktopHandler extends TextWebSocketHandler {

	static final String ROOM = "relay.room";
	static final String SAFE = "relay.safe";
	static final String PIECES = "relay.pieces";

	/** A desktop's messages may carry a conversation's worth of events. */
	static final int MAX_MESSAGE = 16 * 1024 * 1024;

	/**
	 * How much may wait to go out to a desktop that reads slowly. What it is sent is viewers'
	 * messages, small, from at most {@link ViewerHandler#MAX_VIEWERS} of them.
	 */
	static final int SEND_BUFFER = 1024 * 1024;

	private final Rooms rooms;
	private final RelayMetrics metrics;
	private final ClientAddress address;

	DesktopHandler(Rooms rooms, RelayMetrics metrics, ClientAddress address) {
		this.rooms = rooms;
		this.metrics = metrics;
		this.address = address;
	}

	@Override
	public void afterConnectionEstablished(WebSocketSession session) throws Exception {
		var token = bearer(session.getHandshakeHeaders().getFirst("Authorization"));
		var room = token == null || token.length() < 32 ? null
				: rooms.claim(session.getUri(), ClientAddress.owner(address.ip(session)));
		if (room == null) {
			metrics.connection(Role.DESKTOP, Outcome.NO_ROOM);
			session.close(CloseStatus.POLICY_VIOLATION.withReason("No such room"));
			return;
		}
		var safe = new ConcurrentWebSocketSessionDecorator(session, 20_000, SEND_BUFFER);
		if (!room.attachDesktop(Rooms.hash(token), safe)) {
			metrics.connection(Role.DESKTOP, Outcome.WRONG_TOKEN);
			session.close(CloseStatus.POLICY_VIOLATION.withReason("Not this room's desktop"));
			return;
		}
		metrics.connection(Role.DESKTOP, Outcome.ACCEPTED);
		session.getAttributes().put(ROOM, room);
		session.getAttributes().put(SAFE, safe);
		session.getAttributes().put(PIECES, new Pieces(MAX_MESSAGE));
	}

	@Override
	public boolean supportsPartialMessages() {
		return true;
	}

	@Override
	protected void handleTextMessage(WebSocketSession session, TextMessage message) {
		var room = (Room) session.getAttributes().get(ROOM);
		var safe = (WebSocketSession) session.getAttributes().get(SAFE);
		var pieces = (Pieces) session.getAttributes().get(PIECES);
		if (room == null) {
			return;
		}
		var text = pieces.add(message);
		if (text == null) {
			if (message.isLast()) {
				log.debug("A desktop sent a message over {} characters", MAX_MESSAGE);
			}
			return;
		}
		try {
			var envelope = Envelopes.JSON.readTree(text);
			var body = envelope.get("body");
			if (body == null || !body.isObject()) {
				return;
			}
			List<String> to = null;
			var named = envelope.get("to");
			if (named != null && named.isArray()) {
				to = new ArrayList<>();
				for (var viewer : named) {
					to.add(viewer.asString());
				}
			}
			room.fromDesktop(safe, to, body.toString());
			metrics.fromDesktop(text.length());
		} catch (JacksonException e) {
			log.debug("A desktop sent something that is not JSON");
		}
	}

	@Override
	public void afterConnectionClosed(WebSocketSession session, CloseStatus status) {
		var room = (Room) session.getAttributes().get(ROOM);
		var safe = (WebSocketSession) session.getAttributes().get(SAFE);
		if (room != null) {
			room.detachDesktop(safe);
		}
	}

	private static String bearer(String header) {
		return header != null && header.startsWith("Bearer ") ? header.substring(7).strip() : null;
	}
}
