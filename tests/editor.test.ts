import { afterEach, describe, expect, it } from 'vitest';
import { EditorSelection, EditorState, Transaction, type Range } from '@codemirror/state';
import { Decoration, EditorView } from '@codemirror/view';
import {
	cursorCharLeft,
	cursorCharRight,
	deleteCharBackward,
	deleteCharForward,
	deleteGroupBackward,
	undo,
} from '@codemirror/commands';
import { defaultKeymap } from '@codemirror/commands';
import { keymap, runScopeHandlers } from '@codemirror/view';
import { parseSpans } from '../src/core/parser';
import { planExitSpan } from '../src/editor/exit';
import { txInternal } from '../src/editor/annotations';
import { decoField } from '../src/editor/decorations';
import { planCreateSpan, planPasteSpan, planUnlinkSpan, spanNear } from '../src/editor/edits';
import { refreshDecorations, setFrozen } from '../src/editor/host';
import { innermostSpanAt, spanField, spansAt } from '../src/editor/spanField';
import { ChipWidget, EmptySpanWidget } from '../src/editor/widgets';
import { block, close, destroyViews, extensions, makeState, makeView, open, setLivePreview, testHost, wrap } from './helpers';

afterEach(destroyViews);

const A = 'aaaaaa';
const B = 'bbbbbb';
const INLINE = `The protocol requires ${wrap(A, 'zero-trust key rotation')} in production.`;
const BLOCK = `Intro\n${block(A, '- Step 1\n- Step 2')}\nOutro`;

interface Deco {
	from: number;
	to: number;
	class?: string;
	widget?: unknown;
	replace: boolean;
}

function decorations(state: EditorState): Deco[] {
	const out: Deco[] = [];
	const cursor = state.field(decoField).deco.iter();
	while (cursor.value) {
		const spec = cursor.value.spec as { class?: string; widget?: unknown };
		out.push({
			from: cursor.from,
			to: cursor.to,
			class: spec.class,
			widget: spec.widget,
			replace: cursor.to > cursor.from && spec.class === undefined && spec.widget === undefined,
		});
		cursor.next();
	}
	return out;
}

const hidden = (state: EditorState) => decorations(state).filter((d) => d.replace).map((d) => [d.from, d.to]);
const classesAt = (state: EditorState, predicate: (d: Deco) => boolean) =>
	decorations(state)
		.filter((d) => d.class !== undefined && predicate(d))
		.map((d) => d.class);
const widgets = (state: EditorState) => decorations(state).filter((d) => d.widget !== undefined);

function typeAt(state: EditorState, pos: number, text: string): EditorState {
	return state.update({ changes: { from: pos, insert: text }, selection: { anchor: pos + text.length }, userEvent: 'input.type' })
		.state;
}

