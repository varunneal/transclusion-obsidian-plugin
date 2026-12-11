import { markerRegex, type SpanId } from './ids';

/** One occurrence of a span in a text. All offsets are UTF-16 positions. */
export interface ParsedSpan {
	id: SpanId;
	openFrom: number;
	openTo: number;
	closeFrom: number;
	closeTo: number;
	/** Nesting depth. A top-level span has depth 0. */
	depth: number;
	/** Index of the enclosing span in the result array, or -1. */
	parent: number;
	/** True when each marker is alone on its line and the content has its own lines. */
	block: boolean;
}

export type IssueKind = 'orphan-open' | 'orphan-close' | 'self-nested' | 'crossing';

/** A marker that the parser found but could not pair. The marker stays inert text. */
export interface ParseIssue {
	kind: IssueKind;
	id: SpanId;
	from: number;
	to: number;
}

export interface ParseResult {
	/** Valid spans in document order of their opening marker. */
	spans: ParsedSpan[];
	issues: ParseIssue[];
	/** Number of marker-shaped texts, including those inside code. */
	candidates: number;
}

const EMPTY: ParseResult = { spans: [], issues: [], candidates: 0 };

interface Marker {
	id: SpanId;
	closing: boolean;
	from: number;
	to: number;
}

const FENCE_OPEN = /^[ \t>]*(?:(?:[-*+]|\d{1,9}[.)])[ \t]+)?[ \t>]*(`{3,}|~{3,})(.*)$/;
const FENCE_CLOSE = /^[ \t>]*(`{3,}|~{3,})[ \t]*$/;
const BLANK = /^[ \t>]*$/;

/**
 * Finds the ranges that Markdown reads as code: fenced blocks and inline code.
 * The ranges come back sorted and do not overlap.
 */
export function computeCodeRanges(text: string): Array<[number, number]> {
	const ranges: Array<[number, number]> = [];
	const length = text.length;
	let pos = 0;
	let fenceChar = '';
	let fenceLength = 0;
	let fenceStart = -1;
	let paragraphStart = -1;

	const flushParagraph = (end: number) => {
		if (paragraphStart >= 0) {
			scanInlineCode(text, paragraphStart, end, ranges);
			paragraphStart = -1;
		}
	};

	while (pos <= length) {
		let eol = text.indexOf('\n', pos);
		if (eol === -1) eol = length;
		const line = text.slice(pos, eol);

		if (fenceStart >= 0) {
			const close = FENCE_CLOSE.exec(line);
			const run = close?.[1];
			if (run && run[0] === fenceChar && run.length >= fenceLength) {
				ranges.push([fenceStart, eol]);
				fenceStart = -1;
			}
		} else {
			const open = FENCE_OPEN.exec(line);
			const run = open?.[1];
			const info = open?.[2] ?? '';
			if (run && !(run[0] === '`' && info.includes('`'))) {
				flushParagraph(pos);
				fenceChar = run[0] ?? '`';
				fenceLength = run.length;
				fenceStart = pos;
			} else if (BLANK.test(line)) {
				flushParagraph(pos);
			} else if (paragraphStart < 0) {
				paragraphStart = pos;
			}
		}
		pos = eol + 1;
	}

	if (fenceStart >= 0) ranges.push([fenceStart, length]);
	else flushParagraph(length);
	return ranges;
}

function scanInlineCode(text: string, from: number, to: number, out: Array<[number, number]>): void {
	const BACKTICK = 96;
	const BACKSLASH = 92;
	let i = from;
	while (i < to) {
		const code = text.charCodeAt(i);
		if (code === BACKSLASH) {
			i += 2;
			continue;
		}
		if (code !== BACKTICK) {
			i++;
			continue;
		}
		let runEnd = i;
		while (runEnd < to && text.charCodeAt(runEnd) === BACKTICK) runEnd++;
		const runLength = runEnd - i;
		let search = runEnd;
		let close = -1;
		while (search < to) {
			if (text.charCodeAt(search) !== BACKTICK) {
				search++;
				continue;
			}
			let end = search;
			while (end < to && text.charCodeAt(end) === BACKTICK) end++;
			if (end - search === runLength) {
				close = search;
				break;
			}
			search = end;
		}
		if (close === -1) {
			i = runEnd;
			continue;
		}
		out.push([i, close + runLength]);
		i = close + runLength;
	}
}

