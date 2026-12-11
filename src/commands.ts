import { Notice, type Editor } from 'obsidian';
import type { EditorView } from '@codemirror/view';
import { generateId, parseRef } from './core/ids';
import { planCreateSpan, planPasteSpan, planUnlinkSpan, spanNear } from './editor/edits';
import { planExitSpan } from './editor/exit';
import { spanField } from './editor/spanField';
import type TransclusionPlugin from './main';

/** Gets the CodeMirror view of an Obsidian editor, when the plugin extension runs in it. */
function viewOf(editor: Editor): EditorView | null {
	const view = (editor as Editor & { cm?: EditorView }).cm;
	if (!view || view.state.field(spanField, false) === undefined) {
		new Notice('Transclusion is not ready in this editor.');
		return null;
	}
	return view;
}

export function registerCommands(plugin: TransclusionPlugin): void {
	const engine = plugin.engine;

	plugin.addCommand({
		id: 'create-span',
		name: 'Create span from selection',
		editorCallback: (editor) => {
			const view = viewOf(editor);
			if (!view) return;
			const taken = (id: string) => engine.registry.get(id) !== undefined || engine.pathsOf(id).length > 0;
			const plan = planCreateSpan(view.state, generateId(taken));
			if (!plan.ok) {
				new Notice(plan.reason);
				return;
			}
			view.dispatch(plan.spec);
			void plugin.copyRef(plan.id).then(() => {
				new Notice('Span created. Reference copied: run "Paste synced span" in another note.');
			});
		},
	});

	plugin.addCommand({
		id: 'paste-span',
		name: 'Paste synced span',
		editorCallback: async (editor) => {
			const view = viewOf(editor);
			if (!view) return;
			// The in-memory reference is the fallback only when the system clipboard is not readable.
			let id: string | null;
			try {
				id = parseRef(await navigator.clipboard.readText());
			} catch {
				id = plugin.lastRef;
			}
			if (!id) {
				new Notice('The clipboard has no span reference. Select the chip of a span first.');
				return;
			}
			await engine.flushNow();
			const record = engine.registry.get(id);
			if (!record || record.deleted) {
				new Notice(`Span ${id} does not exist in this vault.`);
				return;
			}
			if (record.frozen) {
				new Notice(`Span ${id} has a conflict. Resolve the conflict before you paste a new copy.`);
				return;
			}
			const plan = planPasteSpan(view.state, id, record.content, (around) => engine.wouldCycle(id, around));
			if (!plan.ok) {
				new Notice(plan.reason);
				return;
			}
			view.dispatch(plan.spec);
		},
	});

	plugin.addCommand({
		id: 'unlink-span',
		name: 'Unlink span at cursor',
		editorCallback: (editor) => {
			const view = viewOf(editor);
			if (!view) return;
			const plan = planUnlinkSpan(view.state, view.state.selection.main.head);
			if (!plan.ok) {
				new Notice(plan.reason);
				return;
			}
			view.dispatch(plan.spec);
			new Notice('Span unlinked in this note. The text stays.');
		},
	});

	plugin.addCommand({
		id: 'exit-span',
		name: 'New line after span',
		editorCallback: (editor) => {
			const view = viewOf(editor);
			if (!view) return;
			const spec = planExitSpan(view.state);
			if (!spec) {
				new Notice('There is no span at the cursor.');
				return;
			}
			view.dispatch(spec);
		},
	});

	plugin.addCommand({
		id: 'copy-span-reference',
		name: 'Copy reference of span at cursor',
		editorCallback: (editor) => {
			const view = viewOf(editor);
			if (!view) return;
			const span = spanNear(view.state, view.state.selection.main.head);
			if (!span) {
				new Notice('There is no span at the cursor.');
				return;
			}
			void plugin.copyRef(span.id).then(() => new Notice('Copied to your clipboard'));
		},
	});

	plugin.addCommand({
		id: 'resolve-conflict-keep',
		name: 'Resolve conflict: keep this copy',
		editorCallback: (editor) => {
			const view = viewOf(editor);
			if (!view) return;
			const span = spanNear(view.state, view.state.selection.main.head);
			if (!span) {
				new Notice('There is no span at the cursor.');
				return;
			}
			if (!engine.frozenIds().has(span.id)) {
				new Notice('This span has no conflict.');
				return;
			}
			const content = view.state.doc.sliceString(span.openTo, span.closeFrom);
			if (span.empty) {
				new Notice('This copy is empty. Put the cursor in a copy that has text.');
				return;
			}
			if (engine.resolveKeep(span.id, content)) new Notice('Conflict resolved. All copies get this text.');
			else new Notice('This copy contains a copy of itself. Remove the nested copy first.');
		},
	});

	plugin.addCommand({
		id: 'rebuild-index',
		name: 'Rebuild index',
		callback: async () => {
			await engine.rebuild();
			new Notice('Transclusion index rebuilt.');
		},
	});
}