describe('spanField: zero parsing on plain typing', () => {
	it('parses once when the document opens', () => {
		const state = makeState(INLINE);
		const value = state.field(spanField);
		expect(value.version).toBe(0);
		expect(value.spans).toHaveLength(1);
		expect(state.doc.sliceString(value.spans[0]!.openTo, value.spans[0]!.closeFrom)).toBe('zero-trust key rotation');
	});

	it('maps positions and does not parse when the user types inside, before, and after a span', () => {
		let state = makeState(INLINE);
		const span = () => state.field(spanField).spans[0]!;
		state = typeAt(state, span().openTo + 4, 'XY');
		state = typeAt(state, 3, 'abc');
		state = typeAt(state, state.doc.length, ' end');
		state = typeAt(state, span().closeFrom, ' at the edge');
		state = typeAt(state, span().openTo, 'start ');
		expect(state.field(spanField).version).toBe(0);
		expect(state.doc.sliceString(span().openTo, span().closeFrom)).toBe('start zeroXY-trust key rotation at the edge');
		expect(parseSpans(state.doc.toString()).spans[0]).toMatchObject({
			openFrom: span().openFrom,
			openTo: span().openTo,
			closeFrom: span().closeFrom,
			closeTo: span().closeTo,
		});
	});

	it('keeps text typed next to a marker on the correct side', () => {
		let state = makeState(INLINE);
		const before = state.field(spanField).spans[0]!;
		state = typeAt(state, before.openFrom, 'out ');
		state = typeAt(state, state.field(spanField).spans[0]!.closeTo, ' out');
		const span = state.field(spanField).spans[0]!;
		expect(state.doc.sliceString(span.openTo, span.closeFrom)).toBe('zero-trust key rotation');
		expect(state.field(spanField).version).toBe(0);
	});

	it('does no work at all in a document without markers', () => {
		let state = makeState('plain note');
		const first = state.field(spanField);
		state = typeAt(state, 5, ' more text');
		expect(state.field(spanField)).toBe(first);
		expect(state.field(decoField).deco).toBe(Decoration.none);
	});

	it('parses when typing completes a marker', () => {
		let state = makeState(`x ${open(A)}text<!-- /tx:${A} --`);
		expect(state.field(spanField).spans).toHaveLength(0);
		state = typeAt(state, state.doc.length, '>');
		expect(state.field(spanField).spans).toHaveLength(1);
		expect(state.field(spanField).version).toBe(1);
	});

	it('parses when an edit damages a marker', () => {
		let state = makeState(INLINE);
		const span = state.field(spanField).spans[0]!;
		state = state.update({ changes: { from: span.closeTo - 1, to: span.closeTo } }).state;
		expect(state.field(spanField).spans).toHaveLength(0);
		expect(state.field(spanField).issues.map((issue) => issue.kind)).toEqual(['orphan-open']);
	});

	it('parses when a backtick or a fence can turn a marker into code', () => {
		let state = makeState(`x ${wrap(A, 'text')} y`);
		state = typeAt(state, 0, '`');
		expect(state.field(spanField).spans).toHaveLength(1);
		state = typeAt(state, state.doc.length, '`');
		expect(state.field(spanField).spans).toHaveLength(0);

		let fenced = makeState(`\n${wrap(A, 'text')}\n`);
		fenced = typeAt(fenced, 0, '```');
		expect(fenced.field(spanField).spans).toHaveLength(0);
	});

	it('parses when a blank line gets text, because two code ticks can then pair', () => {
		let state = makeState(`one \` tick\n\n${wrap(A, 'x')}\n\nother \` tick`);
		expect(state.field(spanField).spans).toHaveLength(1);
		state = typeAt(state, state.doc.line(2).from, 'join');
		state = typeAt(state, state.doc.line(4).from, 'join');
		expect(state.field(spanField).spans).toHaveLength(0);
	});

	it('finds the spans at a position, edges included', () => {
		const text = wrap(A, `one ${wrap(B, 'two')} three`);
		const state = makeState(text);
		const [outer, inner] = state.field(spanField).spans;
		expect(spansAt(state, inner!.openTo).map((span) => span.id)).toEqual([A, B]);
		expect(innermostSpanAt(state, inner!.closeFrom)!.id).toBe(B);
		expect(innermostSpanAt(state, inner!.closeTo)!.id).toBe(A);
		expect(innermostSpanAt(state, outer!.openFrom)).toBeNull();
		expect(spanNear(state, outer!.openFrom)!.id).toBe(A);
	});

	it('tracks the empty flag and the block flag without a parse', () => {
		let state = makeState(BLOCK);
		expect(state.field(spanField).spans[0]).toMatchObject({ block: true, empty: false });
		const span = state.field(spanField).spans[0]!;
		state = state.update({ changes: { from: span.openTo + 1, to: span.closeFrom - 1, insert: ' ' } }).state;
		expect(state.field(spanField).spans[0]).toMatchObject({ block: true, empty: true });
	});
});

describe('visual states in Live Preview', () => {
	it('hides both markers and underlines the content in the resting state', () => {
		const state = makeState(INLINE, 0);
		const span = state.field(spanField).spans[0]!;
		expect(hidden(state)).toEqual([
			[span.openFrom, span.openTo],
			[span.closeFrom, span.closeTo],
		]);
		expect(classesAt(state, (d) => d.from === span.openTo && d.to === span.closeFrom)).toEqual(['tx-span']);
		expect(widgets(state)).toHaveLength(0);
	});

	it('adds the accent and the trailing-edge chip when the cursor is inside', () => {
		const base = makeState(INLINE, 0);
		const span = base.field(spanField).spans[0]!;
		for (const pos of [span.openTo, span.openTo + 5, span.closeFrom]) {
			const state = base.update({ selection: { anchor: pos } }).state;
			expect(classesAt(state, (d) => d.from === span.openTo)).toEqual(['tx-span tx-active']);
			const chips = widgets(state);
			expect(chips).toHaveLength(1);
			expect(chips[0]!.from).toBe(span.closeFrom);
			expect(chips[0]!.widget).toBeInstanceOf(ChipWidget);
		}
		for (const pos of [span.openFrom, span.closeTo]) {
			const state = base.update({ selection: { anchor: pos } }).state;
			expect(widgets(state)).toHaveLength(0);
		}
	});

	it('does not rebuild decorations when the cursor moves and stays outside or stays inside', () => {
		let state = makeState(INLINE, 0);
		const first = state.field(decoField);
		state = state.update({ selection: { anchor: 5 } }).state;
		expect(state.field(decoField)).toBe(first);
		const span = state.field(spanField).spans[0]!;
		state = state.update({ selection: { anchor: span.openTo + 1 } }).state;
		const active = state.field(decoField);
		expect(active).not.toBe(first);
		state = state.update({ selection: { anchor: span.openTo + 6 } }).state;
		expect(state.field(decoField)).toBe(active);
	});

	it('draws a bar on each content line of a block span and hides the marker lines', () => {
		const state = makeState(BLOCK, 0);
		const span = state.field(spanField).spans[0]!;
		expect(hidden(state)).toEqual([
			[span.openFrom, span.openTo],
			[span.closeFrom, span.closeTo],
		]);
		const lines = decorations(state).filter((d) => d.class?.startsWith('tx-line'));
		expect(lines.map((d) => [state.doc.lineAt(d.from).text, d.class])).toEqual([
			['- Step 1', 'tx-line tx-line-first'],
			['- Step 2', 'tx-line tx-line-last'],
		]);
		const active = state.update({ selection: { anchor: span.openTo + 3 } }).state;
		expect(decorations(active).filter((d) => d.class?.includes('tx-active'))).toHaveLength(2);
		const chip = widgets(active)[0]!;
		expect(chip.from).toBe(span.closeFrom - 1);
	});

	it('shows the prompt for an empty span and no chip', () => {
		const state = makeState(`a ${wrap(A, '')} b`, 0);
		const span = state.field(spanField).spans[0]!;
		const found = widgets(state);
		expect(found).toHaveLength(1);
		expect(found[0]!.widget).toBeInstanceOf(EmptySpanWidget);
		expect(found[0]!.from).toBe(span.closeFrom);
		const inside = state.update({ selection: { anchor: span.openTo } }).state;
		expect(widgets(inside).map((d) => d.widget)).toEqual([expect.any(EmptySpanWidget)]);
	});

	it('marks a frozen span', () => {
		let state = makeState(INLINE, 0);
		state = state.update({ effects: setFrozen.of(new Set([A])) }).state;
		expect(classesAt(state, (d) => d.class!.startsWith('tx-span'))).toEqual(['tx-span tx-frozen']);
	});

	it('leaves a marker without a partner visible and marks it', () => {
		const state = makeState(`text ${open(A)} more`, 0);
		expect(hidden(state)).toEqual([]);
		expect(classesAt(state, () => true)).toEqual(['tx-marker tx-orphan']);
	});

	it('handles nested and adjacent block spans without overlapping hidden ranges', () => {
		const text = `${block(A, block(B, 'inner'))}\n${block('cccccc', 'next')}`;
		const state = makeState(text, 0);
		const ranges = hidden(state);
		for (let i = 1; i < ranges.length; i++) expect(ranges[i]![0]).toBeGreaterThan(ranges[i - 1]![1]!);
		expect(ranges).toHaveLength(6);
		const view = makeView(text);
		const lines = Array.from(view.dom.querySelectorAll('.cm-line'));
		expect(lines.map((line) => line.textContent)).toEqual(['inner', 'next']);
		for (const line of lines) expect(line.matches('.tx-line.tx-line-first.tx-line-last')).toBe(true);
	});
});