function findMarkers(text: string): Marker[] {
	const markers: Marker[] = [];
	const regex = markerRegex();
	let match: RegExpExecArray | null;
	while ((match = regex.exec(text)) !== null) {
		markers.push({
			id: match[2] ?? '',
			closing: match[1] === '/',
			from: match.index,
			to: match.index + match[0].length,
		});
	}
	return markers;
}

function dropMarkersInCode(markers: Marker[], code: Array<[number, number]>): Marker[] {
	if (code.length === 0) return markers;
	const live: Marker[] = [];
	let c = 0;
	for (const marker of markers) {
		while (c < code.length && (code[c]?.[1] ?? 0) <= marker.from) c++;
		const range = code[c];
		if (range && range[0] <= marker.from && marker.from < range[1]) continue;
		live.push(marker);
	}
	return live;
}

function isBlockForm(text: string, open: Marker, close: Marker): boolean {
	const NEWLINE = 10;
	const openAtLineStart = open.from === 0 || text.charCodeAt(open.from - 1) === NEWLINE;
	const openEndsLine = text.charCodeAt(open.to) === NEWLINE;
	const closeAtLineStart = text.charCodeAt(close.from - 1) === NEWLINE;
	const closeEndsLine = close.to === text.length || text.charCodeAt(close.to) === NEWLINE;
	const separateNewlines = close.from - 1 > open.to;
	return openAtLineStart && openEndsLine && closeAtLineStart && closeEndsLine && separateNewlines;
}

/**
 * Parses the span markers in a Markdown text.
 *
 * Rules:
 * - A marker inside inline code or a fenced code block is not a marker.
 * - Spans can nest. A span cannot contain a span with the same identifier.
 * - A marker without a correct partner is reported as an issue and stays inert.
 */
export function parseSpans(text: string): ParseResult {
	if (!text.includes('tx:')) return EMPTY;
	const candidates = findMarkers(text);
	if (candidates.length === 0) return EMPTY;
	const markers = dropMarkersInCode(candidates, computeCodeRanges(text));

	const spans: ParsedSpan[] = [];
	const issues: ParseIssue[] = [];
	const stack: Marker[] = [];

	for (const marker of markers) {
		if (!marker.closing) {
			if (stack.some((open) => open.id === marker.id)) {
				issues.push({ kind: 'self-nested', id: marker.id, from: marker.from, to: marker.to });
				continue;
			}
			stack.push(marker);
			continue;
		}
		let index = -1;
		for (let i = stack.length - 1; i >= 0; i--) {
			if (stack[i]?.id === marker.id) {
				index = i;
				break;
			}
		}
		if (index === -1) {
			issues.push({ kind: 'orphan-close', id: marker.id, from: marker.from, to: marker.to });
			continue;
		}
		for (let i = stack.length - 1; i > index; i--) {
			const crossed = stack[i];
			if (crossed) issues.push({ kind: 'crossing', id: crossed.id, from: crossed.from, to: crossed.to });
		}
		const open = stack[index];
		stack.length = index;
		if (!open) continue;
		spans.push({
			id: marker.id,
			openFrom: open.from,
			openTo: open.to,
			closeFrom: marker.from,
			closeTo: marker.to,
			depth: 0,
			parent: -1,
			block: isBlockForm(text, open, marker),
		});
	}
	for (const open of stack) {
		issues.push({ kind: 'orphan-open', id: open.id, from: open.from, to: open.to });
	}

	spans.sort((a, b) => a.openFrom - b.openFrom);
	issues.sort((a, b) => a.from - b.from);
	const enclosing: number[] = [];
	spans.forEach((span, index) => {
		while (enclosing.length > 0) {
			const top = spans[enclosing[enclosing.length - 1] ?? -1];
			if (top && top.closeTo > span.openFrom) break;
			enclosing.pop();
		}
		span.depth = enclosing.length;
		span.parent = enclosing.length > 0 ? (enclosing[enclosing.length - 1] ?? -1) : -1;
		enclosing.push(index);
	});

	return { spans, issues, candidates: candidates.length };
}

/** The shared text of a span: everything between its two markers. */
export function spanContent(text: string, span: ParsedSpan): string {
	return text.slice(span.openTo, span.closeFrom);
}

/** Identifiers of all spans nested at any depth inside a span content. */
export function nestedIds(content: string): Set<SpanId> {
	const ids = new Set<SpanId>();
	for (const span of parseSpans(content).spans) ids.add(span.id);
	return ids;
}
