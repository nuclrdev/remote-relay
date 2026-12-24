package dev.nuclr.web.relay;

import java.net.Inet6Address;
import java.net.InetAddress;

import org.springframework.beans.factory.annotation.Value;
import org.springframework.stereotype.Component;
import org.springframework.web.socket.WebSocketSession;

/**
 * Where a connection came from. Headers are believed only from someone who sets them:
 *
 * <ul>
 * <li>Cloudflare's {@code CF-Connecting-IP} and {@code CF-IPCountry}, only with
 * {@code relay.trust-cloudflare}, and then only on a connection that came from Cloudflare's
 * own addresses ({@link CloudflareRanges}). Someone who goes around Cloudflare, straight to the
 * relay or its load balancer, can send these headers too, and is not believed.</li>
 * <li>{@code X-Forwarded-For} is left to Tomcat ({@code server.forward-headers-strategy=native}),
 * which takes it only from a proxy on a private address, and then only the hop that proxy
 * added. So the socket's address is the client's, or the proxy's when it is not trusted.</li>
 * </ul>
 */
@Component
class ClientAddress {

	private final boolean trustCloudflare;

	ClientAddress(@Value("${relay.trust-cloudflare:false}") boolean trustCloudflare) {
		this.trustCloudflare = trustCloudflare;
	}

	/** The client's address, or {@code null} when not known. */
	String ip(WebSocketSession session) {
		if (fromCloudflare(session)) {
			var cloudflare = session.getHandshakeHeaders().getFirst("CF-Connecting-IP");
			if (cloudflare != null && !cloudflare.isBlank()) {
				return cloudflare.strip();
			}
		}
		var remote = session.getRemoteAddress();
		return remote == null || remote.getAddress() == null ? null : remote.getAddress().getHostAddress();
	}

	/** The client's country, two letters, when Cloudflare said; {@code XX} and {@code T1} (Tor) are kept as said. */
	String country(WebSocketSession session) {
		if (!fromCloudflare(session)) {
			return null;
		}
		var country = session.getHandshakeHeaders().getFirst("CF-IPCountry");
		return country == null || !country.strip().matches("[A-Za-z0-9]{2}") ? null : country.strip().toUpperCase();
	}

	/** Whether Cloudflare made the connection, so that its headers are its own. */
	private boolean fromCloudflare(WebSocketSession session) {
		var remote = session.getRemoteAddress();
		return trustCloudflare && remote != null && CloudflareRanges.contains(remote.getAddress());
	}

	/**
	 * Who an address belongs to, for counting what it holds: the address itself for IPv4,
	 * its /48 for IPv6, where one customer is handed a whole block.
	 */
	static String owner(String ip) {
		if (ip == null) {
			return "unknown";
		}
		try {
			// Only literals arrive here, so this never looks a name up.
			var address = InetAddress.ofLiteral(ip);
			if (address instanceof Inet6Address) {
				var bytes = address.getAddress();
				return String.format("%02x%02x:%02x%02x:%02x%02x::/48", bytes[0], bytes[1], bytes[2], bytes[3], bytes[4],
						bytes[5]);
			}
			return address.getHostAddress();
		} catch (IllegalArgumentException e) {
			return ip;
		}
	}
}
