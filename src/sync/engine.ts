import { Transaction } from '@codemirror/state';
import type { EditorView, ViewUpdate } from '@codemirror/view';
import { hashContent } from '../core/hash';
import type { SpanId } from '../core/ids';
import { parseSpans, spanContent } from '../core/parser';
import { KeyedQueue } from '../core/queue';
import { decide, decideNew, type FileObservation } from '../core/reconcile';
import { SpanRegistry, type FreezeReason, type PersistedRecord, type SpanRecord } from '../core/registry';
import { planChanges, rewriteText, type Resolution } from '../core/rewrite';
import { syncOrigin } from '../editor/annotations';
import { setFrozen } from '../editor/host';
import { spanField } from '../editor/spanField';

export interface FileStat {
	mtime: number;
	size: number;
}

/** The file operations that the engine needs. The plugin maps them to the Obsidian vault. */
export interface VaultPort {
	/** Paths of all Markdown files. */
	list(): string[];
	stat(path: string): FileStat | null;
	read(path: string): Promise<string>;
	/** Reads a file, gives the text to `fn`, and writes the result as one atomic step. */
	process(path: string, fn: (text: string) => string): Promise<string>;
}

/** An editor that shows a file in an editing mode. Its document is newer than the file on disk. */
export interface LiveEditor {
	view: EditorView;
	path: string;
}

export interface EnginePorts {
	vault: VaultPort;
	liveEditors(): LiveEditor[];
	notify(message: string): void;
	/** Asks the plugin to save the index soon. */
	requestSave(): void;
	/** Delay between the last keystroke and the sync, in milliseconds. */
	debounceMs(): number;
}

interface SpanEntry {
	id: SpanId;
	hash: string;
	empty: boolean;
}

interface FileEntry {
	mtime: number;
	size: number;
	spans: SpanEntry[];
}

type PersistedFile = [number, number] | [number, number, Array<[SpanId, string, 0 | 1]>];

export interface PersistedIndex {
	files?: Record<string, PersistedFile>;
	spans?: Record<SpanId, PersistedRecord>;
}

interface ViewInfo {
	/** Sequence number of the last change that the user made in this editor. */
	userSeq: number;
	/** Sequence number of the last change of any origin, sync changes excluded. */
	anySeq: number;
}

const MAX_VIEW_PASSES = 5;

/**
 * Keeps all copies of each span equal.
 *
 * Inputs: editor changes, file changes, and commands.
 * Outputs: transactions for open editors and atomic rewrites for files that are not open.
 *
 * For a file in an open editor, the editor document is the truth.
 * For all other files, the last text read from disk is the truth.
 */
export class SyncEngine {
	readonly registry = new SpanRegistry();
	private readonly entries = new Map<string, FileEntry>();
	/** The hashes that each file had after the last sync decision for each span. */
	private readonly seen = new Map<string, Map<SpanId, SpanEntry[]>>();
	private readonly seenPaths = new Map<SpanId, Set<string>>();
	/** Spans whose copy in a file changed on disk and has no sync decision yet. */
	private readonly diskFresh = new Map<string, Set<SpanId>>();
	private readonly pendingWrites = new Map<string, Set<SpanId>>();
	private readonly queue: KeyedQueue;
	private readonly views = new Map<EditorView, ViewInfo>();
	private readonly dirtyIds = new Set<SpanId>();
	private readonly openedViews = new Set<EditorView>();
	private readonly pendingIds = new Set<SpanId>();
	/** Span texts from files that were read a moment ago, by hash. Saves a second read of the file. */
	private readonly recentContent = new Map<string, string>();
	private frozen: ReadonlySet<SpanId> = new Set();
	private chain: Promise<void> = Promise.resolve();
	private flushTimer: number | null = null;
	private seq = 0;
	private ready = false;
	private stopped = false;

	constructor(private readonly ports: EnginePorts) {
		this.queue = new KeyedQueue(
			(path) => this.syncFile(path),
			4,
			(path, error) => console.error(`Transclusion: could not sync ${path}`, error),
		);
	}

	// ---------------------------------------------------------------- life cycle

