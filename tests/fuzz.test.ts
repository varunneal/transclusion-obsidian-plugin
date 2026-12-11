import { afterEach, describe, expect, it } from 'vitest';
import type { EditorView } from '@codemirror/view';
import { undo } from '@codemirror/commands';
import { parseSpans, spanContent } from '../src/core/parser';
import { spanField } from '../src/editor/spanField';
import { destroyViews, makeRig, type, wrap, type Rig } from './helpers';

/** A small deterministic random generator, so a failure repeats with the same seed. */
function random(seed: number) {
	let state = seed >>> 0;
	return () => {
		state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
		return state / 4294967296;
	};
}

const IDS = ['aaaaaa', 'bbbbbb', 'cccccc'];
const OUTER = 'oooooo';
const SEEDS = Array.from({ length: Number(process.env.FUZZ_SEEDS ?? 8) }, (_, index) => index + 1);
const rigs: Rig[] = [];

afterEach(() => {
	for (const rig of rigs.splice(0)) rig.engine.stop();
	destroyViews();
});

/** Collects the content of every copy of every span, from editors where open and from disk elsewhere. */
function snapshot(rig: Rig, open: Map<string, EditorView>): Map<string, Set<string>> {
	const byId = new Map<string, Set<string>>();
	for (const path of rig.vault.list()) {
		const view = open.get(path);
		const text = view ? view.state.doc.toString() : rig.vault.text(path);
		for (const span of parseSpans(text).spans) {
			const set = byId.get(span.id) ?? new Set<string>();
			set.add(spanContent(text, span));
			byId.set(span.id, set);
		}
	}
	return byId;
}

describe('convergence under random edits', () => {
	for (const seed of SEEDS) {
		it(`keeps all copies equal, seed ${seed}`, async () => {
			const next = random(seed);
			const pick = <T>(items: readonly T[]): T => items[Math.floor(next() * items.length)] as T;
			const files: Record<string, string> = {};
			for (let i = 0; i < 6; i++) {
				let text = `# Note ${i}\n\n`;
				for (const id of IDS) {
					if (next() < 0.7) text += `para ${wrap(id, `text of ${id}`)} end\n\n`;
				}
				if (next() < 0.5) text += `again ${wrap(IDS[0]!, `text of ${IDS[0]}`)}\n`;
				// A span that contains another span. An edit of the inner span must reach every outer copy.
				if (next() < 0.5) text += `nested ${wrap(OUTER, `outer ${wrap(IDS[1]!, `text of ${IDS[1]}`)} tail`)}\n`;
				files[`n${i}.md`] = text;
			}
			files['all.md'] =
				IDS.map((id) => wrap(id, `text of ${id}`)).join('\n\n') +
				`\n\n${wrap(OUTER, `outer ${wrap(IDS[1]!, `text of ${IDS[1]}`)} tail`)}`;
			const rig = makeRig(files);
			rigs.push(rig);
			await rig.engine.start(undefined);
			const open = new Map<string, EditorView>();
			const paths = Object.keys(files);

			for (let step = 0; step < 60; step++) {
				const action = next();
				const path = pick(paths);
				const view = open.get(path);
				if (action < 0.2 && !view) {
					open.set(path, rig.openFile(path));
				} else if (action < 0.3 && view) {
					rig.save(view);
					rig.closeFile(view);
					open.delete(path);
				} else if (action < 0.75 && view) {
					// A user edit inside one copy in an open editor.
					const spans = view.state.field(spanField).spans;
					if (spans.length > 0) {
						const span = pick(spans);
						let offset = span.openTo + Math.floor(next() * (span.closeFrom - span.openTo + 1));
						// The cursor cannot be inside a hidden marker.
						const inMarker = spans.some(
							(other) =>
								(other.openFrom < offset && offset < other.openTo) || (other.closeFrom < offset && offset < other.closeTo),
						);
						if (inMarker) offset = span.closeFrom;
						if (next() < 0.25 && span.closeFrom - span.openTo > 3) {
							view.dispatch({ changes: { from: span.openTo, to: span.openTo + 2 }, userEvent: 'delete.selection' });
						} else if (next() < 0.1) {
							undo(view);
						} else {
							type(view, offset, pick(['x', 'yz', ' ', 'Q']));
						}
					}
				} else if (action < 0.9 && !view) {
					// An external edit of one copy in a closed file.
					const text = rig.vault.text(path);
					const span = parseSpans(text).spans[0];
					if (span) rig.vault.set(path, `${text.slice(0, span.closeFrom)}!${text.slice(span.closeFrom)}`);
				} else if (view) {
					rig.save(view);
				}
				// One change, then time for the sync, as in real use.
				await rig.settle();
				expect([...rig.engine.frozenIds()]).toEqual([]);
				for (const [id, contents] of snapshot(rig, open)) {
					expect([id, [...contents]]).toEqual([id, [[...contents][0]]]);
				}
			}

			for (const view of open.values()) rig.save(view);
			await rig.settle();
			for (const id of [...IDS, OUTER]) {
				const record = rig.engine.registry.get(id);
				const contents = snapshot(rig, new Map()).get(id);
				expect(contents?.size ?? 1).toBe(1);
				if (record && contents) {
					expect([...contents][0]).toBe(record.content);
					expect(record.history).toEqual([]);
				}
			}
			expect(rig.notices).toEqual([]);
		});
	}
});
