import { RangeSet, RangeValue, StateField, type EditorState, type Range } from '@codemirror/state';
import { Decoration, EditorView, type DecorationSet } from '@codemirror/view';
import type { SpanId } from '../core/ids';
import { frozenField, refreshDecorations, txHost } from './host';
import { spanField, type EditorSpan, type SpanState } from './spanField';
import { ChipWidget, EmptySpanWidget } from './widgets';

/** A hidden marker with the range that the cursor skips and that the guard protects. */
export interface ProtectedRange {
	/** The range that behaves as one unit. For a block marker it includes the line break next to it. */
	from: number;
	to: number;
	/** The marker text itself. */
	markFrom: number;
	markTo: number;
	span: EditorSpan;
	kind: 'open' | 'close';
	block: boolean;
}

export interface DecoState {
	deco: DecorationSet;
	atomic: RangeSet<RangeValue>;
	guards: readonly ProtectedRange[];
	/** True when markers are hidden (Live Preview). */
	hide: boolean;
	spanState: SpanState;
	frozen: ReadonlySet<SpanId>;
	activeKey: string;
}

class AtomicValue extends RangeValue {}
const ATOMIC = new AtomicValue();
const NO_ATOMS: RangeSet<RangeValue> = RangeSet.of<RangeValue>([]);
const HIDDEN = Decoration.replace({});
/**
 * Hides a complete marker line as a block of zero height.
 * The content lines stay separate lines, so the line styles of the editor (lists, headings) still apply to them.
 */
const HIDDEN_LINE = Decoration.replace({ block: true });
const SOURCE_MARKER = Decoration.mark({ class: 'tx-marker' });
const ORPHAN = Decoration.mark({
	class: 'tx-marker tx-orphan',
	attributes: { 'aria-label': 'This span marker has no partner. Sync ignores it.' },
});

/** The key that tells which spans contain the cursor. Decorations change only when it changes. */
function activeKeyOf(spanState: SpanState, head: number): string {
	let key = '';
	spanState.spans.forEach((span, index) => {
		if (span.openTo <= head && head <= span.closeFrom) key += `${index},`;
	});
	return key;
}

