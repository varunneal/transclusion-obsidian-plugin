import { MarkdownView, Notice, Plugin, TFile, editorLivePreviewField, setIcon } from 'obsidian';
import type { EditorView } from '@codemirror/view';
import { registerCommands } from './commands';
import { formatRef, type SpanId } from './core/ids';
import { transclusionExtension } from './editor/extension';
import type { TxHost } from './editor/host';
import { createReadingViewFix } from './reading';
import { TransclusionSettingTab, normalizeSettings, type TransclusionSettings } from './settings';
import { SyncEngine, type LiveEditor, type PersistedIndex, type VaultPort } from './sync/engine';
import { GraphToggle } from './graphToggle';
import { GraphLinks } from './links';
import { ConfirmModal } from './ui/confirm';

interface PersistedData {
	version: 1;
	settings: TransclusionSettings;
	index: PersistedIndex;
}

const SAVE_DELAY_MS = 3000;
const NOTICE_MS = 12000;
const LINKS_DELAY_MS = 100;

export default class TransclusionPlugin extends Plugin {
	settings!: TransclusionSettings;
	engine!: SyncEngine;
	/** The last reference that the plugin copied. Used when the system clipboard is not readable. */
	lastRef: SpanId | null = null;
	private saveTimer: number | null = null;
	graphLinks!: GraphLinks;
	private linksTimer: number | null = null;
	private graphToggle!: GraphToggle;

	async onload(): Promise<void> {
		const data = (await this.loadData()) as Partial<PersistedData> | null;
		this.settings = normalizeSettings(data?.settings);

		this.engine = new SyncEngine({
			vault: this.vaultPort(),
			liveEditors: () => this.liveEditors(),
			notify: (message) => new Notice(message, NOTICE_MS),
			requestSave: () => this.requestSave(),
			debounceMs: () => this.settings.syncDelayMs,
		});

		const { metadataCache } = this.app;
		this.graphLinks = new GraphLinks(
			{
				links: () => metadataCache.resolvedLinks,
				notify: (path) => {
					const file = this.app.vault.getAbstractFileByPath(path);
					if (file instanceof TFile) metadataCache.trigger('resolve', file);
				},
			},
			() => this.engine.registry.occurrences,
		);
		// Many files change the index at startup. One refresh after the burst is sufficient.
		this.engine.registry.onOccurrencesChanged = () => {
			if (this.linksTimer !== null) return;
			this.linksTimer = window.setTimeout(() => {
				this.linksTimer = null;
				this.graphLinks.refresh();
			}, LINKS_DELAY_MS);
		};
		this.registerEvent(metadataCache.on('resolve', (file) => this.graphLinks.onResolve(file.path)));
		this.register(() => this.graphLinks.clear());
		this.graphToggle = new GraphToggle(
			this.app,
			() => this.settings.graphLinks,
			(value) => void this.setGraphLinks(value),
		);
		this.register(() => this.graphToggle.detach());

		this.registerEditorExtension(transclusionExtension(this.host()));
		this.registerMarkdownPostProcessor(createReadingViewFix(this.app));
		registerCommands(this);
		this.addSettingTab(new TransclusionSettingTab(this.app, this));

		this.app.workspace.onLayoutReady(() => {
			const { vault, workspace } = this.app;
			const changed = (file: unknown) => {
				if (file instanceof TFile && file.extension === 'md') this.engine.onFileChanged(file.path);
			};
			this.registerEvent(vault.on('modify', changed));
			this.registerEvent(vault.on('create', changed));
			this.registerEvent(
				vault.on('delete', (file) => {
					if (file instanceof TFile && file.extension === 'md') this.engine.onFileDeleted(file.path);
				}),
			);
			this.registerEvent(
				vault.on('rename', (file, oldPath) => {
					if (!(file instanceof TFile)) return;
					this.graphLinks.onRename(oldPath, file.path);
					const wasMarkdown = oldPath.endsWith('.md');
					const isMarkdown = file.extension === 'md';
					if (wasMarkdown && isMarkdown) this.engine.onFileRenamed(oldPath, file.path);
					else if (wasMarkdown) this.engine.onFileDeleted(oldPath);
					else if (isMarkdown) this.engine.onFileChanged(file.path);
				}),
			);
			this.graphLinks.setEnabled(this.settings.graphLinks);
			this.registerEvent(workspace.on('layout-change', () => {
				this.engine.onLayoutChange();
				this.graphToggle.attach();
			}));
			this.registerEvent(workspace.on('active-leaf-change', () => this.graphToggle.attach()));
			this.graphToggle.attach();
			void this.engine.start(data?.index).catch((error) => {
				console.error('Transclusion: the startup index failed', error);
			});
		});
	}

