/**
 * Fast synchronous content hash (cyrb53) with the text length as a prefix.
 * The hash identifies span content. It has no security function.
 */
export function hashContent(text: string): string {
	let h1 = 0xdeadbeef;
	let h2 = 0x41c6ce57;
	for (let i = 0; i < text.length; i++) {
		const ch = text.charCodeAt(i);
		h1 = Math.imul(h1 ^ ch, 2654435761);
		h2 = Math.imul(h2 ^ ch, 1597334677);
	}
	h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
	h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
	const value = 4294967296 * (2097151 & h2) + (h1 >>> 0);
	return `${text.length.toString(36)}.${value.toString(36)}`;
}

/** A span with only whitespace has no content to share. */
export function isEmptyContent(text: string): boolean {
	return text.trim().length === 0;
}
