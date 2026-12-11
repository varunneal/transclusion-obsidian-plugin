import { Facet, StateEffect, StateField, type EditorState } from '@codemirror/state';
import type { EditorView, ViewUpdate } from '@codemirror/view';
import type { SpanId } from '../core/ids';

/** The services that the editor extension gets from the plugin. */
export interface TxHost {
	/** True when the editor hides markers (Live Preview). False in Source mode. */
	hideMarkers(state: EditorState): boolean;
	/** Identifiers of the spans whose sync is frozen at this time. */
	frozenIds(): ReadonlySet<SpanId>;
	onEditorOpen(view: EditorView): void;
	onEditorClose(view: EditorView): void;
	onEditorUpdate(update: ViewUpdate): void;
	/** Copies the reference of a span. Resolves to true when the clipboard has the reference. */
	copyRef(id: SpanId): Promise<boolean>;
	/** Draws an icon of the Obsidian icon set in an element. */
	setIcon(el: HTMLElement, icon: string): void;
	/** Short text for the chip tooltip, for example the number of notes. */
	describe(id: SpanId): string;
	deleteEverywhere(id: SpanId): void;
}

const NO_FROZEN: ReadonlySet<SpanId> = new Set();

export const NULL_HOST: TxHost = {
	hideMarkers: () => true,
	frozenIds: () => NO_FROZEN,
	onEditorOpen: () => {},
	onEditorClose: () => {},
	onEditorUpdate: () => {},
	copyRef: () => Promise.resolve(false),
	setIcon: (el, icon) => {
		el.dataset.icon = icon;
	},
	describe: () => '',
	deleteEverywhere: () => {},
};

export const txHost = Facet.define<TxHost, TxHost>({
	combine: (values) => values[0] ?? NULL_HOST,
});

/** Tells an editor that the set of frozen spans changed. */
export const setFrozen = StateEffect.define<ReadonlySet<SpanId>>();

/** Tells an editor to build its decorations again, for example after a mode change. */
export const refreshDecorations = StateEffect.define<null>();

export const frozenField = StateField.define<ReadonlySet<SpanId>>({
	create: (state) => state.facet(txHost).frozenIds(),
	update(value, tr) {
		for (const effect of tr.effects) if (effect.is(setFrozen)) return effect.value;
		return value;
	},
});
