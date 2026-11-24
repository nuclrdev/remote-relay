package dev.nuclr.web.relay;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;

import org.junit.jupiter.api.Test;
import org.springframework.boot.test.context.SpringBootTest;

/** What the desktop is told about where a viewer is, when the viewer makes up headers. */
@SpringBootTest(webEnvironment = SpringBootTest.WebEnvironment.RANDOM_PORT)
class ClientAddressTests extends ViewerProbe {

	@Test
	void ownersAreAddressesAndIpv6Blocks() {
		assertEquals("203.0.113.7", ClientAddress.owner("203.0.113.7"));
		assertEquals("2001:0db8:0012::/48", ClientAddress.owner("2001:db8:12:34::1"));
		assertEquals(ClientAddress.owner("2001:db8:12:ffff::9"), ClientAddress.owner("2001:db8:12:1::1"));
		assertEquals("unknown", ClientAddress.owner(null));
	}

	@Test
	void cloudflaresHeadersAreIgnored() throws Exception {
		var joined = join("OwnRoomOwnRoomOwnRoomOwn1234", "CF-Connecting-IP", "7.7.7.7", "CF-IPCountry", "KP");
		assertEquals("127.0.0.1", joined.path("ip").asString());
		assertFalse(joined.has("country"));
	}

	@Test
	void onlyTheHopTheProxyAddedCounts() throws Exception {
		// The test connects from loopback, which Tomcat takes for a proxy; the made-up hop before it is not believed.
		var joined = join("HopRoomHopRoomHopRoomHop1234", "X-Forwarded-For", "6.6.6.6, 5.5.5.5");
		assertEquals("5.5.5.5", joined.path("ip").asString());
	}
}