	/** Loads the saved index, reads the files that changed, and brings all spans in sync. */
	async start(persisted: PersistedIndex | undefined): Promise<void> {
		this.registry.load(persisted?.spans);
		this.refreshFrozen();
		const paths = new Set(this.ports.vault.list());
		for (const [path, item] of Object.entries(persisted?.files ?? {})) {
			if (!paths.has(path) || !Array.isArray(item)) continue;
			const spans: SpanEntry[] = (item[2] ?? []).map(([id, hash, empty]) => ({ id, hash, empty: empty === 1 }));
			this.entries.set(path, { mtime: item[0], size: item[1], spans });
			this.registry.setFileOccurrences(path, spans);
			for (const id of new Set(spans.map((span) => span.id))) {
				this.setSeen(path, id, spans.filter((span) => span.id === id));
			}
		}
		for (const path of paths) this.queue.enqueue(path);
		await this.queue.whenIdle();
		if (this.stopped) return;
		this.ready = true;
		for (const id of this.registry.records.keys()) this.pendingIds.add(id);
		for (const id of this.registry.occurrences.keys()) this.pendingIds.add(id);
		for (const view of this.views.keys()) this.openedViews.add(view);
		await this.flushNow();
	}

	stop(): void {
		this.stopped = true;
		this.queue.stop();
		if (this.flushTimer !== null) window.clearTimeout(this.flushTimer);
		this.flushTimer = null;
	}

	serialize(): PersistedIndex {
		const files: Record<string, PersistedFile> = {};
		for (const [path, entry] of this.entries) {
			files[path] =
				entry.spans.length === 0
					? [entry.mtime, entry.size]
					: [entry.mtime, entry.size, entry.spans.map((span) => [span.id, span.hash, span.empty ? 1 : 0])];
		}
		return { files, spans: this.registry.serialize() };
	}

	/** Reads every file again. The span records stay. */
	async rebuild(): Promise<void> {
		this.entries.clear();
		for (const path of this.ports.vault.list()) this.queue.enqueue(path);
		await this.queue.whenIdle();
		for (const id of this.registry.records.keys()) this.pendingIds.add(id);
		for (const id of this.registry.occurrences.keys()) this.pendingIds.add(id);
		await this.flushNow();
		await this.queue.whenIdle();
		await this.flushNow();
	}

	// ---------------------------------------------------------------- editor events

	onEditorOpen(view: EditorView): void {
		this.views.set(view, { userSeq: 0, anySeq: 0 });
		this.openedViews.add(view);
		this.scheduleFlush();
	}

	onEditorClose(view: EditorView): void {
		this.views.delete(view);
		this.openedViews.delete(view);
	}

	/** Records which spans an editor change touched. Runs on each change and must stay cheap. */
	onEditorUpdate(update: ViewUpdate): void {
		let local = false;
		let user = false;
		for (const tr of update.transactions) {
			if (!tr.docChanged || tr.annotation(syncOrigin)) continue;
			local = true;
			// Obsidian marks its own reloads with the "set" event.
			if (tr.annotation(Transaction.userEvent) !== 'set') user = true;
		}
		if (!local) return;

		let info = this.views.get(update.view);
		if (!info) {
			info = { userSeq: 0, anySeq: 0 };
			this.views.set(update.view, info);
		}
		this.seq += 1;
		info.anySeq = this.seq;
		if (user) info.userSeq = this.seq;

		const before = update.startState.field(spanField, false);
		const after = update.state.field(spanField, false);
		if (!after) return;
		if (before && before.version !== after.version) {
			for (const span of before.spans) this.dirtyIds.add(span.id);
			for (const span of after.spans) this.dirtyIds.add(span.id);
			for (const issue of after.issues) this.dirtyIds.add(issue.id);
		} else if (after.spans.length > 0) {
			update.changes.iterChangedRanges((_fromA, _toA, fromB, toB) => {
				for (const span of after.spans) {
					if (span.openFrom <= toB && fromB <= span.closeTo) this.dirtyIds.add(span.id);
				}
			});
		}
		if (this.dirtyIds.size > 0) this.scheduleFlush();
	}

	/** Call when panes open, close, or change mode. Checks the spans of all open editors again. */
	onLayoutChange(): void {
		for (const view of this.views.keys()) this.openedViews.add(view);
		this.scheduleFlush();
	}

	// ---------------------------------------------------------------- file events

	onFileChanged(path: string): void {
		this.queue.enqueue(path);
	}

