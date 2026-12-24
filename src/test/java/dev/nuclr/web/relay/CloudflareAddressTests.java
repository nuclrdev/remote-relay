package dev.nuclr.web.relay;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;

import org.junit.jupiter.api.Test;
import org.springframework.boot.test.context.SpringBootTest;

/**
 * With {@code relay.trust-cloudflare}, the desktop is told what Cloudflare said, but not what
 * someone going around Cloudflare made up. The test connects from loopback, as a load balancer
 * would from a private address; the last {@code X-Forwarded-For} hop is who connected to it.
 */
@SpringBootTest(webEnvironment = SpringBootTest.WebEnvironment.RANDOM_PORT, properties = "relay.trust-cloudflare=true")
class CloudflareAddressTests extends ViewerProbe {

	@Test
	void cloudflaresWordIsTaken() throws Exception {
		var joined = join("CfRoomCfRoomCfRoomCfRoom1234", "X-Forwarded-For", "7.7.7.7", "X-Forwarded-For",
				"162.158.110.156", "CF-Connecting-IP", "7.7.7.7", "CF-IPCountry", "kp");
		assertEquals("7.7.7.7", joined.path("ip").asString());
		assertEquals("KP", joined.path("country").asString());
	}

	@Test
	void cloudflareOverIpv6IsTaken() throws Exception {
		var joined = join("V6RoomV6RoomV6RoomV6Room1234", "X-Forwarded-For", "2606:4700::1", "CF-Connecting-IP",
				"2001:db8::7", "CF-IPCountry", "DE");
		assertEquals("2001:db8::7", joined.path("ip").asString());
		assertEquals("DE", joined.path("country").asString());
	}

	@Test
	void someoneGoingAroundCloudflareIsNotBelieved() throws Exception {
		var joined = join("ByRoomByRoomByRoomByRoom1234", "X-Forwarded-For", "5.5.5.5", "CF-Connecting-IP", "7.7.7.7",
				"CF-IPCountry", "KP");
		assertEquals("5.5.5.5", joined.path("ip").asString());
		assertFalse(joined.has("country"));
	}

	@Test
	void aMadeUpCloudflareHopIsNotBelieved() throws Exception {
		var joined = join("FkRoomFkRoomFkRoomFkRoom1234", "X-Forwarded-For", "104.16.0.1", "X-Forwarded-For",
				"5.5.5.5", "CF-Connecting-IP", "7.7.7.7", "CF-IPCountry", "KP");
		assertEquals("5.5.5.5", joined.path("ip").asString());
		assertFalse(joined.has("country"));
	}

	@Test
	void headersWithNoHopAreNotBelieved() throws Exception {
		var joined = join("NoRoomNoRoomNoRoomNoRoom1234", "CF-Connecting-IP", "7.7.7.7", "CF-IPCountry", "KP");
		assertEquals("127.0.0.1", joined.path("ip").asString());
		assertFalse(joined.has("country"));
	}
}
