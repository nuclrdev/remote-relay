package dev.nuclr.web.relay;

import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.WebSocket;
import java.util.concurrent.BlockingQueue;
import java.util.concurrent.CompletionStage;
import java.util.concurrent.LinkedBlockingQueue;
import java.util.concurrent.TimeUnit;

import org.springframework.boot.test.web.server.LocalServerPort;

import tools.jackson.databind.JsonNode;

/** Joins a viewer to a room and returns what its desktop is told. */
abstract class ViewerProbe {

	@LocalServerPort
	int port;

	private final HttpClient client = HttpClient.newHttpClient();

	/** What the desktop of {@code room} is told when a viewer joins sending {@code headers}. */
	JsonNode join(String room, String... headers) throws Exception {
		BlockingQueue<String> desktop = new LinkedBlockingQueue<>();
		client.newWebSocketBuilder().header("Authorization", "Bearer " + "A".repeat(43))
				.buildAsync(URI.create("ws://localhost:" + port + "/ws/desktop?room=" + room), new WebSocket.Listener() {
					@Override
					public CompletionStage<?> onText(WebSocket socket, CharSequence data, boolean last) {
						desktop.add(data.toString());
						socket.request(1);
						return null;
					}
				}).get(5, TimeUnit.SECONDS);
		var viewer = client.newWebSocketBuilder();
		for (int i = 0; i < headers.length; i += 2) {
			viewer.header(headers[i], headers[i + 1]);
		}
		// The room is made just after the desktop's connection opens.
		var until = System.currentTimeMillis() + 5_000;
		while (true) {
			try {
				viewer.buildAsync(URI.create("ws://localhost:" + port + "/ws/viewer?room=" + room), new WebSocket.Listener() {})
						.get(5, TimeUnit.SECONDS);
				var joined = Envelopes.JSON.readTree(desktop.poll(1, TimeUnit.SECONDS));
				if (joined != null && "joined".equals(joined.path("op").asString())) {
					return joined;
				}
			} catch (Exception e) {
				// Not there yet.
			}
			if (System.currentTimeMillis() > until) {
				throw new AssertionError("the desktop was not told of the viewer");
			}
			Thread.sleep(50);
		}
	}
}