	onFileDeleted(path: string): void {
		const ids = this.idsOfPath(path);
		this.entries.delete(path);
		this.registry.dropFileOccurrences(path);
		this.diskFresh.delete(path);
		this.pendingWrites.delete(path);
		for (const id of ids) {
			this.clearSeen(path, id);
			this.requestReconcile(id);
		}
		this.ports.requestSave();
	}

	onFileRenamed(oldPath: string, newPath: string): void {
		const entry = this.entries.get(oldPath);
		if (entry) {
			this.entries.delete(oldPath);
			this.entries.set(newPath, entry);
			this.registry.dropFileOccurrences(oldPath);
			this.registry.setFileOccurrences(newPath, entry.spans);
		}
		const seen = this.seen.get(oldPath);
		if (seen) {
			this.seen.delete(oldPath);
			this.seen.set(newPath, seen);
			for (const id of seen.keys()) {
				const paths = this.seenPaths.get(id);
				paths?.delete(oldPath);
				paths?.add(newPath);
			}
		}
		for (const map of [this.diskFresh, this.pendingWrites]) {
			const value = map.get(oldPath);
			if (value) {
				map.delete(oldPath);
				map.set(newPath, value);
			}
		}
		this.queue.rename(oldPath, newPath);
		if (!entry) this.queue.enqueue(newPath);
		this.ports.requestSave();
	}

	// ---------------------------------------------------------------- commands

	/** Runs all pending sync decisions now and waits for them. */
	async flushNow(): Promise<void> {
		if (this.flushTimer !== null) {
			window.clearTimeout(this.flushTimer);
			this.flushTimer = null;
		}
		this.collectDirty();
		this.chain = this.chain.then(() => this.drain());
		await this.chain;
	}

	/** Waits until editors and files have no pending work. For tests and for shutdown. */
	async whenSettled(): Promise<void> {
		for (let i = 0; i < 20; i++) {
			await this.flushNow();
			await this.queue.whenIdle();
			await this.chain;
			if (this.pendingIds.size === 0 && this.dirtyIds.size === 0 && this.queue.idle) return;
		}
	}

	frozenIds(): ReadonlySet<SpanId> {
		return this.frozen;
	}

	/** All files that hold a copy of the span, open editors included. */
	pathsOf(id: SpanId): string[] {
		const paths = new Set<string>([...this.registry.pathsOf(id), ...(this.seenPaths.get(id) ?? [])]);
		for (const [path, view] of this.primaryViews()) {
			const has = view.state.field(spanField, false)?.spans.some((span) => span.id === id) ?? false;
			if (has) paths.add(path);
			else paths.delete(path);
		}
		return [...paths];
	}

	/** True when a copy of `pasted` inside the spans `around` makes a span contain itself. */
	wouldCycle(pasted: SpanId, around: readonly SpanId[]): boolean {
		if (around.length === 0) return false;
		const inside = this.registry.descendants(pasted);
		return around.some((id) => id === pasted || inside.has(id));
	}

	/** Ends a conflict: `content` becomes the shared content and replaces every other copy. */
	resolveKeep(id: SpanId, content: string): boolean {
		const record = this.registry.get(id) ?? this.registry.create(id, content);
		if (this.registry.wouldCycle(id, content)) return false;
		record.frozen = null;
		record.deleted = false;
		const parents = this.registry.adopt(id, content);
		// The user selected this text. Every other text that exists now is out of date.
		const others = new Set<string>(record.history);
		for (const obs of this.observe(id, this.primaryViews())) {
			obs.hashes.forEach((hash, index) => {
				if (!obs.empties[index] && hash !== record.hash) others.add(hash);
			});
		}
		for (const occurrence of this.registry.occurrences.get(id) ?? []) {
			if (!occurrence.empty && occurrence.hash !== record.hash) others.add(occurrence.hash);
		}
		record.history = [...others];
		this.refreshFrozen();
		this.requestReconcile(id);
		for (const parent of parents) this.requestReconcile(parent);
		this.ports.requestSave();
		return true;
	}

	/** Removes the span, markers and text together, from every note. */
	deleteEverywhere(id: SpanId): void {
		const record = this.registry.get(id);
		if (!record) return;
		record.deleted = true;
		record.frozen = null;
		this.refreshFrozen();
		this.requestReconcile(id);
		this.ports.requestSave();
	}

	// ---------------------------------------------------------------- scheduling

