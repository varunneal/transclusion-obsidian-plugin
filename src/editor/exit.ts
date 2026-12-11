import { Prec, type EditorState, type TransactionSpec } from '@codemirror/state';
import { keymap } from '@codemirror/view';
import { txInternal } from './annotations';
import { innermostSpanAt } from './spanField';

/** The position directly after the innermost span that contains the cursor. */
export function exitTarget(state: EditorState): number | null {
	const range = state.selection.main;
	if (!range.empty) return null;
	return innermostSpanAt(state, range.head)?.closeTo ?? null;
}

/** Plans a new line after the span at the cursor, with the cursor on that line. */
export function planExitSpan(state: EditorState): TransactionSpec | null {
	const target = exitTarget(state);
	if (target === null) return null;
	return {
		changes: { from: target, insert: state.lineBreak },
		selection: { anchor: target + state.lineBreak.length },
		annotations: txInternal.of(true),
		userEvent: 'input',
		scrollIntoView: true,
	};
}

/**
 * Shift+Enter inside a span starts a new line after the span.
 *
 * The handler only moves the cursor out of the span and reports the key as not handled.
 * The Enter behaviour of the editor then runs at the new position, so a list continues as usual.
 * Outside a span the key keeps its standard behaviour.
 */
export const exitSpanKeymap = Prec.highest(
	keymap.of([
		{
			key: 'Shift-Enter',
			run: (view) => {
				const target = exitTarget(view.state);
				if (target !== null) view.dispatch({ selection: { anchor: target } });
				return false;
			},
		},
	]),
);
