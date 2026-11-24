package dev.nuclr.web.relay;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertInstanceOf;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.net.http.WebSocket;
import java.net.http.WebSocketHandshakeException;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.TimeUnit;

import org.junit.jupiter.api.Test;
import org.springframework.boot.micrometer.metrics.test.autoconfigure.AutoConfigureMetrics;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.boot.test.web.server.LocalManagementPort;
import org.springframework.boot.test.web.server.LocalServerPort;

/**
 * In production nothing tells the relay it was reached over HTTPS, so the page's origin is
 * named instead: it gets in, and pages anywhere else do not.
 */
// Tests leave metrics export off unless asked: the Prometheus endpoint is what is under test here.
@AutoConfigureMetrics
@SpringBootTest(webEnvironment = SpringBootTest.WebEnvironment.RANDOM_PORT, properties = "relay.allowed-origins=https://relay.nuclr.dev")
class AllowedOriginsTests {

	private static final String ROOM = "OriginRoomOriginRoomOrigin12";

	@LocalServerPort
	int port;

	@LocalManagementPort
	int managementPort;

	private final HttpClient client = HttpClient.newHttpClient();

	@Test
	void thePagesOriginGetsInAndOthersDoNot() throws Exception {
		// The desktop sends no origin at all.
		client.newWebSocketBuilder().header("Authorization", "Bearer " + "O".repeat(43))
				.buildAsync(uri("/ws/desktop"), new WebSocket.Listener() {}).get(5, TimeUnit.SECONDS);
		Thread.sleep(200);

		var page = client.newWebSocketBuilder().header("Origin", "https://relay.nuclr.dev")
				.buildAsync(uri("/ws/viewer"), new WebSocket.Listener() {}).get(5, TimeUnit.SECONDS);
		assertTrue(page != null);

		var elsewhere = assertThrows(ExecutionException.class, () -> client.newWebSocketBuilder()
				.header("Origin", "https://tinglehub.com").buildAsync(uri("/ws/viewer"), new WebSocket.Listener() {})
				.get(5, TimeUnit.SECONDS));
		var refused = assertInstanceOf(WebSocketHandshakeException.class, elsewhere.getCause());
		assertEquals(403, refused.getResponse().statusCode());
	}

	@Test
	void onlyHealthIsPublic() throws Exception {
		assertEquals(200, get(port, "/actuator/health").statusCode());
		assertEquals("{\"status\":\"UP\"}", get(port, "/actuator/health").body());
		assertEquals(404, get(port, "/actuator/prometheus").statusCode());
		assertEquals(404, get(port, "/actuator/info").statusCode());
	}

	@Test
	void metricsAreOnTheManagementPort() throws Exception {
		var metrics = get(managementPort, "/actuator/prometheus");
		assertEquals(200, metrics.statusCode());
		assertTrue(metrics.body().contains("relay_rooms "), "relay_rooms");
		assertTrue(metrics.body().contains("relay_viewers "), "relay_viewers");
		assertTrue(metrics.body().contains("jvm_memory_used_bytes"), "jvm_memory_used_bytes");
		assertEquals(200, get(managementPort, "/actuator/health").statusCode());
	}

	private HttpResponse<String> get(int port, String path) throws Exception {
		return client.send(HttpRequest.newBuilder(URI.create("http://localhost:" + port + path)).build(),
				HttpResponse.BodyHandlers.ofString());
	}

	private URI uri(String path) {
		return URI.create("ws://localhost:" + port + path + "?room=" + ROOM);
	}
}
