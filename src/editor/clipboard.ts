import { EditorView } from '@codemirror/view';
import { decoField } from './decorations';

interface PlainRange {
	from: number;
	to: number;
}

/**
 * Keeps the system clipboard free of hidden markers.
 * A standard copy or cut gives plain text, so a standard paste never links two notes by accident.
 * The handler does nothing in Source mode, where the user sees and selects the markers.
 */
function handleClipboard(event: ClipboardEvent, view: EditorView, cut: boolean): boolean {
	const deco = view.state.field(decoField, false);
	if (!deco || !deco.hide || deco.guards.length === 0 || !event.clipboardData) return false;

	const doc = view.state.doc;
	let ranges: PlainRange[] = view.state.selection.ranges
		.filter((range) => !range.empty)
		.map((range) => ({ from: range.from, to: range.to }));
	let linewise = false;
	if (ranges.length === 0) {
		// With no selection the editor copies the full line of each cursor.
		linewise = true;
		const seen = new Set<number>();
		for (const range of view.state.selection.ranges) {
			const line = doc.lineAt(range.head);
			if (seen.has(line.from)) continue;
			seen.add(line.from);
			ranges.push({ from: line.from, to: Math.min(doc.length, line.to + 1) });
		}
	}
	ranges = ranges.sort((a, b) => a.from - b.from);

	const markers = deco.guards.filter((guard) =>
		ranges.some((range) => guard.markFrom < range.to && range.from < guard.markTo),
	);
	if (markers.length === 0) return false;

	const parts = ranges.map((range) => {
		let text = '';
		let cursor = range.from;
		for (const marker of markers) {
			if (marker.markTo <= cursor || marker.markFrom >= range.to) continue;
			if (marker.markFrom > cursor) text += doc.sliceString(cursor, marker.markFrom);
			cursor = Math.max(cursor, Math.min(marker.markTo, range.to));
		}
		return text + doc.sliceString(cursor, range.to);
	});
	const text = linewise ? parts.join('') : parts.join(view.state.lineBreak);

	event.clipboardData.setData('text/plain', text);
	event.preventDefault();
	if (cut && !view.state.readOnly) {
		view.dispatch({ changes: ranges, scrollIntoView: true, userEvent: 'delete.cut' });
	}
	return true;
}

export const clipboardGuard = EditorView.domEventHandlers({
	copy: (event, view) => handleClipboard(event, view, false),
	cut: (event, view) => handleClipboard(event, view, true),
});
