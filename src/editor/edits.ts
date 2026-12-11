import { Transaction, type EditorState, type TransactionSpec } from '@codemirror/state';
import { isEmptyContent } from '../core/hash';
import { closeMarker, openMarker, type SpanId } from '../core/ids';
import { parseSpans } from '../core/parser';
import { applyChanges, unlinkChanges, type TextChange } from '../core/rewrite';
import { txInternal } from './annotations';
import { spanField, spansAt, type EditorSpan } from './spanField';

export type EditPlan =
	| { ok: true; spec: TransactionSpec; id: SpanId; content: string }
	| { ok: false; reason: string };

const CROSSING = 'The selection must not cross the edge of another span.';
const IN_CODE = 'A span cannot start or end inside code.';

/** Checks that `[from, to)` contains each span completely or not at all. */
function crossesSpan(state: EditorState, from: number, to: number): boolean {
	const spans = state.field(spanField, false)?.spans ?? [];
	const inside = (markFrom: number, markTo: number) => (from === to ? false : from < markTo && markFrom < to);
	const cuts = (markFrom: number, markTo: number) =>
		(markFrom < from && from < markTo) || (markFrom < to && to < markTo);
	return spans.some(
		(span) =>
			cuts(span.openFrom, span.openTo) ||
			cuts(span.closeFrom, span.closeTo) ||
			inside(span.openFrom, span.openTo) !== inside(span.closeFrom, span.closeTo),
	);
}

function findNewSpan(text: string, id: SpanId, openFrom: number): boolean {
	return parseSpans(text).spans.some((span) => span.id === id && span.openFrom === openFrom);
}

function internal(spec: TransactionSpec, event: string): TransactionSpec {
	return { ...spec, annotations: [txInternal.of(true), Transaction.userEvent.of(event)], scrollIntoView: true };
}

/**
 * Plans the edit for "Create span from selection".
 * A selection of complete lines gets markers on separate lines. Other selections get inline markers.
 */
export function planCreateSpan(state: EditorState, id: SpanId): EditPlan {
	const range = state.selection.main;
	const doc = state.doc;
	const from = range.from;
	let to = range.to;
	// A selection that stops at the start of a line does not include that line.
	if (to - from > 1 && doc.lineAt(to).from === to) to -= 1;
	const content = doc.sliceString(from, to);
	if (range.empty || isEmptyContent(content)) return { ok: false, reason: 'Select the text for the span first.' };
	if (crossesSpan(state, from, to)) return { ok: false, reason: CROSSING };

	const wholeLines = doc.lineAt(from).from === from && doc.lineAt(to).to === to;
	const open = wholeLines ? `${openMarker(id)}\n` : openMarker(id);
	const close = wholeLines ? `\n${closeMarker(id)}` : closeMarker(id);
	const changes: TextChange[] = [
		{ from, to: from, insert: open },
		{ from: to, to, insert: close },
	];
	if (!findNewSpan(applyChanges(doc.toString(), changes), id, from)) return { ok: false, reason: IN_CODE };

	return {
		ok: true,
		id,
		content: wholeLines ? `\n${content}\n` : content,
		spec: internal({ changes, selection: { anchor: from + open.length + content.length } }, 'input.tx.create'),
	};
}

/**
 * Plans the edit for "Paste synced span": the two markers with the shared content between them.
 * `wouldCycle` gets the spans around the cursor and tells if the paste makes a span contain itself.
 */
export function planPasteSpan(
	state: EditorState,
	id: SpanId,
	content: string,
	wouldCycle: (around: SpanId[]) => boolean,
): EditPlan {
	const range = state.selection.main;
	const doc = state.doc;
	if (crossesSpan(state, range.from, range.to)) return { ok: false, reason: CROSSING };
	const around = spansAt(state, range.from)
		.filter((span) => range.to <= span.closeFrom)
		.map((span) => span.id);
	if (wouldCycle(around)) return { ok: false, reason: 'A span cannot contain a copy of itself.' };

	let insert = openMarker(id) + content + closeMarker(id);
	let openFrom = range.from;
	const blockForm = content.length >= 2 && content.startsWith('\n') && content.endsWith('\n');
	if (blockForm) {
		if (range.from > doc.lineAt(range.from).from) {
			insert = `\n${insert}`;
			openFrom += 1;
		}
		if (range.to < doc.lineAt(range.to).to) insert = `${insert}\n`;
	}
	const changes: TextChange[] = [{ from: range.from, to: range.to, insert }];
	if (!findNewSpan(applyChanges(doc.toString(), changes), id, openFrom)) return { ok: false, reason: IN_CODE };

	return {
		ok: true,
		id,
		content,
		spec: internal({ changes, selection: { anchor: range.from + insert.length } }, 'input.tx.paste'),
	};
}

/** The innermost span at the cursor. A cursor that touches a span from the outside also counts. */
export function spanNear(state: EditorState, pos: number): EditorSpan | null {
	const inside = spansAt(state, pos);
	const innermost = inside[inside.length - 1];
	if (innermost) return innermost;
	const spans = state.field(spanField, false)?.spans ?? [];
	for (let i = spans.length - 1; i >= 0; i--) {
		const span = spans[i];
		if (span && (span.openFrom === pos || span.closeTo === pos)) return span;
	}
	return null;
}

/** Plans the edit for "Unlink span at cursor": the markers go, the text stays. */
export function planUnlinkSpan(state: EditorState, pos: number): EditPlan {
	const span = spanNear(state, pos);
	if (!span) return { ok: false, reason: 'There is no span at the cursor.' };
	return {
		ok: true,
		id: span.id,
		content: state.doc.sliceString(span.openTo, span.closeFrom),
		spec: internal({ changes: unlinkChanges(span) }, 'delete.tx.unlink'),
	};
}
