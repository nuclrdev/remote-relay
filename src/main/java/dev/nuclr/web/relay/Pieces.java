package dev.nuclr.web.relay;

import org.springframework.web.socket.TextMessage;

/**
 * One connection's text message, put back together from the pieces Tomcat hands over.
 *
 * <p>Tomcat keeps a buffer as large as the biggest message allowed for every open socket,
 * whether or not one ever comes. So the relay lets it pass messages on in small pieces
 * ({@link RelayConfig#PIECE}) and joins them here, holding memory only while a large message
 * is actually arriving.
 */
final class Pieces {

	private final int limit;
	private StringBuilder text;
	private boolean tooLong;

	/** @param limit the most characters a whole message may have */
	Pieces(int limit) {
		this.limit = limit;
	}

	/**
	 * @return the whole message once its last piece is in; {@code null} until then, and for a
	 *         message longer than the limit
	 */
	String add(TextMessage piece) {
		var payload = piece.getPayload();
		if (text == null && !tooLong && piece.isLast()) {
			return payload.length() > limit ? null : payload;
		}
		if (!tooLong) {
			var length = (text == null ? 0 : text.length()) + payload.length();
			if (length > limit) {
				tooLong = true;
				text = null;
			} else {
				if (text == null) {
					text = new StringBuilder(Math.max(2 * payload.length(), 64 * 1024));
				}
				text.append(payload);
			}
		}
		if (!piece.isLast()) {
			return null;
		}
		var whole = tooLong ? null : text.toString();
		text = null;
		tooLong = false;
		return whole;
	}
}
