import type { SpanId } from './core/ids';

/** Source path, then target path, then number of links. The shape of `MetadataCache.resolvedLinks`. */
export type LinkMap = Record<string, Record<string, number>>;

export interface LinkCachePort {
	/** The live link map of Obsidian. The graph view reads it. */
	links(): LinkMap;
	/** Tells Obsidian that the links of one file changed, so that an open graph draws again. */
	notify(path: string): void;
}

type Edges = Map<string, Map<string, number>>;

/**
 * Computes one edge from each note that holds a span to each other note that holds the same span.
 * The count is the number of spans that the two notes share.
 */
export function peerEdges(occurrences: ReadonlyMap<SpanId, Iterable<{ path: string }>>): Edges {
	const edges: Edges = new Map();
	for (const copies of occurrences.values()) {
		const paths = new Set<string>();
		for (const copy of copies) paths.add(copy.path);
		if (paths.size < 2) continue;
		for (const source of paths) {
			let targets = edges.get(source);
			if (!targets) edges.set(source, (targets = new Map<string, number>()));
			for (const target of paths) {
				if (target !== source) targets.set(target, (targets.get(target) ?? 0) + 1);
			}
		}
	}
	return edges;
}

/**
 * Shows spans as links in the graph view.
 *
 * Obsidian draws the graph from `resolvedLinks`. This class adds the peer edges to that map.
 * It writes nothing to the notes. It remembers each count that it added, so that it can take the
 * count away again and leave the real links of the vault as they were.
 */
export class GraphLinks {
	private added: Edges = new Map();
	private enabled = false;

	constructor(
		private readonly cache: LinkCachePort,
		private readonly occurrences: () => ReadonlyMap<SpanId, Iterable<{ path: string }>>,
	) {}

	setEnabled(enabled: boolean): void {
		this.enabled = enabled;
		this.refresh();
	}

	/** Makes the link map agree with the span index. Call it after the index changed. */
	refresh(): void {
		const wanted: Edges = this.enabled ? peerEdges(this.occurrences()) : new Map<string, Map<string, number>>();
		const links = this.cache.links();
		const changed = new Set<string>();
		for (const source of new Set([...this.added.keys(), ...wanted.keys()])) {
			const before = this.added.get(source);
			const after = wanted.get(source);
			if (sameTargets(before, after)) continue;
			changed.add(source);
			if (before) subtract(links, source, before);
			if (after) add(links, source, after);
		}
		this.added = wanted;
		for (const path of changed) this.cache.notify(path);
	}

	/**
	 * Obsidian computed the links of one file again. The new entry has only the real links,
	 * so the peer edges of that file go in again.
	 */
	onResolve(path: string): void {
		const targets = this.added.get(path);
		if (targets) add(this.cache.links(), path, targets);
	}

	/** Obsidian moves the entry of a renamed file, with the peer edges in it. The record moves with it. */
	onRename(oldPath: string, newPath: string): void {
		const targets = this.added.get(oldPath);
		if (!targets) return;
		this.added.delete(oldPath);
		this.added.set(newPath, targets);
	}

	/** Removes every edge that this class added. */
	clear(): void {
		this.enabled = false;
		this.refresh();
	}
}

function sameTargets(a: Map<string, number> | undefined, b: Map<string, number> | undefined): boolean {
	if (!a || !b) return a === b;
	if (a.size !== b.size) return false;
	for (const [target, count] of a) if (b.get(target) !== count) return false;
	return true;
}

function add(links: LinkMap, source: string, targets: Map<string, number>): void {
	const entry = (links[source] ??= {});
	for (const [target, count] of targets) entry[target] = (entry[target] ?? 0) + count;
}

function subtract(links: LinkMap, source: string, targets: Map<string, number>): void {
	const entry = links[source];
	if (!entry) return;
	for (const [target, count] of targets) {
		const rest = (entry[target] ?? 0) - count;
		if (rest > 0) entry[target] = rest;
		else delete entry[target];
	}
}
