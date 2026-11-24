package dev.nuclr.web.relay;

import org.springframework.stereotype.Component;

import io.micrometer.core.instrument.Counter;
import io.micrometer.core.instrument.MeterRegistry;

/**
 * What the relay counts for Prometheus, beside how many rooms and sockets it holds
 * ({@link Rooms}). Never a room id or an address: the tags are a short fixed list.
 */
@Component
class RelayMetrics {

	enum Role {
		DESKTOP, VIEWER
	}

	/** How a connection ended up: let in, or turned away and why. */
	enum Outcome {
		ACCEPTED, NO_ROOM, WRONG_TOKEN, ROOM_FULL
	}

	private final MeterRegistry registry;
	private final Counter fromDesktop;
	private final Counter fromViewer;
	private final Counter fromDesktopChars;
	private final Counter fromViewerChars;
	private final Counter dropped;

	RelayMetrics(MeterRegistry registry) {
		this.registry = registry;
		fromDesktop = messages("desktop");
		fromViewer = messages("viewer");
		fromDesktopChars = characters("desktop");
		fromViewerChars = characters("viewer");
		dropped = Counter.builder("relay.sockets.dropped")
				.description("Sockets closed because a message could not be passed on to them in time")
				.register(registry);
		// Every pair from the start, at zero, so a rate covers the first connection too.
		for (var role : Role.values()) {
			for (var outcome : Outcome.values()) {
				connections(role, outcome);
			}
		}
	}

	void connection(Role role, Outcome outcome) {
		connections(role, outcome).increment();
	}

	private Counter connections(Role role, Outcome outcome) {
		return Counter.builder("relay.connections")
				.description("WebSocket connections opened, by who connected and whether they got in")
				.tag("role", role.name().toLowerCase())
				.tag("outcome", outcome.name().toLowerCase())
				.register(registry);
	}

	void fromDesktop(int characters) {
		fromDesktop.increment();
		fromDesktopChars.increment(characters);
	}

	void fromViewer(int characters) {
		fromViewer.increment();
		fromViewerChars.increment(characters);
	}

	void dropped() {
		dropped.increment();
	}

	private Counter messages(String from) {
		return Counter.builder("relay.messages")
				.description("Messages passed on, by who sent them")
				.tag("from", from)
				.register(registry);
	}

	private Counter characters(String from) {
		return Counter.builder("relay.message.characters")
				.description("Characters of the messages passed on, by who sent them")
				.tag("from", from)
				.register(registry);
	}
}
