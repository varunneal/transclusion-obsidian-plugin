import { hashContent, isEmptyContent } from './hash';
import type { SpanId } from './ids';
import { parseSpans, type ParsedSpan } from './parser';

/** A replacement of `[from, to)` with `insert`, in the coordinates of the input text. */
export interface TextChange {
	from: number;
	to: number;
	insert: string;
}

/** What to do with one occurrence: keep it, give it new content, or remove it. */
export type Resolution = null | { content: string } | 'delete';

/** Any text that can return a part of itself. A string and an editor document both fit. */
export interface TextSource {
	slice(from: number, to: number): string;
}

export type Resolver = (id: SpanId, content: string, hash: string, empty: boolean) => Resolution;

/** Shrinks a replacement to the part that differs. Keeps cursors in the unchanged part stable. */
export function minimalChange(from: number, oldText: string, newText: string): TextChange | null {
	if (oldText === newText) return null;
	const limit = Math.min(oldText.length, newText.length);
	let prefix = 0;
	while (prefix < limit && oldText.charCodeAt(prefix) === newText.charCodeAt(prefix)) prefix++;
	let suffix = 0;
	while (
		suffix < limit - prefix &&
		oldText.charCodeAt(oldText.length - 1 - suffix) === newText.charCodeAt(newText.length - 1 - suffix)
	) {
		suffix++;
	}
	return {
		from: from + prefix,
		to: from + oldText.length - suffix,
		insert: newText.slice(prefix, newText.length - suffix),
	};
}

/** The range to delete to remove an occurrence, markers and content together. */
export function removalRange(text: TextSource, span: ParsedSpan): { from: number; to: number } {
	if (!span.block) return { from: span.openFrom, to: span.closeTo };
	if (text.slice(span.closeTo, span.closeTo + 1) === "\n") return { from: span.openFrom, to: span.closeTo + 1 };
	if (span.openFrom > 0) return { from: span.openFrom - 1, to: span.closeTo };
	return { from: span.openFrom, to: span.closeTo };
}

/** The changes that remove the two markers of an occurrence and keep its content. */
export function unlinkChanges(span: ParsedSpan): TextChange[] {
	if (span.block) {
		return [
			{ from: span.openFrom, to: span.openTo + 1, insert: '' },
			{ from: span.closeFrom - 1, to: span.closeTo, insert: '' },
		];
	}
	return [
		{ from: span.openFrom, to: span.openTo, insert: '' },
		{ from: span.closeFrom, to: span.closeTo, insert: '' },
	];
}

/**
 * Makes one pass over the spans of a text, outermost span first.
 * When the resolver changes a span, the pass does not look at the spans inside it.
 * The changes do not overlap and are in ascending order.
 */
export function planChanges(text: TextSource, spans: readonly ParsedSpan[], resolve: Resolver): TextChange[] {
	const changes: TextChange[] = [];
	let skipUntil = -1;
	for (const span of spans) {
		if (span.openFrom < skipUntil) continue;
		const content = text.slice(span.openTo, span.closeFrom);
		const resolution = resolve(span.id, content, hashContent(content), isEmptyContent(content));
		if (resolution === null) continue;
		if (resolution === 'delete') {
			const range = removalRange(text, span);
			changes.push({ from: range.from, to: range.to, insert: '' });
			skipUntil = Math.max(span.closeTo, range.to);
			continue;
		}
		const change = minimalChange(span.openTo, content, resolution.content);
		if (change) {
			changes.push(change);
			skipUntil = span.closeTo;
		}
	}
	return changes;
}

export function applyChanges(text: string, changes: readonly TextChange[]): string {
	let result = '';
	let cursor = 0;
	for (const change of changes) {
		result += text.slice(cursor, change.from) + change.insert;
		cursor = change.to;
	}
	return result + text.slice(cursor);
}

/**
 * Rewrites a full text until the resolver asks for no more changes.
 * A second pass is necessary when new content contains spans that also need an update.
 */
export function rewriteText(text: string, resolve: Resolver, maxPasses = 8): string {
	let current = text;
	for (let pass = 0; pass < maxPasses; pass++) {
		const changes = planChanges(current, parseSpans(current).spans, resolve);
		if (changes.length === 0) break;
		current = applyChanges(current, changes);
	}
	return current;
}
