package dev.nuclr.web.relay;

import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertTrue;

import java.net.InetAddress;

import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.ValueSource;

class CloudflareRangesTests {

	@ParameterizedTest
	@ValueSource(strings = { "104.16.0.0", "104.27.255.255", "162.158.110.156", "172.71.144.122", "131.0.75.255",
			"2606:4700::1", "2a06:98c7:ffff::1" })
	void cloudflaresOwn(String ip) {
		assertTrue(CloudflareRanges.contains(InetAddress.ofLiteral(ip)));
	}

	@ParameterizedTest
	@ValueSource(strings = { "104.15.255.255", "104.28.0.0", "162.160.0.0", "172.72.0.0", "131.0.76.0", "127.0.0.1",
			"10.0.0.8", "2606:4701::1", "2a06:98c8::1", "::1" })
	void anyoneElses(String ip) {
		assertFalse(CloudflareRanges.contains(InetAddress.ofLiteral(ip)));
	}

	@Test
	void noAddress() {
		assertFalse(CloudflareRanges.contains(null));
	}
}