function build(state: EditorState, spanState: SpanState, hide: boolean, frozen: ReadonlySet<SpanId>): DecoState {
	const head = state.selection.main.head;
	const activeKey = activeKeyOf(spanState, head);
	if (spanState.spans.length === 0 && spanState.issues.length === 0) {
		return { deco: Decoration.none, atomic: NO_ATOMS, guards: [], hide, spanState, frozen, activeKey };
	}

	const doc = state.doc;
	const ranges: Array<Range<Decoration>> = [];
	const atoms: Array<Range<RangeValue>> = [];
	const guards: ProtectedRange[] = [];

	for (const span of spanState.spans) {
		const active = span.openTo <= head && head <= span.closeFrom;
		const isFrozen = frozen.has(span.id);
		const stateClass = (active ? ' tx-active' : '') + (isFrozen ? ' tx-frozen' : '');

		if (hide) {
			if (span.block) {
				const openAtomFrom = span.openFrom > 0 ? span.openFrom - 1 : 0;
				const closeAtomTo = span.closeTo < doc.length ? span.closeTo + 1 : span.closeTo;
				ranges.push(HIDDEN_LINE.range(span.openFrom, span.openTo));
				ranges.push(HIDDEN_LINE.range(span.closeFrom, span.closeTo));
				atoms.push(ATOMIC.range(openAtomFrom, span.openTo + 1));
				atoms.push(ATOMIC.range(span.closeFrom - 1, closeAtomTo));
				guards.push({
					from: openAtomFrom,
					to: span.openTo + 1,
					markFrom: span.openFrom,
					markTo: span.openTo,
					span,
					kind: 'open',
					block: true,
				});
				guards.push({
					from: span.closeFrom - 1,
					to: closeAtomTo,
					markFrom: span.closeFrom,
					markTo: span.closeTo,
					span,
					kind: 'close',
					block: true,
				});
			} else {
				ranges.push(HIDDEN.range(span.openFrom, span.openTo));
				ranges.push(HIDDEN.range(span.closeFrom, span.closeTo));
				atoms.push(ATOMIC.range(span.openFrom, span.openTo));
				atoms.push(ATOMIC.range(span.closeFrom, span.closeTo));
				guards.push({
					from: span.openFrom,
					to: span.openTo,
					markFrom: span.openFrom,
					markTo: span.openTo,
					span,
					kind: 'open',
					block: false,
				});
				guards.push({
					from: span.closeFrom,
					to: span.closeTo,
					markFrom: span.closeFrom,
					markTo: span.closeTo,
					span,
					kind: 'close',
					block: false,
				});
			}
		} else {
			ranges.push(SOURCE_MARKER.range(span.openFrom, span.openTo));
			ranges.push(SOURCE_MARKER.range(span.closeFrom, span.closeTo));
		}

		if (span.block) {
			// In Source mode the marker lines are visible, so the bar includes them.
			const firstLine = doc.lineAt(hide ? span.openTo + 1 : span.openFrom).number;
			const lastLine = doc.lineAt(hide ? span.closeFrom - 1 : span.closeTo).number;
			for (let number = firstLine; number <= lastLine; number++) {
				const edge = (number === firstLine ? ' tx-line-first' : '') + (number === lastLine ? ' tx-line-last' : '');
				ranges.push(Decoration.line({ class: `tx-line${edge}${stateClass}` }).range(doc.line(number).from));
			}
		} else if (span.closeFrom > span.openTo) {
			ranges.push(Decoration.mark({ class: `tx-span${stateClass}` }).range(span.openTo, span.closeFrom));
		}

		const anchor = span.block && hide ? span.closeFrom - 1 : span.closeFrom;
		if (span.empty) {
			ranges.push(Decoration.widget({ widget: new EmptySpanWidget(span.id), side: 1 }).range(anchor));
		} else if (active) {
			ranges.push(Decoration.widget({ widget: new ChipWidget(span.id, isFrozen), side: 1 }).range(anchor));
		}
	}

	for (const issue of spanState.issues) ranges.push(ORPHAN.range(issue.from, issue.to));

	return {
		deco: Decoration.set(ranges, true),
		atomic: RangeSet.of(atoms, true),
		guards,
		hide,
		spanState,
		frozen,
		activeKey,
	};
}

/**
 * All decorations come from this state field, in the same step as the edit.
 * The editor never shows a frame with raw markers, and nothing depends on stored DOM nodes.
 */
export const decoField = StateField.define<DecoState>({
	create(state) {
		return build(state, state.field(spanField), state.facet(txHost).hideMarkers(state), state.field(frozenField));
	},
	update(value, tr) {
		const state = tr.state;
		const spanState = state.field(spanField);
		const hide = state.facet(txHost).hideMarkers(state);
		const frozen = state.field(frozenField);
		const refresh = tr.effects.some((effect) => effect.is(refreshDecorations));
		if (!refresh && spanState === value.spanState && hide === value.hide && frozen === value.frozen) {
			if (!tr.selection) return value;
			if (activeKeyOf(spanState, state.selection.main.head) === value.activeKey) return value;
		}
		try {
			return build(state, spanState, hide, frozen);
		} catch (error) {
			// Show the raw text when decorations fail. The editor must stay usable.
			console.error('Transclusion: decorations failed', error);
			return { deco: Decoration.none, atomic: NO_ATOMS, guards: [], hide, spanState, frozen, activeKey: '' };
		}
	},
	provide: (field) => [
		EditorView.decorations.from(field, (value) => value.deco),
		EditorView.atomicRanges.of((view) => view.state.field(field).atomic),
	],
});
