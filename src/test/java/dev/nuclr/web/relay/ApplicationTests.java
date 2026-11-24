package dev.nuclr.web.relay;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertNull;
import static org.junit.jupiter.api.Assertions.assertTrue;

import java.io.BufferedReader;
import java.io.InputStreamReader;
import java.net.Socket;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.WebSocket;
import java.nio.charset.StandardCharsets;
import java.util.concurrent.BlockingQueue;
import java.util.concurrent.CompletionStage;
import java.util.concurrent.LinkedBlockingQueue;
import java.util.concurrent.TimeUnit;

import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.boot.test.web.server.LocalServerPort;

import tools.jackson.databind.JsonNode;

@SpringBootTest(webEnvironment = SpringBootTest.WebEnvironment.RANDOM_PORT)
class ApplicationTests {

	private static final String ROOM = "TestRoomTestRoomTestRoom1234";

	@LocalServerPort
	int port;

	@Autowired
	Rooms rooms;

	private final HttpClient client = HttpClient.newHttpClient();

	@Test
	void aDesktopAndAViewerTalkThroughTheirRoom() throws Exception {
		var desktop = new Inbox();
		var desktopSocket = desktop(ROOM, desktop, "D".repeat(43));
		var viewer = new Inbox();
		var viewerSocket = viewer(ROOM, viewer);

		assertEquals("desktop", viewer.next().path("op").asString());
		var joined = desktop.next();
		assertEquals("joined", joined.path("op").asString());
		var viewerId = joined.path("viewer").asString();

		viewerSocket.sendText("{\"op\":\"ping\"}", true).join();
		viewerSocket.sendText("{\"op\":\"hello\"}", true).join();
		var from = desktop.next();
		assertEquals("from", from.path("op").asString());
		assertEquals(viewerId, from.path("viewer").asString());
		assertEquals("hello", from.path("body").path("op").asString());

		desktopSocket.sendText("{\"to\":[\"" + viewerId + "\"],\"body\":{\"op\":\"windows\",\"windows\":[]}}", true).join();
		assertEquals("windows", viewer.next().path("op").asString());

		desktopSocket.sendClose(WebSocket.NORMAL_CLOSURE, "").join();
		var offline = viewer.next();
		assertEquals("desktop", offline.path("op").asString());
		assertEquals(false, offline.path("online").asBoolean());
	}

	@Test
	void aSecondDesktopMustBringTheRoomsToken() throws Exception {
		var room = "LockRoomLockRoomLockRoom1234";
		var owner = new Inbox();
		desktop(room, owner, "A".repeat(43));
		// The room is claimed just after the connection opens: wait until it is the owner's.
		viewer(room, new Inbox());
		assertEquals("joined", owner.next().path("op").asString());
		var thief = new Inbox();
		desktop(room, thief, "B".repeat(43));

		// The room is still the owner's: a viewer coming in is announced to it, and not to the thief.
		viewer(room, new Inbox());
		assertEquals("joined", owner.next().path("op").asString());
		assertTrue(thief.messages.poll(1, TimeUnit.SECONDS) == null, "the thief was told about the viewer");
	}

	@Test
	void aViewerCannotMakeARoom() throws Exception {
		var room = "MadeUpRoomMadeUpRoomMadeUp12";
		var viewer = new Inbox();
		client.newWebSocketBuilder().buildAsync(uri("/ws/viewer", room), viewer).get(5, TimeUnit.SECONDS);

		var closed = viewer.closed.poll(5, TimeUnit.SECONDS);
		assertTrue(closed != null && closed.contains("No such room"), "the viewer got in: " + closed);
		assertNull(rooms.find(uri("/ws/viewer", room)));
	}

	@Test
	void largeMessagesArriveWhole() throws Exception {
		var room = "BigRoomBigRoomBigRoomBig1234";
		var desktop = new Inbox();
		var desktopSocket = desktop(room, desktop, "C".repeat(43));
		var viewer = new Inbox();
		var viewerSocket = viewer(room, viewer);
		viewer.next();
		desktop.next();

		// Far past the piece Tomcat holds, sent in fragments the way a client may.
		var text = "x".repeat(3 * 1024 * 1024);
		var json = "{\"body\":{\"op\":\"snapshot\",\"text\":\"" + text + "\"}}";
		var half = json.length() / 2;
		desktopSocket.sendText(json.substring(0, half), false).join();
		desktopSocket.sendText(json.substring(half), true).join();
		assertEquals(text, viewer.next().path("text").asString());

		var upload = "y".repeat(40 * 1024);
		viewerSocket.sendText("{\"op\":\"upload\",\"data\":\"" + upload + "\"}", true).join();
		assertEquals(upload, desktop.next().path("body").path("data").asString());
	}