	private scheduleFlush(): void {
		if (this.stopped) return;
		if (this.flushTimer !== null) window.clearTimeout(this.flushTimer);
		this.flushTimer = window.setTimeout(() => {
			this.flushTimer = null;
			void this.flushNow();
		}, this.ports.debounceMs());
	}

	private requestReconcile(id: SpanId): void {
		this.pendingIds.add(id);
		if (!this.ready || this.stopped) return;
		this.chain = this.chain.then(() => this.drain());
	}

	private collectDirty(): void {
		for (const id of this.dirtyIds) this.pendingIds.add(id);
		this.dirtyIds.clear();
		if (this.openedViews.size > 0) {
			const live = new Set(this.primaryViews().values());
			for (const view of this.openedViews) {
				if (!live.has(view)) continue;
				const state = view.state.field(spanField, false);
				for (const span of state?.spans ?? []) this.pendingIds.add(span.id);
				for (const issue of state?.issues ?? []) this.pendingIds.add(issue.id);
			}
			this.openedViews.clear();
		}
	}

	/** Runs the pending decisions one at a time. Inner spans go first. */
	private async drain(): Promise<void> {
		if (!this.ready) return;
		while (this.pendingIds.size > 0 && !this.stopped) {
			let next: SpanId | null = null;
			let best = Infinity;
			for (const id of this.pendingIds) {
				const height = this.registry.height(id);
				if (height < best) {
					best = height;
					next = id;
				}
			}
			if (next === null) break;
			this.pendingIds.delete(next);
			try {
				await this.reconcile(next);
			} catch (error) {
				console.error(`Transclusion: sync of span ${next} failed`, error);
			}
		}
		if (this.pendingIds.size === 0) this.recentContent.clear();
	}

	// ---------------------------------------------------------------- observation

	/** One editor for each open file: the editor that the user changed last. */
	private primaryViews(): Map<string, EditorView> {
		const best = new Map<string, { view: EditorView; info: ViewInfo }>();
		for (const { view, path } of this.ports.liveEditors()) {
			const info = this.views.get(view);
			if (!info || view.state.field(spanField, false) === undefined) continue;
			const current = best.get(path);
			if (
				!current ||
				info.userSeq > current.info.userSeq ||
				(info.userSeq === current.info.userSeq && info.anySeq > current.info.anySeq) ||
				(info.userSeq === current.info.userSeq && info.anySeq === current.info.anySeq && view.hasFocus)
			) {
				best.set(path, { view, info });
			}
		}
		const out = new Map<string, EditorView>();
		for (const [path, { view }] of best) out.set(path, view);
		return out;
	}

	private liveItems(view: EditorView, id: SpanId): SpanEntry[] {
		const state = view.state;
		const spans = state.field(spanField).spans.filter((span) => span.id === id);
		return spans.map((span) => ({
			id,
			hash: hashContent(state.doc.sliceString(span.openTo, span.closeFrom)),
			empty: span.empty,
		}));
	}

	private diskItems(path: string, id: SpanId): SpanEntry[] {
		return this.entries.get(path)?.spans.filter((span) => span.id === id) ?? [];
	}

	private observe(id: SpanId, live: Map<string, EditorView>): FileObservation[] {
		const observations: FileObservation[] = [];
		const add = (path: string, items: SpanEntry[]) => {
			if (items.length === 0) return;
			observations.push({
				path,
				hashes: items.map((item) => item.hash),
				empties: items.map((item) => item.empty),
				seen: this.seen
					.get(path)
					?.get(id)
					?.map((item) => item.hash),
			});
		};
		for (const [path, view] of live) add(path, this.liveItems(view, id));
		const closed = new Set<string>([...this.registry.pathsOf(id), ...(this.seenPaths.get(id) ?? [])]);
		for (const path of closed) {
			if (live.has(path)) continue;
			const seen = this.seen.get(path)?.get(id);
			const fresh = this.diskFresh.get(path)?.has(id) ?? false;
			add(path, fresh || !seen ? this.diskItems(path, id) : seen);
		}
		return observations;
	}