describe('pane life cycle: Live Preview, Source mode, and remounts', () => {
	it('shows markers as text in Source mode and hides them again in Live Preview', () => {
		let state = makeState(INLINE, 0);
		state = state.update({ effects: setLivePreview.of(false) }).state;
		expect(hidden(state)).toEqual([]);
		expect(state.field(decoField).guards).toEqual([]);
		expect(state.field(decoField).atomic.size).toBe(0);
		expect(classesAt(state, (d) => d.class === 'tx-marker')).toHaveLength(2);
		expect(classesAt(state, (d) => d.class === 'tx-span')).toHaveLength(1);
		state = state.update({ effects: setLivePreview.of(true) }).state;
		expect(hidden(state)).toHaveLength(2);
		expect(state.field(decoField).atomic.size).toBe(2);
	});

	it('includes the marker lines in the bar in Source mode', () => {
		const state = makeState(BLOCK, 0).update({ effects: setLivePreview.of(false) }).state;
		expect(decorations(state).filter((d) => d.class?.startsWith('tx-line'))).toHaveLength(4);
	});

	it('derives everything from the state, so a new editor on the same document is identical', () => {
		const first = makeView(INLINE);
		const span = first.state.field(spanField).spans[0]!;
		first.dispatch({ selection: { anchor: span.openTo + 2 } });
		const second = makeView(first.state.doc.toString(), testHost(), span.openTo + 2);
		expect(decorations(second.state)).toEqual(decorations(first.state));
		first.destroy();
		expect(decorations(second.state)).toHaveLength(4);
	});

	it('survives a state replacement in the same editor, as when a pane loads another file', () => {
		const view = makeView(INLINE);
		view.setState(makeState(BLOCK, 0));
		expect(view.state.field(spanField).spans[0]!.block).toBe(true);
		expect(Array.from(view.dom.querySelectorAll('.cm-line')).map((line) => [line.textContent, line.className])).toEqual([
			['Intro', 'cm-line'],
			['- Step 1', 'cm-line tx-line tx-line-first'],
			['- Step 2', 'cm-line tx-line tx-line-last'],
			['Outro', 'cm-line'],
		]);
		view.setState(makeState('no spans here'));
		expect(view.dom.querySelectorAll('.tx-line, .tx-span').length).toBe(0);
	});

	it('rebuilds on request', () => {
		const state = makeState(INLINE, 0);
		const next = state.update({ effects: refreshDecorations.of(null) }).state;
		expect(next.field(decoField)).not.toBe(state.field(decoField));
		expect(decorations(next)).toEqual(decorations(state));
	});

	it('renders the chip and the hidden markers in the DOM', () => {
		const view = makeView(INLINE);
		const span = view.state.field(spanField).spans[0]!;
		expect(view.contentDOM.textContent).toBe('The protocol requires zero-trust key rotation in production.');
		expect(view.dom.querySelector('.tx-chip')).toBeNull();
		view.dispatch({ selection: { anchor: span.openTo + 1 } });
		const chip = view.dom.querySelector('.tx-chip');
		expect((chip as HTMLElement).dataset.icon).toBe('arrow-left-right');
		expect(view.dom.querySelector('.tx-span.tx-active')?.textContent).toBe('zero-trust key rotation');
	});

	it('copies the reference when the user selects the chip, and confirms it', async () => {
		const copied: string[] = [];
		const view = makeView(
			INLINE,
			testHost({
				copyRef: (id) => {
					copied.push(id);
					return Promise.resolve(true);
				},
				describe: () => 'in 2 notes',
			}),
		);
		const span = view.state.field(spanField).spans[0]!;
		view.dispatch({ selection: { anchor: span.openTo + 1 } });
		const chip = view.dom.querySelector('.tx-chip') as HTMLElement;
		expect(chip.getAttribute('aria-label')).toBe('Copy span reference · in 2 notes');
		chip.click();
		await Promise.resolve();
		expect(copied).toEqual([A]);
		expect(chip.dataset.icon).toBe('arrow-left-right');
		expect(view.state.selection.main.head).toBe(span.openTo + 1);
	});
});

