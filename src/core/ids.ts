/** Span identifiers, marker syntax, and the clipboard reference format. */

export type SpanId = string;

const ID = '[0-9A-Za-z]{6,8}';

/**
 * Longest text that can be one marker: `<!-- /tx:12345678 -->`.
 * The editor uses this bound to search for new markers near an edit.
 */
export const MAX_MARKER_LENGTH = 21;

/** Returns a new global regex that matches an opening or a closing marker. */
export function markerRegex(): RegExp {
	return new RegExp(`<!--[ \\t]?(/?)tx:(${ID})[ \\t]?-->`, 'g');
}

export function openMarker(id: SpanId): string {
	return `<!-- tx:${id} -->`;
}

export function closeMarker(id: SpanId): string {
	return `<!-- /tx:${id} -->`;
}

const ALPHABET = '0123456789abcdefghijklmnopqrstuvwxyz';

/** Makes a 6-character base36 identifier that `isTaken` does not reject. */
export function generateId(isTaken: (id: SpanId) => boolean = () => false): SpanId {
	for (;;) {
		const bytes = new Uint8Array(6);
		crypto.getRandomValues(bytes);
		let id = '';
		for (const byte of bytes) id += ALPHABET[byte % 36];
		if (!isTaken(id)) return id;
	}
}

/** The text that the plugin puts on the clipboard for a span. */
export function formatRef(id: SpanId): string {
	return `tx:${id}`;
}

const REF_RE = new RegExp(`^(?:<!--\\s*)?/?tx:(${ID})(?:\\s*-->)?$`);

/** Reads a span reference. Accepts `tx:id` and a full marker. */
export function parseRef(text: string | null | undefined): SpanId | null {
	if (!text) return null;
	const match = REF_RE.exec(text.trim());
	return match ? (match[1] ?? null) : null;
}
