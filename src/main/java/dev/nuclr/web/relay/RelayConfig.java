package dev.nuclr.web.relay;

import java.util.List;

import org.springframework.beans.factory.annotation.Value;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.scheduling.annotation.EnableScheduling;
import org.springframework.web.socket.config.annotation.EnableWebSocket;
import org.springframework.web.socket.config.annotation.WebSocketConfigurer;
import org.springframework.web.socket.config.annotation.WebSocketHandlerRegistry;
import org.springframework.web.socket.server.standard.ServletServerContainerFactoryBean;

/**
 * Two endpoints: {@code /ws/desktop} for Commander, {@code /ws/viewer} for the page this
 * relay serves. Neither lets a page from another origin connect; Commander sends no
 * origin at all.
 *
 * <p>{@code relay.allowed-origins} names the page's origins, {@code https://relay.nuclr.dev}
 * in production. Left out, the relay works out its own from the request, which behind a
 * proxy is only right when the proxy says how it was reached ({@code X-Forwarded-Proto}).
 */
@Configuration
@EnableWebSocket
@EnableScheduling
class RelayConfig implements WebSocketConfigurer {

	/**
	 * How much of a text message Tomcat holds before handing it on. It sets aside this much
	 * for every open socket, so it is small; {@link Pieces} joins larger messages.
	 */
	static final int PIECE = 8 * 1024;

	private final Rooms rooms;
	private final RelayMetrics metrics;
	private final ClientAddress address;
	private final String[] origins;

	RelayConfig(Rooms rooms, RelayMetrics metrics, ClientAddress address,
			@Value("${relay.allowed-origins:}") List<String> origins) {
		this.rooms = rooms;
		this.metrics = metrics;
		this.address = address;
		this.origins = origins.stream().map(String::strip).filter(origin -> !origin.isEmpty()).toArray(String[]::new);
	}

	@Override
	public void registerWebSocketHandlers(WebSocketHandlerRegistry registry) {
		registry.addHandler(new DesktopHandler(rooms, metrics, address), "/ws/desktop").setAllowedOrigins(origins);
		registry.addHandler(new ViewerHandler(rooms, metrics, address), "/ws/viewer").setAllowedOrigins(origins);
	}

	@Bean
	ServletServerContainerFactoryBean webSocketContainer() {
		var container = new ServletServerContainerFactoryBean();
		container.setMaxTextMessageBufferSize(PIECE);
		container.setMaxSessionIdleTimeout(120_000L);
		return container;
	}
}
