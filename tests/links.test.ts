import { describe, expect, it } from 'vitest';
import { SpanRegistry } from '../src/core/registry';
import { GraphLinks, peerEdges, type LinkMap } from '../src/links';

const A = 'aaaaaa';
const B = 'bbbbbb';
const span = (id: string) => ({ id, hash: 'h', empty: false });

function rig(real: LinkMap = {}) {
	const links: LinkMap = structuredClone(real);
	const state = { links };
	const notified: string[] = [];
	const registry = new SpanRegistry();
	const graph = new GraphLinks(
		{ links: () => state.links, notify: (path) => notified.push(path) },
		() => registry.occurrences,
	);
	registry.onOccurrencesChanged = () => graph.refresh();
	return { state, notified, registry, graph };
}

describe('peerEdges', () => {
	it('links each note to each other note that holds the same span', () => {
		const registry = new SpanRegistry();
		registry.setFileOccurrences('a.md', [span(A), span(A), span(B)]);
		registry.setFileOccurrences('b.md', [span(A), span(B)]);
		registry.setFileOccurrences('c.md', [span(A)]);
		registry.setFileOccurrences('d.md', [span('cccccc')]);
		const edges = Object.fromEntries([...peerEdges(registry.occurrences)].map(([k, v]) => [k, Object.fromEntries(v)]));
		expect(edges).toEqual({
			'a.md': { 'b.md': 2, 'c.md': 1 },
			'b.md': { 'a.md': 2, 'c.md': 1 },
			'c.md': { 'a.md': 1, 'b.md': 1 },
		});
	});
});

describe('GraphLinks', () => {
	it('adds peer edges next to the real links and removes them again', () => {
		const real = { 'a.md': { 'b.md': 1, 'x.md': 3 }, 'b.md': {} };
		const { state, registry, graph, notified } = rig(real);
		graph.setEnabled(true);
		registry.setFileOccurrences('a.md', [span(A)]);
		expect(state.links).toEqual(real);
		registry.setFileOccurrences('b.md', [span(A)]);
		expect(state.links).toEqual({ 'a.md': { 'b.md': 2, 'x.md': 3 }, 'b.md': { 'a.md': 1 } });
		expect(notified.sort()).toEqual(['a.md', 'b.md']);
		registry.dropFileOccurrences('b.md');
		expect(state.links).toEqual(real);
		registry.setFileOccurrences('b.md', [span(A)]);
		graph.clear();
		expect(state.links).toEqual(real);
	});

	it('does nothing while the setting is off', () => {
		const { state, registry, graph, notified } = rig();
		registry.setFileOccurrences('a.md', [span(A)]);
		registry.setFileOccurrences('b.md', [span(A)]);
		expect(state.links).toEqual({});
		expect(notified).toEqual([]);
		graph.setEnabled(true);
		expect(state.links).toEqual({ 'a.md': { 'b.md': 1 }, 'b.md': { 'a.md': 1 } });
		graph.setEnabled(false);
		expect(state.links).toEqual({ 'a.md': {}, 'b.md': {} });
	});

	it('adds the edges again after Obsidian computed the links of a file again', () => {
		const { state, registry, graph, notified } = rig({ 'a.md': { 'x.md': 1 } });
		graph.setEnabled(true);
		registry.setFileOccurrences('a.md', [span(A)]);
		registry.setFileOccurrences('b.md', [span(A)]);
		notified.length = 0;
		// Obsidian replaces the entry with a new object that has only the real links.
		state.links['a.md'] = { 'x.md': 1, 'y.md': 1 };
		graph.onResolve('a.md');
		expect(state.links['a.md']).toEqual({ 'x.md': 1, 'y.md': 1, 'b.md': 1 });
		expect(notified).toEqual([]);
		graph.onResolve('other.md');
		graph.clear();
		expect(state.links).toEqual({ 'a.md': { 'x.md': 1, 'y.md': 1 }, 'b.md': {} });
	});

	it('does not send a notice when the edges did not change', () => {
		const { registry, graph, notified } = rig();
		graph.setEnabled(true);
		registry.setFileOccurrences('a.md', [span(A)]);
		registry.setFileOccurrences('b.md', [span(A)]);
		notified.length = 0;
		registry.setFileOccurrences('a.md', [span(A)]);
		// The drop inside the update removes the edges for a moment. The end state is the same.
		expect(new Set(notified)).toEqual(new Set(['a.md', 'b.md']));
		notified.length = 0;
		graph.refresh();
		expect(notified).toEqual([]);
	});

	it('follows a renamed note without a double count', () => {
		const { state, registry, graph } = rig({ 'a.md': {}, 'b.md': {} });
		graph.setEnabled(true);
		registry.onOccurrencesChanged = null;
		registry.setFileOccurrences('a.md', [span(A)]);
		registry.setFileOccurrences('b.md', [span(A)]);
		graph.refresh();
		// Obsidian moves the entry of the source, then the plugin gets the rename.
		state.links['new.md'] = state.links['a.md']!;
		delete state.links['a.md'];
		graph.onRename('a.md', 'new.md');
		registry.dropFileOccurrences('a.md');
		registry.setFileOccurrences('new.md', [span(A)]);
		graph.refresh();
		expect(state.links).toEqual({ 'new.md': { 'b.md': 1 }, 'b.md': { 'new.md': 1 } });
		graph.clear();
		expect(state.links).toEqual({ 'new.md': {}, 'b.md': {} });
	});
});
