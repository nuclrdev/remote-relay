package dev.nuclr.web.relay;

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
 * A phone's or a browser's connection. The room's id is what lets it in. What it sends -
 * a JSON object - reaches the desktop with the viewer's id on it; {@code ping}, which only
 * keeps the connection open through proxies, goes no further.
 */
@Slf4j
class ViewerHandler extends TextWebSocketHandler {

	/** A viewer only asks for things; its messages are small. */
	static final int MAX_MESSAGE = 64 * 1024;

	/** How many phones and browsers may watch one desktop at once. */
	static final int MAX_VIEWERS = 8;

	/**
	 * How much may wait to go out to a viewer that reads slowly: one of the desktop's largest
	 * messages and a little more. Past it the viewer is let go, and its reconnect brings it a
	 * fresh snapshot.
	 */
	static final int SEND_BUFFER = DesktopHandler.MAX_MESSAGE + 1024 * 1024;

	private final Rooms rooms;
	private final RelayMetrics metrics;
	private final ClientAddress address;

	ViewerHandler(Rooms rooms, RelayMetrics metrics, ClientAddress address) {
		this.rooms = rooms;
		this.metrics = metrics;
		this.address = address;
	}

	@Override
	public void afterConnectionEstablished(WebSocketSession session) throws Exception {
		// Only a desktop makes a room, so made-up ids cannot fill the relay up.
		var room = rooms.find(session.getUri());
		if (room == null) {
			metrics.connection(Role.VIEWER, Outcome.NO_ROOM);
			session.close(CloseStatus.POLICY_VIOLATION.withReason("No such room"));
			return;
		}
		var safe = new ConcurrentWebSocketSessionDecorator(session, 20_000, SEND_BUFFER);
		if (!room.attachViewer(session.getId(), safe, MAX_VIEWERS, address.ip(session), address.country(session))) {
			metrics.connection(Role.VIEWER, Outcome.ROOM_FULL);
			session.close(CloseStatus.POLICY_VIOLATION.withReason("Too many viewers"));
			return;
		}
		metrics.connection(Role.VIEWER, Outcome.ACCEPTED);
		session.getAttributes().put(DesktopHandler.ROOM, room);
		session.getAttributes().put(DesktopHandler.PIECES, new Pieces(MAX_MESSAGE));
	}

	@Override
	public boolean supportsPartialMessages() {
		return true;
	}

	@Override
	protected void handleTextMessage(WebSocketSession session, TextMessage message) {
		var room = (Room) session.getAttributes().get(DesktopHandler.ROOM);
		if (room == null) {
			return;
		}
		var text = ((Pieces) session.getAttributes().get(DesktopHandler.PIECES)).add(message);
		if (text == null) {
			return;
		}
		try {
			var body = Envelopes.JSON.readTree(text);
			if (!body.isObject() || "ping".equals(body.path("op").asString(""))) {
				return;
			}
			room.fromViewer(session.getId(), body);
			metrics.fromViewer(text.length());
		} catch (JacksonException e) {
			log.debug("A viewer sent something that is not JSON");
		}
	}

	@Override
	public void afterConnectionClosed(WebSocketSession session, CloseStatus status) {
		var room = (Room) session.getAttributes().get(DesktopHandler.ROOM);
		if (room != null) {
			room.detachViewer(session.getId());
		}
	}
}