describe('focus: hidden markers are atomic ranges', () => {
	it('registers each hidden marker as one atomic range', () => {
		const view = makeView(INLINE);
		const span = view.state.field(spanField).spans[0]!;
		const sets = view.state.facet(EditorView.atomicRanges).map((source) => source(view));
		const found: Array<[number, number]> = [];
		for (const set of sets) set.between(0, view.state.doc.length, (from, to) => void found.push([from, to]));
		expect(found).toEqual([
			[span.openFrom, span.openTo],
			[span.closeFrom, span.closeTo],
		]);
	});

	it('moves the cursor across a marker in one step and never stops inside it', () => {
		const view = makeView(INLINE);
		const span = view.state.field(spanField).spans[0]!;
		view.dispatch({ selection: { anchor: span.openFrom - 1 } });
		const stops: number[] = [];
		for (let i = 0; i < 4; i++) {
			cursorCharRight(view);
			stops.push(view.state.selection.main.head);
		}
		expect(stops).toEqual([span.openFrom, span.openTo, span.openTo + 1, span.openTo + 2]);

		view.dispatch({ selection: { anchor: span.closeTo + 1 } });
		const back: number[] = [];
		for (let i = 0; i < 3; i++) {
			cursorCharLeft(view);
			back.push(view.state.selection.main.head);
		}
		expect(back).toEqual([span.closeTo, span.closeFrom, span.closeFrom - 1]);
	});

	it('moves from the line before a block span to its first content line in one step', () => {
		const view = makeView(BLOCK);
		const span = view.state.field(spanField).spans[0]!;
		view.dispatch({ selection: { anchor: span.openFrom - 1 } });
		cursorCharRight(view);
		expect(view.state.selection.main.head).toBe(span.openTo + 1);
		view.dispatch({ selection: { anchor: span.closeFrom - 1 } });
		cursorCharRight(view);
		expect(view.state.selection.main.head).toBe(span.closeTo + 1);
		cursorCharLeft(view);
		expect(view.state.selection.main.head).toBe(span.closeFrom - 1);
	});

	it('has no atomic ranges in Source mode', () => {
		const view = makeView(INLINE);
		view.dispatch({ effects: setLivePreview.of(false) });
		const span = view.state.field(spanField).spans[0]!;
		view.dispatch({ selection: { anchor: span.openFrom } });
		cursorCharRight(view);
		expect(view.state.selection.main.head).toBe(span.openFrom + 1);
	});
});