	/** Stores what each file holds now, as the base for the next decision. */
	private absorb(id: SpanId): void {
		const live = this.primaryViews();
		const paths = new Set<string>([
			...live.keys(),
			...this.registry.pathsOf(id),
			...(this.seenPaths.get(id) ?? []),
		]);
		for (const path of paths) {
			const view = live.get(path);
			if (view) {
				this.setSeen(path, id, this.liveItems(view, id));
				continue;
			}
			const fresh = this.diskFresh.get(path)?.has(id) ?? false;
			if (fresh || !this.seen.get(path)?.has(id)) this.setSeen(path, id, this.diskItems(path, id));
			if (fresh) this.diskFresh.get(path)?.delete(id);
		}
	}

	private setSeen(path: string, id: SpanId, items: SpanEntry[]): void {
		if (items.length === 0) {
			this.clearSeen(path, id);
			return;
		}
		let byId = this.seen.get(path);
		if (!byId) {
			byId = new Map();
			this.seen.set(path, byId);
		}
		// An empty copy is paused. Keep the last text that the copy had, so that new text
		// typed into it later counts as an edit of that text.
		const previous = byId.get(id);
		if (previous && previous.length === items.length) {
			items = items.map((item, index) => (item.empty ? (previous[index] ?? item) : item));
		}
		byId.set(id, items);
		let paths = this.seenPaths.get(id);
		if (!paths) {
			paths = new Set();
			this.seenPaths.set(id, paths);
		}
		paths.add(path);
	}

	private clearSeen(path: string, id: SpanId): void {
		const byId = this.seen.get(path);
		byId?.delete(id);
		if (byId && byId.size === 0) this.seen.delete(path);
		const paths = this.seenPaths.get(id);
		paths?.delete(path);
		if (paths && paths.size === 0) this.seenPaths.delete(id);
	}

	private idsOfPath(path: string): Set<SpanId> {
		const ids = new Set<SpanId>();
		for (const span of this.entries.get(path)?.spans ?? []) ids.add(span.id);
		for (const id of this.seen.get(path)?.keys() ?? []) ids.add(id);
		return ids;
	}

	/** Gets the text of the copy with `hash` from an editor or from disk. */
	private async contentFrom(
		path: string,
		id: SpanId,
		hash: string,
		live: Map<string, EditorView>,
	): Promise<string | null> {
		const view = live.get(path);
		if (view) {
			const state = view.state;
			for (const span of state.field(spanField).spans) {
				if (span.id !== id) continue;
				const content = state.doc.sliceString(span.openTo, span.closeFrom);
				if (hashContent(content) === hash) return content;
			}
			return null;
		}
		const recent = this.recentContent.get(hash);
		if (recent !== undefined) return recent;
		let text: string;
		try {
			text = await this.ports.vault.read(path);
		} catch {
			return null;
		}
		for (const span of parseSpans(text).spans) {
			if (span.id !== id) continue;
			const content = spanContent(text, span);
			if (hashContent(content) === hash) return content;
		}
		// The file changed after the last read. The change event starts a new decision.
		this.queue.enqueue(path);
		return null;
	}

	// ---------------------------------------------------------------- decisions

