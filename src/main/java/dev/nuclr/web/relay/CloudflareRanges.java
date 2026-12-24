package dev.nuclr.web.relay;

import java.net.InetAddress;
import java.util.List;

/**
 * The addresses Cloudflare connects from, as published at https://www.cloudflare.com/ips-v4/ and
 * /ips-v6/. Keep them in step when Cloudflare announces a change: a visitor who comes through
 * a range missing here is taken for the Cloudflare server they came through.
 */
final class CloudflareRanges {

	private static final List<Range> RANGES = List.of(
			Range.parse("173.245.48.0/20"),
			Range.parse("103.21.244.0/22"),
			Range.parse("103.22.200.0/22"),
			Range.parse("103.31.4.0/22"),
			Range.parse("141.101.64.0/18"),
			Range.parse("108.162.192.0/18"),
			Range.parse("190.93.240.0/20"),
			Range.parse("188.114.96.0/20"),
			Range.parse("197.234.240.0/22"),
			Range.parse("198.41.128.0/17"),
			Range.parse("162.158.0.0/15"),
			Range.parse("104.16.0.0/13"),
			Range.parse("104.24.0.0/14"),
			Range.parse("172.64.0.0/13"),
			Range.parse("131.0.72.0/22"),
			Range.parse("2400:cb00::/32"),
			Range.parse("2606:4700::/32"),
			Range.parse("2803:f800::/32"),
			Range.parse("2405:b500::/32"),
			Range.parse("2405:8100::/32"),
			Range.parse("2a06:98c0::/29"),
			Range.parse("2c0f:f248::/32"));

	private CloudflareRanges() {
	}

	static boolean contains(InetAddress address) {
		return address != null && RANGES.stream().anyMatch(range -> range.contains(address.getAddress()));
	}

	private record Range(byte[] network, int prefix) {

		static Range parse(String cidr) {
			var slash = cidr.indexOf('/');
			return new Range(InetAddress.ofLiteral(cidr.substring(0, slash)).getAddress(),
					Integer.parseInt(cidr.substring(slash + 1)));
		}

		boolean contains(byte[] address) {
			if (address.length != network.length) {
				return false;
			}
			for (int bit = 0; bit < prefix; bit++) {
				var mask = 0x80 >> (bit % 8);
				if ((address[bit / 8] & mask) != (network[bit / 8] & mask)) {
					return false;
				}
			}
			return true;
		}
	}
}
