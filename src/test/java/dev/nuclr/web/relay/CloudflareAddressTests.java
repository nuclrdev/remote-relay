package dev.nuclr.web.relay;

import static org.junit.jupiter.api.Assertions.assertEquals;

import org.junit.jupiter.api.Test;
import org.springframework.boot.test.context.SpringBootTest;

/** With {@code relay.trust-cloudflare}, the desktop is told what Cloudflare said. */
@SpringBootTest(webEnvironment = SpringBootTest.WebEnvironment.RANDOM_PORT, properties = "relay.trust-cloudflare=true")
class CloudflareAddressTests extends ViewerProbe {

	@Test
	void cloudflaresWordIsTaken() throws Exception {
		var joined = join("CfRoomCfRoomCfRoomCfRoom1234", "CF-Connecting-IP", "7.7.7.7", "CF-IPCountry", "kp");
		assertEquals("7.7.7.7", joined.path("ip").asString());
		assertEquals("KP", joined.path("country").asString());
	}
}