	onunload(): void {
		this.engine.stop();
		if (this.linksTimer !== null) window.clearTimeout(this.linksTimer);
		this.linksTimer = null;
		this.engine.registry.onOccurrencesChanged = null;
		if (this.saveTimer !== null) window.clearTimeout(this.saveTimer);
		this.saveTimer = null;
		void this.saveNow();
	}

	/** Changes the "Show spans in the graph" setting from the settings tab or from a graph view. */
	async setGraphLinks(value: boolean): Promise<void> {
		this.settings.graphLinks = value;
		this.graphLinks.setEnabled(value);
		this.graphToggle.sync();
		await this.saveNow();
	}

	async saveNow(): Promise<void> {
		const data: PersistedData = { version: 1, settings: this.settings, index: this.engine.serialize() };
		await this.saveData(data);
	}

	private requestSave(): void {
		if (this.saveTimer !== null) return;
		this.saveTimer = window.setTimeout(() => {
			this.saveTimer = null;
			void this.saveNow();
		}, SAVE_DELAY_MS);
	}

	/** Puts the reference of a span on the clipboard and keeps it for "Paste synced span". */
	async copyRef(id: SpanId): Promise<boolean> {
		this.lastRef = id;
		try {
			await navigator.clipboard.writeText(formatRef(id));
		} catch {
			// The plugin still has the reference in memory, so the paste command works.
		}
		return true;
	}

	private host(): TxHost {
		return {
			hideMarkers: (state) => state.field(editorLivePreviewField, false) ?? false,
			frozenIds: () => this.engine.frozenIds(),
			onEditorOpen: (view) => this.engine.onEditorOpen(view),
			onEditorClose: (view) => this.engine.onEditorClose(view),
			onEditorUpdate: (update) => this.engine.onEditorUpdate(update),
			copyRef: async (id) => {
				const ok = await this.copyRef(id);
				if (ok) new Notice('Copied to your clipboard');
				return ok;
			},
			setIcon: (el, icon) => setIcon(el, icon),
			describe: (id) => {
				const count = this.engine.pathsOf(id).length;
				return count === 1 ? 'in 1 note' : `in ${count} notes`;
			},
			deleteEverywhere: (id) => {
				const count = this.engine.pathsOf(id).length;
				new ConfirmModal(
					this.app,
					'Delete span in all peers',
					`This removes the span and its text from ${count === 1 ? '1 note' : `${count} notes`}. ` +
						'Undo does not restore the text in the other notes.',
					'Delete',
					() => this.engine.deleteEverywhere(id),
				).open();
			},
		};
	}

	/** The editors that show a Markdown file in Source mode or Live Preview. */
	private liveEditors(): LiveEditor[] {
		const editors: LiveEditor[] = [];
		this.app.workspace.iterateAllLeaves((leaf) => {
			const view = leaf.view;
			if (!(view instanceof MarkdownView) || !view.file || view.getMode() !== 'source') return;
			const cm = (view.editor as typeof view.editor & { cm?: EditorView }).cm;
			if (cm) editors.push({ view: cm, path: view.file.path });
		});
		return editors;
	}

	private vaultPort(): VaultPort {
		const vault = this.app.vault;
		const fileAt = (path: string): TFile => {
			const file = vault.getAbstractFileByPath(path);
			if (!(file instanceof TFile)) throw new Error(`No file at ${path}`);
			return file;
		};
		return {
			list: () => vault.getMarkdownFiles().map((file) => file.path),
			stat: (path) => {
				const file = vault.getAbstractFileByPath(path);
				return file instanceof TFile ? { mtime: file.stat.mtime, size: file.stat.size } : null;
			},
			read: (path) => vault.read(fileAt(path)),
			process: (path, fn) => vault.process(fileAt(path), fn),
		};
	}
}
