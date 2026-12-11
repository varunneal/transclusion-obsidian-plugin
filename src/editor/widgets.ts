import { EditorView, WidgetType } from '@codemirror/view';
import type { SpanId } from '../core/ids';
import { unlinkChanges } from '../core/rewrite';
import { txInternal } from './annotations';
import { txHost } from './host';
import { spanField } from './spanField';

/** Icon names from the Obsidian icon set (Lucide). */
export const ICON_SPAN = 'arrow-left-right';
export const ICON_FROZEN = 'alert-triangle';

/** The chip at the trailing edge of the active span. A click copies the span reference. */
export class ChipWidget extends WidgetType {
	constructor(
		readonly id: SpanId,
		readonly frozen: boolean,
	) {
		super();
	}

	eq(other: ChipWidget): boolean {
		return other.id === this.id && other.frozen === this.frozen;
	}

	toDOM(view: EditorView): HTMLElement {
		const host = view.state.facet(txHost);
		const restIcon = this.frozen ? ICON_FROZEN : ICON_SPAN;
		const chip = createSpan({
			cls: this.frozen ? 'tx-chip tx-chip-frozen' : 'tx-chip',
			attr: { role: 'button', contenteditable: 'false' },
		});
		host.setIcon(chip, restIcon);
		const label = () => {
			const detail = host.describe(this.id);
			const base = this.frozen ? 'Sync is paused for this span. Copy span reference' : 'Copy span reference';
			chip.setAttribute('aria-label', detail ? `${base} · ${detail}` : base);
		};
		label();
		chip.addEventListener('mouseenter', label);
		chip.addEventListener('mousedown', (event) => event.preventDefault());
		chip.addEventListener('click', (event) => {
			event.preventDefault();
			event.stopPropagation();
			// The host shows the confirmation as a notice. The chip does not change.
			void host.copyRef(this.id);
		});
		return chip;
	}

	ignoreEvent(): boolean {
		return true;
	}
}

/**
 * The prompt for a span with no text.
 * Sync is paused for an empty span until the user selects one of the two actions or types new text.
 */
export class EmptySpanWidget extends WidgetType {
	constructor(readonly id: SpanId) {
		super();
	}

	eq(other: EmptySpanWidget): boolean {
		return other.id === this.id;
	}

	toDOM(view: EditorView): HTMLElement {
		const pill = createSpan({ cls: 'tx-empty', attr: { contenteditable: 'false' } });
		view.state.facet(txHost).setIcon(pill.createSpan({ cls: 'tx-empty-icon' }), ICON_SPAN);
		pill.createSpan({ cls: 'tx-empty-label', text: 'Empty span' });

		const button = (title: string, hint: string, extraClass: string, run: () => void) => {
			const el = pill.createSpan({
				cls: `tx-empty-action ${extraClass}`.trim(),
				text: title,
				attr: { role: 'button', 'aria-label': hint },
			});
			el.addEventListener('mousedown', (event) => event.preventDefault());
			el.addEventListener('click', (event) => {
				event.preventDefault();
				event.stopPropagation();
				run();
			});
		};

		button('Unlink here', 'Remove the span from this note only', '', () => {
			const pos = view.posAtDOM(pill);
			const spans = view.state.field(spanField).spans.filter((span) => span.id === this.id && span.empty);
			const span = spans.find((candidate) => candidate.openFrom <= pos && pos <= candidate.closeTo) ?? spans[0];
			if (!span) return;
			view.dispatch({ changes: unlinkChanges(span), annotations: txInternal.of(true), userEvent: 'delete.tx.unlink' });
		});
		button('Delete in all peers', 'Remove the span and its text from every note', 'tx-empty-danger', () => {
			view.state.facet(txHost).deleteEverywhere(this.id);
		});
		return pill;
	}

	ignoreEvent(): boolean {
		return true;
	}
}