	@Test
	void aViewersOverlongMessageIsDroppedAndTheNextGetsThrough() throws Exception {
		var room = "LongRoomLongRoomLongRoom1234";
		var desktop = new Inbox();
		desktop(room, desktop, "E".repeat(43));
		var viewer = new Inbox();
		var viewerSocket = viewer(room, viewer);
		viewer.next();
		desktop.next();

		viewerSocket.sendText("{\"op\":\"big\",\"data\":\"" + "z".repeat(ViewerHandler.MAX_MESSAGE) + "\"}", true).join();
		viewerSocket.sendText("{\"op\":\"small\"}", true).join();
		assertEquals("small", desktop.next().path("body").path("op").asString());
	}

	@Test
	void compressionIsTurnedDown() throws Exception {
		desktop(ROOM, new Inbox(), "D".repeat(43));
		try (var socket = new Socket("localhost", port)) {
			socket.setSoTimeout(5_000);
			socket.getOutputStream().write(("GET /ws/viewer?room=" + ROOM + " HTTP/1.1\r\n"
					+ "Host: localhost:" + port + "\r\n"
					+ "Connection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\n"
					+ "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n"
					+ "Sec-WebSocket-Extensions: permessage-deflate; client_max_window_bits\r\n\r\n")
					.getBytes(StandardCharsets.US_ASCII));
			var reply = new BufferedReader(new InputStreamReader(socket.getInputStream(), StandardCharsets.US_ASCII));
			var headers = new StringBuilder();
			for (var line = reply.readLine(); line != null && !line.isEmpty(); line = reply.readLine()) {
				headers.append(line).append('\n');
			}
			assertTrue(headers.toString().startsWith("HTTP/1.1 101"), headers.toString());
			assertFalse(headers.toString().toLowerCase().contains("sec-websocket-extensions"), headers.toString());
		}
	}

	private WebSocket desktop(String room, Inbox inbox, String token) throws Exception {
		var socket = client.newWebSocketBuilder().header("Authorization", "Bearer " + token)
				.buildAsync(uri("/ws/desktop", room), inbox).get(5, TimeUnit.SECONDS);
		// The room is made just after the connection opens; viewers are turned away until then.
		var until = System.currentTimeMillis() + 5_000;
		while (rooms.find(uri("/ws/desktop", room)) == null && System.currentTimeMillis() < until) {
			Thread.sleep(10);
		}
		return socket;
	}

	private WebSocket viewer(String room, Inbox inbox) throws Exception {
		return client.newWebSocketBuilder().buildAsync(uri("/ws/viewer", room), inbox).get(5, TimeUnit.SECONDS);
	}

	private URI uri(String path, String room) {
		return URI.create("ws://localhost:" + port + path + "?room=" + room);
	}

	private static final class Inbox implements WebSocket.Listener {

		final BlockingQueue<String> messages = new LinkedBlockingQueue<>();
		final BlockingQueue<String> closed = new LinkedBlockingQueue<>();
		private final StringBuilder partial = new StringBuilder();

		JsonNode next() throws InterruptedException {
			var text = messages.poll(5, TimeUnit.SECONDS);
			assertTrue(text != null, "no message arrived");
			return Envelopes.JSON.readTree(text);
		}

		@Override
		public CompletionStage<?> onText(WebSocket webSocket, CharSequence data, boolean last) {
			partial.append(data);
			if (last) {
				messages.add(partial.toString());
				partial.setLength(0);
			}
			webSocket.request(1);
			return null;
		}

		@Override
		public CompletionStage<?> onClose(WebSocket webSocket, int statusCode, String reason) {
			closed.add(statusCode + " " + reason);
			return null;
		}

		@Override
		public void onError(WebSocket webSocket, Throwable error) {
			closed.add("error " + error);
		}
	}
}
