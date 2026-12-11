import { hashContent } from './hash';
import type { SpanId } from './ids';
import { nestedIds } from './parser';
import { rewriteText } from './rewrite';

export type FreezeReason = 'conflict' | 'cycle';

/** Where one copy of a span is. `index` counts the copies of the span in the file. */
export interface SpanOccurrence {
	path: string;
	index: number;
	hash: string;
	empty: boolean;
}

/** The shared state of one span. */
export interface SpanRecord {
	id: SpanId;
	/** The shared content that every copy must have. */
	content: string;
	/** Hash of `content`. The spec calls this value `lastSyncedHash`. */
	hash: string;
	/** Hashes of older shared content that some copy can still have. */
	history: string[];
	frozen: { reason: FreezeReason; at: number } | null;
	/** The user deleted the span in all notes. Remove every copy. */
	deleted: boolean;
}

export interface PersistedRecord {
	c: string;
	h?: string[];
	z?: FreezeReason;
	d?: 1;
}

const HISTORY_LIMIT = 64;

/**
 * Holds the records of all spans and the nesting relations between them.
 * `occurrences` is the startup index from the spec: span identifier to the set of its copies.
 */
export class SpanRegistry {
	readonly records = new Map<SpanId, SpanRecord>();
	readonly occurrences = new Map<SpanId, Set<SpanOccurrence>>();
	/** Called after the list of copies changed. */
	onOccurrencesChanged: (() => void) | null = null;
	private children = new Map<SpanId, Set<SpanId>>();
	private parents = new Map<SpanId, Set<SpanId>>();

	get(id: SpanId): SpanRecord | undefined {
		return this.records.get(id);
	}

	create(id: SpanId, content: string): SpanRecord {
		const record: SpanRecord = {
			id,
			content,
			hash: hashContent(content),
			history: [],
			frozen: null,
			deleted: false,
		};
		this.records.set(id, record);
		this.linkChildren(id, content);
		return record;
	}

	remove(id: SpanId): void {
		this.records.delete(id);
		this.unlinkChildren(id);
	}

	/**
	 * Makes `content` the shared content of a span, then updates every span that contains it.
	 * Returns the identifiers of the containing spans that changed, nearest first.
	 */
	adopt(id: SpanId, content: string): SpanId[] {
		const record = this.records.get(id);
		if (!record) return [];
		this.setContent(record, content);
		return this.cascade(id, new Set([id]));
	}

	private setContent(record: SpanRecord, content: string): void {
		const hash = hashContent(content);
		if (hash === record.hash) {
			record.content = content;
			return;
		}
		record.history = record.history.filter((old) => old !== hash);
		record.history.push(record.hash);
		if (record.history.length > HISTORY_LIMIT) record.history.splice(0, record.history.length - HISTORY_LIMIT);
		record.content = content;
		record.hash = hash;
		this.unlinkChildren(record.id);
		this.linkChildren(record.id, content);
	}

	/** Bottom-up propagation: a change in a span changes the content of each span around it. */
	private cascade(id: SpanId, visited: Set<SpanId>): SpanId[] {
		const changed: SpanId[] = [];
		for (const parentId of [...(this.parents.get(id) ?? [])]) {
			if (visited.has(parentId)) continue;
			const parent = this.records.get(parentId);
			if (!parent || parent.frozen || parent.deleted) continue;
			const next = rewriteText(parent.content, (childId, _content, hash, empty) => {
				const child = this.records.get(childId);
				if (!child || child.frozen || empty) return null;
				if (child.deleted) return 'delete';
				return hash === child.hash ? null : { content: child.content };
			});
			if (next === parent.content) continue;
			visited.add(parentId);
			this.setContent(parent, next);
			changed.push(parentId, ...this.cascade(parentId, visited));
		}
		return changed;
	}

	/** True when `content` as the new content of `id` makes a span contain itself. */
	wouldCycle(id: SpanId, content: string): boolean {
		const inside = nestedIds(content);
		if (inside.has(id)) return true;
		for (const child of inside) {
			if (this.descendants(child).has(id)) return true;
		}
		return false;
	}

	/** All spans nested at any depth in the shared content of `id`. */
	descendants(id: SpanId): Set<SpanId> {
		const found = new Set<SpanId>();
		const walk = (current: SpanId) => {
			for (const child of this.children.get(current) ?? []) {
				if (found.has(child)) continue;
				found.add(child);
				walk(child);
			}
		};
		walk(id);
		return found;
	}

	/** Number of containing levels below a span. Used to sync inner spans first. */
	height(id: SpanId): number {
		return this.descendants(id).size;
	}

	private linkChildren(id: SpanId, content: string): void {
		const kids = nestedIds(content);
		kids.delete(id);
		if (kids.size === 0) return;
		this.children.set(id, kids);
		for (const kid of kids) {
			const set = this.parents.get(kid) ?? new Set<SpanId>();
			set.add(id);
			this.parents.set(kid, set);
		}
	}

	private unlinkChildren(id: SpanId): void {
		for (const kid of this.children.get(id) ?? []) this.parents.get(kid)?.delete(id);
		this.children.delete(id);
	}

	/** Replaces the copies listed for one file. */
	setFileOccurrences(path: string, spans: ReadonlyArray<{ id: SpanId; hash: string; empty: boolean }>): void {
		this.dropFileOccurrences(path);
		const counters = new Map<SpanId, number>();
		for (const span of spans) {
			const index = counters.get(span.id) ?? 0;
			counters.set(span.id, index + 1);
			const set = this.occurrences.get(span.id) ?? new Set<SpanOccurrence>();
			set.add({ path, index, hash: span.hash, empty: span.empty });
			this.occurrences.set(span.id, set);
		}
		this.onOccurrencesChanged?.();
	}

	dropFileOccurrences(path: string): void {
		for (const [id, set] of this.occurrences) {
			for (const occurrence of set) if (occurrence.path === path) set.delete(occurrence);
			if (set.size === 0) this.occurrences.delete(id);
		}
		this.onOccurrencesChanged?.();
	}

	pathsOf(id: SpanId): string[] {
		const paths = new Set<string>();
		for (const occurrence of this.occurrences.get(id) ?? []) paths.add(occurrence.path);
		return [...paths];
	}

	serialize(): Record<SpanId, PersistedRecord> {
		const out: Record<SpanId, PersistedRecord> = {};
		for (const record of this.records.values()) {
			const item: PersistedRecord = { c: record.content };
			if (record.history.length > 0) item.h = record.history;
			if (record.frozen) item.z = record.frozen.reason;
			if (record.deleted) item.d = 1;
			out[record.id] = item;
		}
		return out;
	}

	load(data: Record<SpanId, PersistedRecord> | undefined): void {
		this.records.clear();
		this.children.clear();
		this.parents.clear();
		for (const [id, item] of Object.entries(data ?? {})) {
			if (typeof item?.c !== 'string') continue;
			const record = this.create(id, item.c);
			record.history = Array.isArray(item.h) ? item.h.filter((h) => typeof h === 'string') : [];
			record.frozen = item.z ? { reason: item.z, at: 0 } : null;
			record.deleted = item.d === 1;
		}
	}
}
