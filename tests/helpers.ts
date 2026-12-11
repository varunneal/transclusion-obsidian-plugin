import { EditorSelection, EditorState, StateEffect, StateField, type Extension } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { history } from '@codemirror/commands';
import { transclusionExtension } from '../src/editor/extension';
import { NULL_HOST, type TxHost } from '../src/editor/host';
import { SyncEngine, type EnginePorts, type FileStat, type LiveEditor, type VaultPort } from '../src/sync/engine';

export const open = (id: string) => `<!-- tx:${id} -->`;
export const close = (id: string) => `<!-- /tx:${id} -->`;
export const wrap = (id: string, content: string) => open(id) + content + close(id);
export const block = (id: string, lines: string) => `${open(id)}\n${lines}\n${close(id)}`;

/** Stands in for the Live Preview flag of Obsidian. */
export const setLivePreview = StateEffect.define<boolean>();
export const livePreviewField = StateField.define<boolean>({
	create: () => true,
	update(value, tr) {
		for (const effect of tr.effects) if (effect.is(setLivePreview)) return effect.value;
		return value;
	},
});

export function testHost(overrides: Partial<TxHost> = {}): TxHost {
	return { ...NULL_HOST, hideMarkers: (state) => state.field(livePreviewField, false) ?? true, ...overrides };
}

export function extensions(host: TxHost = testHost(), extra: Extension[] = []): Extension[] {
	return [livePreviewField, history(), transclusionExtension(host), ...extra];
}

export function makeState(doc: string, cursor?: number | [number, number], host?: TxHost): EditorState {
	const selection =
		cursor === undefined
			? undefined
			: Array.isArray(cursor)
				? EditorSelection.single(cursor[0], cursor[1])
				: EditorSelection.cursor(cursor);
	return EditorState.create({ doc, selection, extensions: extensions(host) });
}

const mounted: EditorView[] = [];

export function makeView(doc: string, host: TxHost = testHost(), cursor?: number): EditorView {
	const parent = document.body.appendChild(document.createElement('div'));
	const view = new EditorView({
		state: EditorState.create({
			doc,
			selection: cursor === undefined ? undefined : EditorSelection.cursor(cursor),
			extensions: extensions(host),
		}),
		parent,
	});
	mounted.push(view);
	return view;
}

export function destroyViews(): void {
	for (const view of mounted.splice(0)) {
		view.destroy();
		view.dom.parentElement?.remove();
	}
}

/** An in-memory vault with change times, for the sync engine. */
export class FakeVault implements VaultPort {
	files = new Map<string, { text: string; mtime: number }>();
	reads: string[] = [];
	writes: string[] = [];
	maxParallel = 0;
	private parallel = 0;
	private clock = 1000;
	/** Called after each change, in the way Obsidian sends a "modify" event. */
	onChange: (path: string) => void = () => {};
	/** Delay of each file operation, in milliseconds. */
	latency = 0;

	set(path: string, text: string, notify = true): void {
		this.files.set(path, { text, mtime: ++this.clock });
		if (notify) this.onChange(path);
	}

	text(path: string): string {
		return this.files.get(path)?.text ?? '';
	}

	list(): string[] {
		return [...this.files.keys()];
	}

	stat(path: string): FileStat | null {
		const file = this.files.get(path);
		return file ? { mtime: file.mtime, size: file.text.length } : null;
	}

	private async io(): Promise<void> {
		this.parallel += 1;
		this.maxParallel = Math.max(this.maxParallel, this.parallel);
		await new Promise((resolve) => setTimeout(resolve, this.latency));
		this.parallel -= 1;
	}

	async read(path: string): Promise<string> {
		this.reads.push(path);
		await this.io();
		const file = this.files.get(path);
		if (!file) throw new Error(`missing ${path}`);
		return file.text;
	}

	async process(path: string, fn: (text: string) => string): Promise<string> {
		await this.io();
		const file = this.files.get(path);
		if (!file) throw new Error(`missing ${path}`);
		const next = fn(file.text);
		if (next !== file.text) {
			this.writes.push(path);
			this.set(path, next);
		}
		return next;
	}
}

export interface Rig {
	vault: FakeVault;
	engine: SyncEngine;
	notices: string[];
	live: LiveEditor[];
	host: TxHost;
	/** Opens a file in an editor. The editor document starts with the text on disk. */
	openFile(path: string, cursor?: number): EditorView;
	closeFile(view: EditorView): void;
	/** Writes the editor document to disk, in the way Obsidian saves a note. */
	save(view: EditorView): void;
	settle(): Promise<void>;
}

export function makeRig(files: Record<string, string> = {}): Rig {
	const vault = new FakeVault();
	for (const [path, text] of Object.entries(files)) vault.set(path, text, false);
	const notices: string[] = [];
	const live: LiveEditor[] = [];
	const ports: EnginePorts = {
		vault,
		liveEditors: () => live,
		notify: (message) => notices.push(message),
		requestSave: () => {},
		debounceMs: () => 200,
	};
	const engine = new SyncEngine(ports);
	vault.onChange = (path) => engine.onFileChanged(path);
	const host = testHost({
		frozenIds: () => engine.frozenIds(),
		onEditorOpen: (view) => engine.onEditorOpen(view),
		onEditorClose: (view) => engine.onEditorClose(view),
		onEditorUpdate: (update) => engine.onEditorUpdate(update),
		deleteEverywhere: (id) => engine.deleteEverywhere(id),
	});
	return {
		vault,
		engine,
		notices,
		live,
		host,
		openFile(path, cursor) {
			const view = makeView(vault.text(path), host, cursor);
			live.push({ view, path });
			return view;
		},
		closeFile(view) {
			const index = live.findIndex((editor) => editor.view === view);
			if (index >= 0) live.splice(index, 1);
			view.destroy();
		},
		save(view) {
			const editor = live.find((item) => item.view === view);
			if (editor) vault.set(editor.path, view.state.doc.toString());
		},
		settle: () => engine.whenSettled(),
	};
}

/** Types text at a position, with the annotations of a real key press. */
export function type(view: EditorView, pos: number, text: string): void {
	view.dispatch({ changes: { from: pos, insert: text }, selection: { anchor: pos + text.length }, userEvent: 'input.type' });
}

export function remove(view: EditorView, from: number, to: number, event = 'delete.selection'): void {
	view.dispatch({ changes: { from, to }, selection: { anchor: from }, userEvent: event });
}
