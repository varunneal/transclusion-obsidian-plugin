import {
	EditorSelection,
	EditorState,
	Transaction,
	findClusterBreak,
	type ChangeSpec,
	type TransactionSpec,
} from '@codemirror/state';
import { syncOrigin, txInternal } from './annotations';
import { decoField, type ProtectedRange } from './decorations';

/** Where the cursor goes after one guarded change. */
interface Landing {
	/** The range of the original change in the document after that change. */
	fromB: number;
	toB: number;
	/** Position in the document before the edit. */
	pos: number;
	/** Length of the text that the user typed at `pos`. The cursor goes after it. */
	typed: number;
}

/** Removes the protected ranges from `[from, to)` and returns what is left. */
function subtract(from: number, to: number, holes: ReadonlyArray<{ from: number; to: number }>) {
	const pieces: Array<{ from: number; to: number }> = [];
	let cursor = from;
	for (const hole of [...holes].sort((a, b) => a.from - b.from)) {
		if (hole.from > cursor) pieces.push({ from: cursor, to: Math.min(hole.from, to) });
		cursor = Math.max(cursor, hole.to);
		if (cursor >= to) break;
	}
	if (cursor < to) pieces.push({ from: cursor, to });
	return pieces.filter((piece) => piece.to > piece.from);
}

/**
 * Protects hidden markers from the keyboard.
 *
 * - A deletion that removes a complete span, markers and content together, is permitted.
 * - A deletion that removes only part of a span keeps the markers and deletes the other text.
 * - Backspace or Delete at a hidden inline marker deletes the character on the other side.
 * - Backspace or Delete at a hidden block marker moves the cursor across and deletes nothing.
 *
 * The guard is off in Source mode, where the markers are visible text.
 */
export const markerGuard = EditorState.transactionFilter.of((tr): Transaction | TransactionSpec => {
	try {
		return guardTransaction(tr);
	} catch (error) {
		// A failure here must never block the keyboard.
		console.error('Transclusion: marker guard failed', error);
		return tr;
	}
});

function guardTransaction(tr: Transaction): Transaction | TransactionSpec {
	if (!tr.docChanged) return tr;
	if (tr.annotation(syncOrigin) || tr.annotation(txInternal)) return tr;
	const event = tr.annotation(Transaction.userEvent) ?? '';
	const isDelete = event.startsWith('delete');
	const isInput = /^input\.(type|paste|drop)/.test(event);
	if (!isDelete && !isInput) return tr;

	const deco = tr.startState.field(decoField, false);
	if (!deco || deco.guards.length === 0) return tr;
	const guards = deco.guards;
	const doc = tr.startState.doc;
	const selection = tr.startState.selection;

	let touched = false;
	let pasteHasMarker = false;
	const changes: ChangeSpec[] = [];
	const landings: Landing[] = [];

	const adjacentBefore = (pos: number): ProtectedRange | undefined => guards.find((g) => g.to === pos && g.from < pos);
	const adjacentAfter = (pos: number): ProtectedRange | undefined => guards.find((g) => g.from === pos && g.to > pos);

	tr.changes.iterChanges((fromA, toA, fromB, toB, inserted) => {
		if (toA === fromA) {
			changes.push({ from: fromA, insert: inserted });
			return;
		}
		const hits = guards.filter(
			(g) => g.from < toA && fromA < g.to && !(fromA <= g.span.openFrom && g.span.closeTo <= toA),
		);
		if (hits.length === 0) {
			changes.push({ from: fromA, to: toA, insert: inserted });
			return;
		}
		if (inserted.length > 0 && inserted.toString().includes('tx:')) pasteHasMarker = true;
		touched = true;
		const land = (pos: number, typed = 0) => landings.push({ fromB, toB, pos, typed });

		const pieces = subtract(fromA, toA, hits);
		if (pieces.length === 0 && isDelete && inserted.length === 0) {
			// The deletion covers only hidden markers: a key press at the edge of a span.
			const cursor = selection.ranges.find((range) => range.empty && (range.head === toA || range.head === fromA));
			const backward = event.includes('backward') || (!event.includes('forward') && cursor?.head === toA);
			const forward = !backward && (event.includes('forward') || cursor?.head === fromA);
			if (!backward && !forward) {
				land(fromA);
				return;
			}
			if (hits.some((hit) => hit.block)) {
				land(backward ? Math.min(...hits.map((h) => h.from)) : Math.max(...hits.map((h) => h.to)));
				return;
			}
			if (backward) {
				let pos = Math.min(...hits.map((h) => h.from));
				for (let next = adjacentBefore(pos); next; next = adjacentBefore(pos)) {
					if (next.block) {
						land(next.from);
						return;
					}
					pos = next.from;
				}
				if (pos === 0) {
					land(toA);
					return;
				}
				const line = doc.lineAt(pos);
				const start = pos === line.from ? pos - 1 : line.from + findClusterBreak(line.text, pos - line.from, false);
				changes.push({ from: start, to: pos });
				land(start);
			} else {
				let pos = Math.max(...hits.map((h) => h.to));
				for (let next = adjacentAfter(pos); next; next = adjacentAfter(pos)) {
					if (next.block) {
						land(next.to);
						return;
					}
					pos = next.to;
				}
				if (pos < doc.length) {
					const line = doc.lineAt(pos);
					const end = pos === line.to ? pos + 1 : line.from + findClusterBreak(line.text, pos - line.from, true);
					changes.push({ from: pos, to: end });
				}
				land(fromA);
			}
			return;
		}

		// Delete the text between the protected markers. New text goes where the selection started.
		let first = true;
		for (const piece of pieces) {
			if (first && piece.from === fromA && inserted.length > 0) {
				changes.push({ from: piece.from, to: piece.to, insert: inserted });
			} else {
				if (first && inserted.length > 0) changes.push({ from: fromA, insert: inserted });
				changes.push({ from: piece.from, to: piece.to });
			}
			first = false;
		}
		if (pieces.length === 0 && inserted.length > 0) changes.push({ from: fromA, insert: inserted });
		land(fromA, inserted.length);
	});

	if (!touched || pasteHasMarker) return tr;

	const changeSet = tr.startState.changes(changes);
	const spec: TransactionSpec = {
		changes: changeSet,
		annotations: Transaction.userEvent.of(event),
		scrollIntoView: tr.scrollIntoView,
	};
	if (tr.selection) {
		// Positions of the original result go back to the old document, then through the new changes.
		const back = tr.changes.invertedDesc;
		const remap = (pos: number) => changeSet.mapPos(back.mapPos(pos, 1), 1);
		spec.selection = EditorSelection.create(
			tr.newSelection.ranges.map((range) => {
				const landing = landings.find((item) => item.fromB <= range.head && range.head <= item.toB);
				if (landing) return EditorSelection.cursor(changeSet.mapPos(landing.pos, -1) + landing.typed);
				return EditorSelection.range(remap(range.anchor), remap(range.head));
			}),
			tr.newSelection.mainIndex,
		);
	}
	return spec;
}
