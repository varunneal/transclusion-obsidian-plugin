/**
 * The decision logic of the sync engine. This module has no side effects.
 *
 * Each span has one shared ("canonical") content, identified by its hash.
 * The engine looks at every copy of the span and this module decides what to do.
 */

/** What the engine knows about the copies of one span in one file. */
export interface FileObservation {
	path: string;
	/** Hash of each copy in the file, in document order. */
	hashes: string[];
	/** True for a copy with no text. An empty copy is paused and takes no part in sync. */
	empties: boolean[];
	/** The hashes that the file had after the last sync decision. */
	seen: readonly string[] | undefined;
}

export interface RecordView {
	/** Hash of the shared content. */
	hash: string;
	/** Hashes of older shared content. A copy with one of these is out of date. */
	history: readonly string[];
}

export type Decision =
	| { kind: 'none' }
	/** The shared content stays. The files in `targets` hold copies that are out of date. */
	| { kind: 'push'; targets: string[] }
	/** One new content exists. It becomes the shared content and goes to `targets`. */
	| { kind: 'adopt'; hash: string; source: string; targets: string[] }
	/** Two or more different new contents exist. Sync stops for this span. */
	| { kind: 'conflict'; paths: string[] };

/**
 * Classifies every copy and returns one decision.
 *
 * - current: the copy has the shared content.
 * - edit: the file had the shared content, and the copy now has a text that the file did not have. This is a new edit.
 * - stale: the copy has an older shared content. It is safe to overwrite.
 * - foreign: the copy has an unknown content, and the file did not have the shared content.
 */
export function decide(record: RecordView, observations: readonly FileObservation[]): Decision {
	const edits = new Map<string, string[]>();
	const foreign = new Map<string, string[]>();
	const stalePaths = new Set<string>();
	const staleHashes = new Set<string>();
	let currentCount = 0;

	const add = (map: Map<string, string[]>, hash: string, path: string) => {
		const paths = map.get(hash);
		if (paths) {
			if (!paths.includes(path)) paths.push(path);
		} else {
			map.set(hash, [path]);
		}
	};

	for (const obs of observations) {
		const wasCurrent = obs.seen?.includes(record.hash) ?? false;
		obs.hashes.forEach((hash, index) => {
			if (obs.empties[index]) return;
			if (hash === record.hash) {
				currentCount++;
			} else if (wasCurrent && !obs.seen?.includes(hash)) {
				add(edits, hash, obs.path);
			} else if (record.history.includes(hash)) {
				stalePaths.add(obs.path);
				staleHashes.add(hash);
			} else {
				add(foreign, hash, obs.path);
			}
		});
	}

	const unknown = new Set<string>([...edits.keys(), ...foreign.keys()]);

	if (unknown.size === 0) {
		if (stalePaths.size === 0) return { kind: 'none' };
		if (currentCount === 0) {
			// No copy has the shared content. Fall back to the newest older content that exists.
			for (let i = record.history.length - 1; i >= 0; i--) {
				const hash = record.history[i];
				if (hash === undefined || !staleHashes.has(hash)) continue;
				const source = observations.find((obs) => obs.hashes.some((h, k) => h === hash && !obs.empties[k]));
				if (source) return { kind: 'adopt', hash, source: source.path, targets: pathsThatDiffer(observations, hash) };
			}
		}
		return { kind: 'push', targets: [...stalePaths] };
	}

	if (unknown.size === 1 && edits.size === 1) {
		const [hash, paths] = [...edits.entries()][0] as [string, string[]];
		return { kind: 'adopt', hash, source: paths[0] as string, targets: pathsThatDiffer(observations, hash) };
	}

	const paths = new Set<string>();
	for (const list of edits.values()) list.forEach((path) => paths.add(path));
	for (const list of foreign.values()) list.forEach((path) => paths.add(path));
	if (paths.size < 2) {
		// Show the other side of the conflict too: a file that still has the shared content.
		for (const obs of observations) {
			if (obs.hashes.some((h, k) => h === record.hash && !obs.empties[k])) paths.add(obs.path);
		}
	}
	return { kind: 'conflict', paths: [...paths] };
}

function pathsThatDiffer(observations: readonly FileObservation[], hash: string): string[] {
	return observations
		.filter((obs) => obs.hashes.some((h, index) => h !== hash && !obs.empties[index]))
		.map((obs) => obs.path);
}

/**
 * Decides for a span that has no record yet.
 * All copies with text must be equal. If they differ, the plugin cannot know which is correct.
 */
export function decideNew(
	observations: readonly FileObservation[],
): { kind: 'none' } | { kind: 'create'; hash: string; source: string } | { kind: 'conflict'; hash: string; source: string; paths: string[] } {
	const byHash = new Map<string, string[]>();
	for (const obs of observations) {
		obs.hashes.forEach((hash, index) => {
			if (obs.empties[index]) return;
			const paths = byHash.get(hash) ?? [];
			if (!paths.includes(obs.path)) paths.push(obs.path);
			byHash.set(hash, paths);
		});
	}
	const first = [...byHash.entries()][0];
	if (!first) return { kind: 'none' };
	const [hash, sources] = first;
	const source = sources[0] as string;
	if (byHash.size === 1) return { kind: 'create', hash, source };
	const paths = new Set<string>();
	for (const list of byHash.values()) list.forEach((path) => paths.add(path));
	return { kind: 'conflict', hash, source, paths: [...paths] };
}
