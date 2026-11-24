package dev.nuclr.web.relay;

import java.net.URI;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.time.Duration;
import java.util.HashMap;
import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;
import java.util.regex.Pattern;

import org.springframework.scheduling.annotation.Scheduled;
import org.springframework.stereotype.Component;
import org.springframework.web.util.UriComponentsBuilder;

import io.micrometer.core.instrument.Gauge;
import io.micrometer.core.instrument.MeterRegistry;
import lombok.extern.slf4j.Slf4j;

/**
 * Every room the relay knows. A room's id is a long random string the desktop made; a
 * room with no one in it is forgotten after a while, its token with it.
 */
@Slf4j
@Component
class Rooms {

	/** As a desktop makes them: URL-safe base64 of at least 16 random bytes. */
	private static final Pattern ROOM_ID = Pattern.compile("[A-Za-z0-9_-]{22,64}");

	/**
	 * How many rooms the relay holds at once, so it cannot be filled up. An empty room is a
	 * few hundred bytes; the limit is far above the desktops one relay can keep connected.
	 */
	static final int MAX_ROOMS = 100_000;

	/**
	 * How many rooms one address ({@link ClientAddress#owner}) may hold at once. Making a room
	 * takes no secret, so without this one machine could take every room there is and keep
	 * new desktops out for a week. A desktop holds one room, and keeps it however often it
	 * reconnects, so this only bites a network with more desktops behind it than this.
	 */
	static final int MAX_ROOMS_PER_OWNER = 50;

	/**
	 * How long an empty room keeps its token. A room forgotten sooner costs nothing: its
	 * desktop claims it again on its next connect, as after a restart.
	 */
	static final Duration IDLE = Duration.ofDays(7);

	private final ConcurrentHashMap<String, Room> rooms = new ConcurrentHashMap<>();
	/** How many rooms each owner holds. Changed only together with {@link #rooms}, under this. */
	private final Map<String, Integer> held = new HashMap<>();
	private final RelayMetrics metrics;

	Rooms(RelayMetrics metrics, MeterRegistry registry) {
		this.metrics = metrics;
		Gauge.builder("relay.rooms", rooms, ConcurrentHashMap::size)
				.description("Rooms held, with or without anyone in them")
				.register(registry);
		Gauge.builder("relay.desktops", this, Rooms::desktops)
				.description("Desktops connected")
				.register(registry);
		Gauge.builder("relay.viewers", this, Rooms::viewers)
				.description("Phones and browsers connected")
				.register(registry);
	}

	/**
	 * The room a desktop asked for in its {@code room} query parameter, made if it is new.
	 *
	 * @param owner who is asking ({@link ClientAddress#owner}), charged with the room if it is new
	 * @return the room, or {@code null} when the id is not one, or the relay or the owner holds
	 *         as many rooms as it may
	 */
	Room claim(URI uri, String owner) {
		var id = id(uri);
		if (id == null) {
			return null;
		}
		var room = rooms.get(id);
		if (room != null) {
			return room;
		}
		// New rooms are rare, so they are made one at a time: the limits then hold exactly.
		synchronized (this) {
			room = rooms.get(id);
			if (room != null) {
				return room;
			}
			if (rooms.size() >= MAX_ROOMS) {
				log.warn("Turned a desktop away: the relay holds {} rooms", rooms.size());
				return null;
			}
			if (held.getOrDefault(owner, 0) >= MAX_ROOMS_PER_OWNER) {
				log.debug("Turned a desktop away: {} holds {} rooms", owner, MAX_ROOMS_PER_OWNER);
				return null;
			}
			room = new Room(id, owner, metrics);
			rooms.put(id, room);
			held.merge(owner, 1, Integer::sum);
			return room;
		}
	}

	/**
	 * The room a viewer asked for in its {@code room} query parameter. A viewer cannot make
	 * one: until its desktop has connected, it is turned away and tries again.
	 *
	 * @return the room, or {@code null} when there is none by that id
	 */
	Room find(URI uri) {
		var id = id(uri);
		return id == null ? null : rooms.get(id);
	}

	private static String id(URI uri) {
		if (uri == null) {
			return null;
		}
		var id = UriComponentsBuilder.fromUri(uri).build().getQueryParams().getFirst("room");
		return id != null && ROOM_ID.matcher(id).matches() ? id : null;
	}

	int size() {
		return rooms.size();
	}

	private int desktops() {
		int desktops = 0;
		for (var room : rooms.values()) {
			desktops += room.hasDesktop() ? 1 : 0;
		}
		return desktops;
	}

	private int viewers() {
		int viewers = 0;
		for (var room : rooms.values()) {
			viewers += room.viewerCount();
		}
		return viewers;
	}

	@Scheduled(fixedDelay = 3_600_000)
	synchronized void forgetIdle() {
		var cutoff = System.currentTimeMillis() - IDLE.toMillis();
		for (var room : rooms.values()) {
			if (room.idleSince(cutoff) && rooms.remove(room.id(), room)) {
				held.computeIfPresent(room.owner(), (owner, count) -> count > 1 ? count - 1 : null);
			}
		}
	}

	/** How full the relay is, every few minutes, so it is plain when it needs a bigger box. */
	@Scheduled(initialDelay = 60_000, fixedDelay = 300_000)
	void logStats() {
		var runtime = Runtime.getRuntime();
		log.info("Stats: rooms={} desktops={} viewers={} heapUsedMb={} heapMaxMb={}", rooms.size(), desktops(), viewers(),
				(runtime.totalMemory() - runtime.freeMemory()) >> 20, runtime.maxMemory() >> 20);
	}

	static byte[] hash(String token) {
		try {
			return MessageDigest.getInstance("SHA-256").digest(token.getBytes(StandardCharsets.UTF_8));
		} catch (NoSuchAlgorithmException e) {
			throw new IllegalStateException(e);
		}
	}
}