describe('guardrails: boundary Backspace and marker protection', () => {
	const content = (view: EditorView) => {
		const span = view.state.field(spanField).spans[0];
		return span ? view.state.doc.sliceString(span.openTo, span.closeFrom) : null;
	};

	it('Backspace after the hidden closing marker keeps the marker and deletes the character before it', () => {
		const view = makeView(INLINE);
		const span = view.state.field(spanField).spans[0]!;
		view.dispatch({ selection: { anchor: span.closeTo } });
		deleteCharBackward(view);
		expect(view.state.field(spanField).issues).toEqual([]);
		expect(content(view)).toBe('zero-trust key rotatio');
		expect(view.state.doc.toString()).toBe(`The protocol requires ${wrap(A, 'zero-trust key rotatio')} in production.`);
		const after = view.state.field(spanField).spans[0]!;
		expect(view.state.selection.main.head).toBe(after.closeFrom);
	});

	it('Backspace at the start of the content keeps the opening marker', () => {
		const view = makeView(INLINE);
		view.dispatch({ selection: { anchor: view.state.field(spanField).spans[0]!.openTo } });
		deleteCharBackward(view);
		expect(view.state.doc.toString()).toBe(`The protocol requires${wrap(A, 'zero-trust key rotation')} in production.`);
	});

	it('Delete before a hidden marker keeps the marker', () => {
		const view = makeView(INLINE);
		const span = view.state.field(spanField).spans[0]!;
		view.dispatch({ selection: { anchor: span.closeFrom } });
		deleteCharForward(view);
		expect(view.state.doc.toString()).toBe(`The protocol requires ${wrap(A, 'zero-trust key rotation')}in production.`);
		view.dispatch({ selection: { anchor: view.state.field(spanField).spans[0]!.openFrom } });
		deleteCharForward(view);
		expect(content(view)).toBe('ero-trust key rotation');
	});

	it('Backspace passes two markers that touch', () => {
		const view = makeView(`ab${open(A)}${open(B)}cd${close(B)}${close(A)}ef`);
		const inner = view.state.field(spanField).spans[1]!;
		view.dispatch({ selection: { anchor: inner.openTo } });
		deleteCharBackward(view);
		expect(view.state.doc.toString()).toBe(`a${open(A)}${open(B)}cd${close(B)}${close(A)}ef`);
		expect(view.state.field(spanField).spans).toHaveLength(2);
	});

	it('Backspace at the first content line of a block span moves the cursor and deletes nothing', () => {
		const view = makeView(BLOCK);
		const span = view.state.field(spanField).spans[0]!;
		view.dispatch({ selection: { anchor: span.openTo + 1 } });
		deleteCharBackward(view);
		expect(view.state.doc.toString()).toBe(BLOCK);
		expect(view.state.selection.main.head).toBe(span.openFrom - 1);
		view.dispatch({ selection: { anchor: span.closeFrom - 1 } });
		deleteCharForward(view);
		expect(view.state.doc.toString()).toBe(BLOCK);
		expect(view.state.selection.main.head).toBe(span.closeTo + 1);
	});

	it('word deletion across a marker deletes the text and keeps the marker', () => {
		const view = makeView(`alpha ${wrap(A, 'beta')} gamma`);
		view.dispatch({ selection: { anchor: view.state.field(spanField).spans[0]!.openTo } });
		deleteGroupBackward(view);
		expect(view.state.field(spanField).spans).toHaveLength(1);
		expect(content(view)).toBe('beta');
		expect(view.state.doc.toString().startsWith(open(A)) || view.state.doc.toString().startsWith('alpha')).toBe(true);
	});

	it('a selection that covers part of a span deletes the text and keeps both markers', () => {
		const view = makeView(INLINE);
		const span = view.state.field(spanField).spans[0]!;
		view.dispatch({
			changes: { from: span.openTo + 4, to: span.closeTo + 4 },
			selection: { anchor: span.openTo + 4 },
			userEvent: 'delete.selection',
		});
		expect(view.state.doc.toString()).toBe(`The protocol requires ${wrap(A, 'zero')}production.`);
		expect(view.state.selection.main.head).toBe(span.openTo + 4);
	});

	it('typing over a selection that covers part of a span keeps both markers', () => {
		const view = makeView(INLINE);
		const span = view.state.field(spanField).spans[0]!;
		view.dispatch({
			changes: { from: span.openFrom - 9, to: span.openTo + 4, insert: 'X' },
			selection: { anchor: span.openFrom - 8 },
			userEvent: 'input.type',
		});
		expect(view.state.doc.toString()).toBe(`The protocol X${wrap(A, '-trust key rotation')} in production.`);
		expect(view.state.selection.main.head).toBe('The protocol X'.length);
	});

	it('a selection that covers a complete span deletes the copy', () => {
		const view = makeView(INLINE);
		const span = view.state.field(spanField).spans[0]!;
		view.dispatch({ changes: { from: span.openFrom - 1, to: span.closeTo }, userEvent: 'delete.selection' });
		expect(view.state.doc.toString()).toBe('The protocol requires in production.');
	});

	it('keeps the lines of block markers when a selection runs across them', () => {
		const view = makeView(BLOCK);
		const span = view.state.field(spanField).spans[0]!;
		view.dispatch({ changes: { from: 2, to: span.openTo + 5 }, selection: { anchor: 2 }, userEvent: 'delete.selection' });
		expect(view.state.doc.toString()).toBe(`In\n${block(A, 'ep 1\n- Step 2')}\nOutro`);
		expect(view.state.field(spanField).spans[0]!.block).toBe(true);
	});

	it('does not change undo, plugin edits, programmatic edits, or Source mode edits', () => {
		const view = makeView(INLINE);
		const span = view.state.field(spanField).spans[0]!;
		view.dispatch({ changes: { from: span.closeFrom, to: span.closeTo }, annotations: txInternal.of(true) });
		expect(view.state.field(spanField).spans).toHaveLength(0);
		undo(view);
		expect(view.state.doc.toString()).toBe(INLINE);

		view.dispatch({ changes: { from: span.closeFrom, to: span.closeTo, insert: close(A) } });
		expect(view.state.doc.toString()).toBe(INLINE);

		view.dispatch({ effects: setLivePreview.of(false) });
		view.dispatch({ selection: { anchor: span.closeTo } });
		deleteCharBackward(view);
		expect(view.state.field(spanField).spans).toHaveLength(0);
	});

	it('keeps the guarded edit in the undo history of the editor', () => {
		const view = makeView(INLINE);
		view.dispatch({ selection: { anchor: view.state.field(spanField).spans[0]!.closeTo } });
		deleteCharBackward(view);
		expect(view.state.doc.toString()).not.toBe(INLINE);
		undo(view);
		expect(view.state.doc.toString()).toBe(INLINE);
	});
});

