package dev.nuclr.web.relay;

import static org.junit.jupiter.api.Assertions.assertNotNull;
import static org.junit.jupiter.api.Assertions.assertNull;
import static org.junit.jupiter.api.Assertions.assertSame;

import java.net.URI;

import org.junit.jupiter.api.Test;

import io.micrometer.core.instrument.simple.SimpleMeterRegistry;

class RoomsTests {

	private final SimpleMeterRegistry registry = new SimpleMeterRegistry();
	private final Rooms rooms = new Rooms(new RelayMetrics(registry), registry);

	@Test
	void oneOwnerCannotTakeEveryRoom() {
		for (int i = 0; i < Rooms.MAX_ROOMS_PER_OWNER; i++) {
			assertNotNull(rooms.claim(uri(i), "203.0.113.7"));
		}
		assertNull(rooms.claim(uri(Rooms.MAX_ROOMS_PER_OWNER), "203.0.113.7"));
		// Rooms it already holds stay its own, from anywhere.
		assertSame(rooms.find(uri(0)), rooms.claim(uri(0), "203.0.113.7"));
		assertSame(rooms.find(uri(1)), rooms.claim(uri(1), "198.51.100.1"));
		// Someone else still gets in.
		assertNotNull(rooms.claim(uri(Rooms.MAX_ROOMS_PER_OWNER), "198.51.100.1"));
	}

	private static URI uri(int n) {
		return URI.create("ws://localhost/ws/desktop?room=OwnerRoomOwnerRoom" + String.format("%06d", n));
	}
}
