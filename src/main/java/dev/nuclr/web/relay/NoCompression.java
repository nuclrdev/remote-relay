package dev.nuclr.web.relay;

import java.io.IOException;
import java.util.Collections;
import java.util.Enumeration;

import org.springframework.stereotype.Component;
import org.springframework.web.filter.OncePerRequestFilter;

import jakarta.servlet.FilterChain;
import jakarta.servlet.ServletException;
import jakarta.servlet.http.HttpServletRequest;
import jakarta.servlet.http.HttpServletRequestWrapper;
import jakarta.servlet.http.HttpServletResponse;

/**
 * Turns down {@code permessage-deflate}, which every browser asks for. Tomcat would give each
 * such socket its own deflater and inflater, some 300 KB of native memory, to squeeze
 * ciphertext that does not compress: only the base64 around it does.
 *
 * <p>Tomcat agrees to the extension whenever the handshake asks for it, whatever Spring
 * offers, so the request simply stops asking.
 */
@Component
class NoCompression extends OncePerRequestFilter {

	private static final String EXTENSIONS = "Sec-WebSocket-Extensions";

	@Override
	protected boolean shouldNotFilter(HttpServletRequest request) {
		return !request.getRequestURI().startsWith("/ws/") || request.getHeader(EXTENSIONS) == null;
	}

	@Override
	protected void doFilterInternal(HttpServletRequest request, HttpServletResponse response, FilterChain chain)
			throws ServletException, IOException {
		chain.doFilter(new HttpServletRequestWrapper(request) {

			@Override
			public String getHeader(String name) {
				return EXTENSIONS.equalsIgnoreCase(name) ? null : super.getHeader(name);
			}

			@Override
			public Enumeration<String> getHeaders(String name) {
				return EXTENSIONS.equalsIgnoreCase(name) ? Collections.emptyEnumeration() : super.getHeaders(name);
			}

			@Override
			public Enumeration<String> getHeaderNames() {
				var names = Collections.list(super.getHeaderNames());
				names.removeIf(EXTENSIONS::equalsIgnoreCase);
				return Collections.enumeration(names);
			}
		}, response);
	}
}