describe('new line after a span', () => {
	function viewWithKeys(doc: string): EditorView {
		const parent = document.body.appendChild(document.createElement('div'));
		return new EditorView({
			state: EditorState.create({ doc, extensions: extensions(testHost(), [keymap.of(defaultKeymap)]) }),
			parent,
		});
	}
	const press = (view: EditorView, shiftKey: boolean) =>
		runScopeHandlers(view, new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', keyCode: 13, shiftKey }), 'editor');

	it('Enter inside a span adds a line to the span', () => {
		const view = viewWithKeys(`a ${wrap(A, 'text')} b`);
		view.dispatch({ selection: { anchor: view.state.field(spanField).spans[0]!.closeFrom } });
		press(view, false);
		expect(view.state.doc.toString()).toBe(`a ${wrap(A, 'text\n')} b`);
		view.destroy();
	});

	it('Shift+Enter inside an inline span starts a line after the span', () => {
		const view = viewWithKeys(`a ${wrap(A, 'text')} b`);
		view.dispatch({ selection: { anchor: view.state.field(spanField).spans[0]!.openTo + 2 } });
				// The Enter command of the editor also removes the space at the cursor.
press(view, true);
		expect(view.state.doc.toString()).toBe(`a ${wrap(A, 'text')}\nb`);
		const span = view.state.field(spanField).spans[0]!;
		expect(view.state.selection.main.head).toBe(span.closeTo + 1);
		expect(view.state.doc.sliceString(span.openTo, span.closeFrom)).toBe('text');
		view.destroy();
	});

	it('Shift+Enter inside a block span starts a line after the hidden marker line', () => {
		for (const doc of [BLOCK, `Intro\n${block(A, '- Step 1\n- Step 2')}`]) {
			const view = viewWithKeys(doc);
			view.dispatch({ selection: { anchor: view.state.field(spanField).spans[0]!.closeFrom - 1 } });
			press(view, true);
			const span = view.state.field(spanField).spans[0]!;
			expect(span.block).toBe(true);
			expect(view.state.doc.sliceString(span.openTo, span.closeFrom)).toBe('\n- Step 1\n- Step 2\n');
			expect(view.state.selection.main.head).toBe(span.closeTo + 1);
			expect(view.state.doc.lineAt(span.closeTo + 1).text).toBe('');
			view.dispatch({ changes: { from: span.closeTo + 1, insert: 'after' }, userEvent: 'input.type' });
			expect(view.state.doc.sliceString(span.openTo, span.closeFrom)).toBe('\n- Step 1\n- Step 2\n');
			view.destroy();
		}
	});

	it('Shift+Enter leaves only the innermost span', () => {
		const view = viewWithKeys(wrap(A, `one ${wrap(B, 'two')} three`));
		view.dispatch({ selection: { anchor: view.state.field(spanField).spans[1]!.openTo + 1 } });
		press(view, true);
		expect(view.state.doc.toString()).toBe(wrap(A, `one ${wrap(B, 'two')}\nthree`));
		view.destroy();
	});

	it('Shift+Enter outside a span keeps its standard behaviour', () => {
		const view = viewWithKeys(`ab ${wrap(A, 'text')}`);
		view.dispatch({ selection: { anchor: 1 } });
		press(view, true);
		expect(view.state.doc.toString()).toBe(`a\nb ${wrap(A, 'text')}`);
		view.destroy();
	});

	it('the command gives the same result', () => {
		const state = makeState(`a ${wrap(A, 'text')} b`);
		const span = state.field(spanField).spans[0]!;
		const inside = state.update({ selection: { anchor: span.openTo } }).state;
		const next = inside.update(planExitSpan(inside)!).state;
		expect(next.doc.toString()).toBe(`a ${wrap(A, 'text')}\n b`);
		expect(next.selection.main.head).toBe(span.closeTo + 1);
		expect(planExitSpan(state.update({ selection: { anchor: 0 } }).state)).toBeNull();
	});
});

describe('guardrails: empty-span protection in the editor', () => {
	it('shows the prompt as soon as the last character is gone', () => {
		const view = makeView(`a ${wrap(A, 'x')} b`);
		const span = view.state.field(spanField).spans[0]!;
		view.dispatch({ selection: { anchor: span.closeFrom } });
		deleteCharBackward(view);
		expect(view.state.field(spanField).spans[0]!.empty).toBe(true);
		const pill = view.dom.querySelector('.tx-empty');
		expect(pill).not.toBeNull();
		expect(Array.from(pill!.querySelectorAll('.tx-empty-action')).map((el) => el.textContent)).toEqual([
			'Unlink here',
			'Delete in all peers',
		]);
		view.dispatch({ changes: { from: view.state.field(spanField).spans[0]!.openTo, insert: 'new' }, userEvent: 'input.type' });
		expect(view.dom.querySelector('.tx-empty')).toBeNull();
	});

	it('"Unlink here" removes the markers from this note', () => {
		const view = makeView(`a ${wrap(A, '')} b`);
		(view.dom.querySelectorAll('.tx-empty-action')[0] as HTMLElement).click();
		expect(view.state.doc.toString()).toBe('a  b');
	});

	it('"Delete in all peers" goes to the host', () => {
		const asked: string[] = [];
		const view = makeView(`a ${wrap(A, '')} b`, testHost({ deleteEverywhere: (id) => asked.push(id) }));
		(view.dom.querySelectorAll('.tx-empty-action')[1] as HTMLElement).click();
		expect(asked).toEqual([A]);
		expect(view.state.doc.toString()).toBe(`a ${wrap(A, '')} b`);
	});
});

describe('clipboard: standard copy and cut give plain text', () => {
	function clipboardEvent(type: 'copy' | 'cut') {
		const data = new Map<string, string>();
		const event = new Event(type, { bubbles: true, cancelable: true }) as ClipboardEvent;
		Object.defineProperty(event, 'clipboardData', {
			value: { setData: (kind: string, value: string) => data.set(kind, value), getData: (kind: string) => data.get(kind) ?? '' },
		});
		return { event, data };
	}

	it('copies the text without the hidden markers', () => {
		const view = makeView(INLINE);
		view.dispatch({ selection: EditorSelection.single(4, view.state.doc.length) });
		const { event, data } = clipboardEvent('copy');
		view.contentDOM.dispatchEvent(event);
		expect(data.get('text/plain')).toBe('protocol requires zero-trust key rotation in production.');
		expect(event.defaultPrevented).toBe(true);
		expect(view.state.doc.toString()).toBe(INLINE);
	});

	it('copies the line without markers when there is no selection', () => {
		const view = makeView(`first\n${INLINE}\nlast`);
		view.dispatch({ selection: { anchor: 10 } });
		const { event, data } = clipboardEvent('copy');
		view.contentDOM.dispatchEvent(event);
		expect(data.get('text/plain')).toBe('The protocol requires zero-trust key rotation in production.\n');
	});

	it('cuts the text, gives plain text, and keeps a marker that the selection covers in part', () => {
		const view = makeView(INLINE);
		const span = view.state.field(spanField).spans[0]!;
		view.dispatch({ selection: EditorSelection.single(span.openTo + 4, span.closeTo + 4) });
		const { event, data } = clipboardEvent('cut');
		view.contentDOM.dispatchEvent(event);
		expect(data.get('text/plain')).toBe('-trust key rotation in ');
		expect(view.state.doc.toString()).toBe(`The protocol requires ${wrap(A, 'zero')}production.`);
	});

	it('leaves the event to the editor when no marker is in the selection, and in Source mode', () => {
		const view = makeView(INLINE);
		view.dispatch({ selection: EditorSelection.single(0, 8) });
		const first = clipboardEvent('copy');
		view.contentDOM.dispatchEvent(first.event);
		expect(first.data.has('text/plain')).toBe(false);

		view.dispatch({ effects: setLivePreview.of(false), selection: EditorSelection.single(0, view.state.doc.length) });
		const second = clipboardEvent('copy');
		view.contentDOM.dispatchEvent(second.event);
		expect(second.data.has('text/plain')).toBe(false);
	});
});

describe('command edits', () => {
	const run = (state: EditorState, plan: ReturnType<typeof planCreateSpan>) => {
		if (!plan.ok) throw new Error(plan.reason);
		return state.update(plan.spec);
	};

	it('creates an inline span from a selection inside a line', () => {
		const state = makeState('The protocol requires zero-trust key rotation in production.', [22, 45]);
		const plan = planCreateSpan(state, '8f3a9c');
		const tr = run(state, plan);
		expect(tr.state.doc.toString()).toBe(
			'The protocol requires <!-- tx:8f3a9c -->zero-trust key rotation<!-- /tx:8f3a9c --> in production.',
		);
		expect(plan.ok && plan.content).toBe('zero-trust key rotation');
		const span = tr.state.field(spanField).spans[0]!;
		expect(tr.state.selection.main.head).toBe(span.closeFrom);
		expect(tr.annotation(txInternal)).toBe(true);
		expect(tr.annotation(Transaction.userEvent)).toBe('input.tx.create');
	});

	it('creates a block span from a selection of complete lines', () => {
		const doc = 'Intro\n- Step 1: Rotate keys\n- Step 2: Invalidate sessions\nOutro';
		const from = doc.indexOf('- Step 1');
		const to = doc.indexOf('\nOutro');
		for (const end of [to, to + 1]) {
			const state = makeState(doc, [from, end]);
			const plan = planCreateSpan(state, '8f3a9c');
			const next = run(state, plan).state;
			expect(next.doc.toString()).toBe(
				'Intro\n<!-- tx:8f3a9c -->\n- Step 1: Rotate keys\n- Step 2: Invalidate sessions\n<!-- /tx:8f3a9c -->\nOutro',
			);
			expect(next.field(spanField).spans[0]!.block).toBe(true);
			expect(plan.ok && plan.content).toBe('\n- Step 1: Rotate keys\n- Step 2: Invalidate sessions\n');
		}
	});

	it('refuses an empty selection, a crossing selection, and a selection in code', () => {
		expect(planCreateSpan(makeState('text', 2), A)).toMatchObject({ ok: false });
		expect(planCreateSpan(makeState('a   b', [1, 4]), A)).toMatchObject({ ok: false });
		const state = makeState(INLINE);
		const span = state.field(spanField).spans[0]!;
		const crossing = state.update({ selection: EditorSelection.single(span.openTo + 3, span.closeTo + 5) }).state;
		expect(planCreateSpan(crossing, B)).toEqual({ ok: false, reason: 'The selection must not cross the edge of another span.' });
		const code = makeState('```\nsome code\n```', [4, 13]);
		expect(planCreateSpan(code, A)).toEqual({ ok: false, reason: 'A span cannot start or end inside code.' });
		expect(planCreateSpan(makeState('a `some code` b', [4, 8]), A)).toMatchObject({ ok: false });
	});

	it('creates a span around a complete span, and a span inside a span', () => {
		const state = makeState(INLINE);
		const span = state.field(spanField).spans[0]!;
		const around = state.update({ selection: EditorSelection.single(span.openFrom - 9, span.closeTo + 3) }).state;
		const outer = run(around, planCreateSpan(around, B)).state;
		expect(outer.field(spanField).spans.map((s) => [s.id, s.depth])).toEqual([
			[B, 0],
			[A, 1],
		]);
		const within = state.update({ selection: EditorSelection.single(span.openTo, span.openTo + 4) }).state;
		const inner = run(within, planCreateSpan(within, B)).state;
		expect(inner.field(spanField).spans.map((s) => [s.id, s.depth])).toEqual([
			[A, 0],
			[B, 1],
		]);
	});

	it('pastes an inline span at the cursor and puts the cursor after it', () => {
		const state = makeState('Peer note:  done', 11);
		const plan = planPasteSpan(state, A, 'shared text', () => false);
		const next = run(state, plan).state;
		expect(next.doc.toString()).toBe(`Peer note: ${wrap(A, 'shared text')} done`);
		expect(next.selection.main.head).toBe(next.field(spanField).spans[0]!.closeTo);
	});

	it('pastes a block span on its own lines', () => {
		const content = '\n- Step 1\n- Step 2\n';
		const middle = makeState('before after', 7);
		expect(run(middle, planPasteSpan(middle, A, content, () => false)).state.doc.toString()).toBe(
			`before \n${block(A, '- Step 1\n- Step 2')}\nafter`,
		);
		const emptyLine = makeState('before\n\nafter', 7);
		const next = run(emptyLine, planPasteSpan(emptyLine, A, content, () => false)).state;
		expect(next.doc.toString()).toBe(`before\n${block(A, '- Step 1\n- Step 2')}\nafter`);
		expect(next.field(spanField).spans[0]!.block).toBe(true);
	});

	it('refuses a paste that makes a cycle, and a paste inside code', () => {
		const state = makeState(INLINE);
		const span = state.field(spanField).spans[0]!;
		const inside = state.update({ selection: { anchor: span.openTo + 2 } }).state;
		let asked: string[] = [];
		const plan = planPasteSpan(inside, B, 'x', (around) => {
			asked = around;
			return true;
		});
		expect(plan).toEqual({ ok: false, reason: 'A span cannot contain a copy of itself.' });
		expect(asked).toEqual([A]);
		expect(planPasteSpan(makeState('`code here`', 3), A, 'x', () => false)).toMatchObject({ ok: false });
	});

	it('unlinks the span at the cursor and leaves static Markdown', () => {
		const state = makeState(INLINE);
		const span = state.field(spanField).spans[0]!;
		const plan = planUnlinkSpan(state, span.openTo + 3);
		expect(run(state, plan).state.doc.toString()).toBe('The protocol requires zero-trust key rotation in production.');
		const blockState = makeState(BLOCK);
		const blockPlan = planUnlinkSpan(blockState, blockState.field(spanField).spans[0]!.openTo + 3);
		expect(run(blockState, blockPlan).state.doc.toString()).toBe('Intro\n- Step 1\n- Step 2\nOutro');
		expect(planUnlinkSpan(state, 2)).toEqual({ ok: false, reason: 'There is no span at the cursor.' });
	});

	it('unlinks only the innermost span', () => {
		const state = makeState(wrap(A, `one ${wrap(B, 'two')} three`));
		const inner = state.field(spanField).spans[1]!;
		const next = run(state, planUnlinkSpan(state, inner.openTo + 1)).state;
		expect(next.doc.toString()).toBe(wrap(A, 'one two three'));
	});
});

// Keeps the Range import in use for type checks of the helpers above.
export type _DecoRange = Range<Decoration>;
