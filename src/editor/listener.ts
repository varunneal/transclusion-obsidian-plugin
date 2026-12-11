import { ViewPlugin, type EditorView, type ViewUpdate } from '@codemirror/view';
import { txHost } from './host';

/**
 * Reports editor life-cycle events and document changes to the sync engine.
 * The work in `update` is constant time. The engine does the sync later, after a short delay.
 */
export const syncListener = ViewPlugin.fromClass(
	class {
		constructor(readonly view: EditorView) {
			view.state.facet(txHost).onEditorOpen(view);
		}

		update(update: ViewUpdate): void {
			if (update.docChanged) update.state.facet(txHost).onEditorUpdate(update);
		}

		destroy(): void {
			this.view.state.facet(txHost).onEditorClose(this.view);
		}
	},
);