	private async reconcile(id: SpanId): Promise<void> {
		const live = this.primaryViews();
		const observations = this.observe(id, live);
		let record = this.registry.get(id);

		if (this.hasSelfNesting(id, live) && record && !record.frozen && !record.deleted) {
			this.freeze(record, 'cycle', []);
		}

		if (!record) {
			const decision = decideNew(observations);
			if (decision.kind !== 'none') {
				const content = await this.contentFrom(decision.source, id, decision.hash, live);
				if (content === null) return;
				if (this.registry.get(id)) {
					this.pendingIds.add(id);
					return;
				}
				record = this.registry.create(id, content);
				if (decision.kind === 'conflict') this.freeze(record, 'conflict', decision.paths);
				else if (this.registry.wouldCycle(id, content)) this.freeze(record, 'cycle', [decision.source]);
			}
			this.absorb(id);
			this.ports.requestSave();
			return;
		}

		if (observations.length === 0) {
			// No copy is left. The record has no more use.
			this.registry.remove(id);
			for (const path of [...(this.seenPaths.get(id) ?? [])]) this.clearSeen(path, id);
			this.refreshFrozen();
			this.ports.requestSave();
			return;
		}

		if (record.deleted) {
			this.push(
				id,
				observations.map((obs) => obs.path),
				live,
			);
			this.absorb(id);
			if (this.observe(id, this.primaryViews()).length === 0) this.pendingIds.add(id);
			return;
		}

		if (record.frozen) {
			const decision = decideNew(observations);
			if (decision.kind !== 'create') return;
			const content = await this.contentFrom(decision.source, id, decision.hash, live);
			if (content === null || this.registry.wouldCycle(id, content) || this.hasSelfNesting(id, live)) return;
			record.frozen = null;
			const parents = this.registry.adopt(id, content);
			record.history = [];
			this.absorb(id);
			this.refreshFrozen();
			for (const parent of parents) this.pendingIds.add(parent);
			this.ports.notify(`Transclusion: all copies of span ${id} are equal again. Sync is on.`);
			this.ports.requestSave();
			return;
		}

		const decision = decide(record, observations);
		if (decision.kind === 'push') {
			this.push(id, decision.targets, live);
		} else if (decision.kind === 'adopt') {
			const content = await this.contentFrom(decision.source, id, decision.hash, live);
			if (content === null) return;
			if (this.registry.wouldCycle(id, content)) {
				this.freeze(record, 'cycle', [decision.source]);
			} else {
				const parents = this.registry.adopt(id, content);
				this.push(id, decision.targets, live);
				for (const parent of parents) this.pendingIds.add(parent);
			}
		} else if (decision.kind === 'conflict') {
			this.freeze(record, 'conflict', decision.paths);
		}
		this.absorb(id);
		this.settle(id);
		this.ports.requestSave();
	}

	private hasSelfNesting(id: SpanId, live: Map<string, EditorView>): boolean {
		for (const view of live.values()) {
			const issues = view.state.field(spanField, false)?.issues ?? [];
			if (issues.some((issue) => issue.id === id && issue.kind === 'self-nested')) return true;
		}
		return false;
	}

	private freeze(record: SpanRecord, reason: FreezeReason, paths: string[]): void {
		if (record.frozen) return;
		record.frozen = { reason, at: Date.now() };
		this.refreshFrozen();
		const names = paths.map((path) => path.replace(/\.md$/, '').split('/').pop() ?? path);
		if (reason === 'conflict') {
			const where = names.length > 0 ? ` in ${names.slice(0, 4).join(', ')}${names.length > 4 ? ', …' : ''}` : '';
			this.ports.notify(
				`Transclusion: the copies of span ${record.id} have different text${where}. ` +
					'Sync is paused for this span. Put the cursor in the copy to keep, then run "Resolve conflict: keep this copy".',
			);
		} else {
			this.ports.notify(
				`Transclusion: span ${record.id} would contain a copy of itself. ` +
					'Sync is paused for this span. Remove the nested copy to continue.',
			);
		}
		this.ports.requestSave();
	}

	private refreshFrozen(): void {
		const next = new Set<SpanId>();
		for (const record of this.registry.records.values()) if (record.frozen) next.add(record.id);
		const same = next.size === this.frozen.size && [...next].every((id) => this.frozen.has(id));
		if (same) return;
		this.frozen = next;
		for (const view of this.views.keys()) {
			try {
				view.dispatch({ effects: setFrozen.of(next) });
			} catch {
				// The editor is gone. Its next state reads the set from the host.
			}
		}
	}

	/** Clears the list of older contents when every copy on disk and in editors is current. */
	private settle(id: SpanId): void {
		const record = this.registry.get(id);
		if (!record || record.history.length === 0) return;
		for (const occurrence of this.registry.occurrences.get(id) ?? []) {
			if (!occurrence.empty && occurrence.hash !== record.hash) return;
		}
		for (const view of this.primaryViews().values()) {
			for (const item of this.liveItems(view, id)) {
				if (!item.empty && item.hash !== record.hash) return;
			}
		}
		record.history = [];
		this.ports.requestSave();
	}

	// ---------------------------------------------------------------- writes

	/** The rule for one copy: leave it, replace its content, or remove it. */
	private resolveCopy(id: SpanId, hash: string, empty: boolean): Resolution {
		const record = this.registry.get(id);
		if (!record || record.frozen) return null;
		if (record.deleted) return 'delete';
		if (empty || hash === record.hash) return null;
		// Only a copy with a known older content is safe to overwrite.
		if (record.history.includes(hash)) return { content: record.content };
		return null;
	}

