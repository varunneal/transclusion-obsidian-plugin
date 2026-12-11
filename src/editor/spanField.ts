import { StateField, type EditorState, type Text, type Transaction } from '@codemirror/state';
import { MAX_MARKER_LENGTH, markerRegex } from '../core/ids';
import { parseSpans, type ParseIssue, type ParsedSpan } from '../core/parser';

/** A span in an editor document, with a flag for a span that has no text. */
export interface EditorSpan extends ParsedSpan {
	empty: boolean;
}

export interface SpanState {
	spans: readonly EditorSpan[];
	issues: readonly ParseIssue[];
	/** Number of marker-shaped texts in the document, including inert ones. */
	candidates: number;
	/** Goes up by one each time the document is parsed again. */
	version: number;
}

const NO_SPANS: SpanState = { spans: [], issues: [], candidates: 0, version: 0 };

/** True when `[from, to)` has only whitespace. Stops at the first other character. */
export function isEmptyRange(doc: Text, from: number, to: number): boolean {
	const STEP = 256;
	for (let pos = from; pos < to; pos += STEP) {
		if (doc.sliceString(pos, Math.min(to, pos + STEP)).trim().length > 0) return false;
	}
	return true;
}

function parseDoc(doc: Text, version: number): SpanState {
	const text = doc.toString();
	const result = parseSpans(text);
	if (result.candidates === 0) return version === 0 ? NO_SPANS : { ...NO_SPANS, version };
	return {
		spans: result.spans.map((span) => ({ ...span, empty: isEmptyRange(doc, span.openTo, span.closeFrom) })),
		issues: result.issues,
		candidates: result.candidates,
		version,
	};
}

/**
 * True when a marker-shaped text overlaps `[from, to)`.
 * For an empty range, true when the position is inside a marker-shaped text.
 */
function touchesMarkerText(doc: Text, from: number, to: number): boolean {
	const margin = MAX_MARKER_LENGTH - 1;
	const start = Math.max(0, from - margin);
	const window = doc.sliceString(start, Math.min(doc.length, to + margin));
	if (!window.includes('tx:')) return false;
	const regex = markerRegex();
	let match: RegExpExecArray | null;
	while ((match = regex.exec(window)) !== null) {
		const markerFrom = start + match.index;
		const markerTo = markerFrom + match[0].length;
		if (from === to ? markerFrom < from && from < markerTo : markerFrom < to && from < markerTo) return true;
	}
	return false;
}

const STRUCTURAL = /[`~\n]/;
const CODE_CHARS = /[`~]/;
const BLANK_LINE = /^[ \t>]*$/;

/**
 * Decides if an edit can change which markers are live.
 * Plain typing cannot, and then the field only moves the known positions.
 */
function needsParse(value: SpanState, tr: Transaction): boolean {
	const oldDoc = tr.startState.doc;
	const newDoc = tr.newDoc;
	let parse = false;
	tr.changes.iterChanges((fromA, toA, fromB, toB, inserted) => {
		if (parse) return;
		if (touchesMarkerText(newDoc, fromB, toB) || touchesMarkerText(oldDoc, fromA, toA)) {
			parse = true;
			return;
		}
		if (value.candidates === 0) return;
		// Code can hide a marker. These edits can change what Markdown reads as code.
		if (STRUCTURAL.test(inserted.toString()) || (toA > fromA && STRUCTURAL.test(oldDoc.sliceString(fromA, toA)))) {
			parse = true;
			return;
		}
		const before = oldDoc.lineAt(fromA).text;
		const after = newDoc.lineAt(fromB).text;
		if (CODE_CHARS.test(before) || CODE_CHARS.test(after) || BLANK_LINE.test(before) || BLANK_LINE.test(after)) {
			parse = true;
		}
	});
	return parse;
}

function isBlock(doc: Text, span: ParsedSpan): boolean {
	const char = (pos: number) => (pos >= 0 && pos < doc.length ? doc.sliceString(pos, pos + 1) : '');
	return (
		(span.openFrom === 0 || char(span.openFrom - 1) === '\n') &&
		char(span.openTo) === '\n' &&
		char(span.closeFrom - 1) === '\n' &&
		(span.closeTo === doc.length || char(span.closeTo) === '\n') &&
		span.closeFrom - 1 > span.openTo
	);
}

function mapState(value: SpanState, tr: Transaction): SpanState {
	if (value.spans.length === 0 && value.issues.length === 0) return value;
	const changes = tr.changes;
	const doc = tr.newDoc;
	const spans = value.spans.map((span) => {
		const mapped: EditorSpan = {
			...span,
			openFrom: changes.mapPos(span.openFrom, 1),
			openTo: changes.mapPos(span.openTo, -1),
			closeFrom: changes.mapPos(span.closeFrom, 1),
			closeTo: changes.mapPos(span.closeTo, -1),
		};
		if (changes.touchesRange(span.openFrom, span.closeTo)) {
			mapped.empty = isEmptyRange(doc, mapped.openTo, mapped.closeFrom);
			if (changes.touchesRange(span.openFrom, span.openTo) || changes.touchesRange(span.closeFrom, span.closeTo)) {
				mapped.block = isBlock(doc, mapped);
			}
		}
		return mapped;
	});
	const issues = value.issues.map((issue) => ({
		...issue,
		from: changes.mapPos(issue.from, 1),
		to: changes.mapPos(issue.to, -1),
	}));
	return { spans, issues, candidates: value.candidates, version: value.version };
}

/**
 * The spans of the editor document.
 * The field parses the document when an edit can change the marker structure.
 * For all other edits it maps the positions, which costs almost nothing.
 */
export const spanField = StateField.define<SpanState>({
	create: (state) => parseDoc(state.doc, 0),
	update(value, tr) {
		if (!tr.docChanged) return value;
		if (needsParse(value, tr)) return parseDoc(tr.newDoc, value.version + 1);
		return mapState(value, tr);
	},
});

/** The spans that contain `pos`, outermost first. Both content edges count as inside. */
export function spansAt(state: EditorState, pos: number): EditorSpan[] {
	const value = state.field(spanField, false);
	if (!value) return [];
	return value.spans.filter((span) => span.openTo <= pos && pos <= span.closeFrom);
}

/** The innermost span that contains `pos`. */
export function innermostSpanAt(state: EditorState, pos: number): EditorSpan | null {
	const spans = spansAt(state, pos);
	return spans[spans.length - 1] ?? null;
}