	private push(id: SpanId, targets: readonly string[], live: Map<string, EditorView>): void {
		for (const path of targets) {
			const view = live.get(path);
			if (view) {
				this.applyToView(view, id);
				continue;
			}
			let ids = this.pendingWrites.get(path);
			if (!ids) {
				ids = new Set();
				this.pendingWrites.set(path, ids);
			}
			ids.add(id);
			this.queue.enqueue(path);
		}
	}

	/**
	 * Open-pane sync. The transaction has the sync annotation, stays out of the undo history,
	 * and sets no selection and no scroll target, so the peer editor keeps its cursor and its scroll position.
	 */
	private applyToView(view: EditorView, id: SpanId): void {
		for (let pass = 0; pass < MAX_VIEW_PASSES; pass++) {
			const state = view.state;
			const changes = planChanges(
				{ slice: (from, to) => state.doc.sliceString(from, to) },
				state.field(spanField).spans,
				(spanId, _content, hash, empty) => (spanId === id ? this.resolveCopy(spanId, hash, empty) : null),
			);
			if (changes.length === 0) return;
			try {
				view.dispatch({
					changes,
					annotations: [syncOrigin.of(true), Transaction.addToHistory.of(false), Transaction.remote.of(true)],
					scrollIntoView: false,
				});
			} catch (error) {
				console.error('Transclusion: could not update an open editor', error);
				return;
			}
		}
	}

	/** Background disk sync for one file: write pending span updates, or read a changed file. */
	private async syncFile(path: string): Promise<void> {
		if (this.stopped) return;
		const vault = this.ports.vault;
		let stat = vault.stat(path);
		if (!stat) {
			if (this.entries.has(path) || this.seen.has(path)) this.onFileDeleted(path);
			return;
		}
		const isLive = this.primaryViews().has(path);
		const ids = this.pendingWrites.get(path);
		let text: string;
		if (ids && ids.size > 0 && !isLive) {
			this.pendingWrites.delete(path);
			text = await vault.process(path, (current) =>
				rewriteText(current, (spanId, _content, hash, empty) =>
					ids.has(spanId) ? this.resolveCopy(spanId, hash, empty) : null,
				),
			);
			stat = vault.stat(path) ?? stat;
		} else {
			// An open editor gets its updates as transactions.
			if (isLive) this.pendingWrites.delete(path);
			const entry = this.entries.get(path);
			if (entry && entry.mtime === stat.mtime && entry.size === stat.size) return;
			text = await vault.read(path);
			stat = vault.stat(path) ?? stat;
		}
		if (this.stopped) return;
		this.ingest(path, text, stat);
	}

	/** Records the spans of a text that was read from or written to disk. */
	private ingest(path: string, text: string, stat: FileStat): void {
		const parsed = parseSpans(text);
		const spans: SpanEntry[] = parsed.spans.map((span) => {
			const content = spanContent(text, span);
			const hash = hashContent(content);
			if (this.registry.get(span.id)?.hash !== hash) this.recentContent.set(hash, content);
			return { id: span.id, hash, empty: content.trim().length === 0 };
		});
		const ids = this.idsOfPath(path);
		for (const span of spans) ids.add(span.id);
		this.entries.set(path, { mtime: stat.mtime, size: stat.size, spans });
		this.registry.setFileOccurrences(path, spans);

		const isLive = this.primaryViews().has(path);
		for (const id of ids) {
			const now = spans.filter((span) => span.id === id);
			const seen = this.seen.get(path)?.get(id) ?? [];
			const same = now.length === seen.length && now.every((item, index) => item.hash === seen[index]?.hash);
			if (same && now.length > 0 && this.registry.get(id)) {
				this.settle(id);
				continue;
			}
			if (isLive) {
				// The editor document decides for an open file. The disk text only confirms it.
				this.settle(id);
				this.requestReconcile(id);
				continue;
			}
			let fresh = this.diskFresh.get(path);
			if (!fresh) {
				fresh = new Set();
				this.diskFresh.set(path, fresh);
			}
			fresh.add(id);
			this.requestReconcile(id);
		}
		for (const issue of parsed.issues) {
			const record = this.registry.get(issue.id);
			if (issue.kind === 'self-nested' && record && !record.frozen && !record.deleted) {
				this.freeze(record, 'cycle', [path]);
			}
		}
		this.ports.requestSave();
	}
}
