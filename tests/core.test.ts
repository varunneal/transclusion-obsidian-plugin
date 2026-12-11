import { describe, expect, it } from 'vitest';
import { hashContent } from '../src/core/hash';
import { parseSpans } from '../src/core/parser';
import { KeyedQueue } from '../src/core/queue';
import { decide, decideNew, type FileObservation } from '../src/core/reconcile';
import { SpanRegistry } from '../src/core/registry';
import { applyChanges, minimalChange, planChanges, rewriteText, unlinkChanges } from '../src/core/rewrite';
import { block, wrap } from './helpers';

const obs = (path: string, hashes: string[], seen?: string[], empties?: boolean[]): FileObservation => ({
	path,
	hashes,
	seen,
	empties: empties ?? hashes.map(() => false),
});

describe('decide: the conflict policy', () => {
	const record = { hash: 'H1', history: [] as string[] };

	it('does nothing when every copy has the shared content', () => {
		expect(decide(record, [obs('a', ['H1'], ['H1']), obs('b', ['H1'], ['H1'])])).toEqual({ kind: 'none' });
	});

	it('adopts the one new content and sends it to the other copies', () => {
		expect(decide(record, [obs('a', ['H2'], ['H1']), obs('b', ['H1'], ['H1']), obs('c', ['H1'], ['H1'])])).toEqual({
			kind: 'adopt',
			hash: 'H2',
			source: 'a',
			targets: ['b', 'c'],
		});
	});

	it('adopts when two files changed to the same content', () => {
		const decision = decide(record, [obs('a', ['H2'], ['H1']), obs('b', ['H2'], ['H1']), obs('c', ['H1'], ['H1'])]);
		expect(decision).toMatchObject({ kind: 'adopt', hash: 'H2', targets: ['c'] });
	});

	it('freezes when two copies changed to different contents', () => {
		const decision = decide(record, [obs('a', ['H2'], ['H1']), obs('b', ['H3'], ['H1']), obs('c', ['H1'], ['H1'])]);
		expect(decision).toEqual({ kind: 'conflict', paths: ['a', 'b'] });
	});

	it('overwrites a copy that has an older shared content', () => {
		const pending = { hash: 'H2', history: ['H1'] };
		expect(decide(pending, [obs('a', ['H2'], ['H2']), obs('b', ['H1'], ['H1'])])).toEqual({ kind: 'push', targets: ['b'] });
	});

	it('reads an undo in an up-to-date file as a new edit, not as an old copy', () => {
		const pending = { hash: 'H2', history: ['H1'] };
		const decision = decide(pending, [obs('a', ['H1'], ['H2']), obs('b', ['H2'], ['H2'])]);
		expect(decision).toEqual({ kind: 'adopt', hash: 'H1', source: 'a', targets: ['b'] });
	});

	it('freezes when a copy that was behind got a new, unknown content', () => {
		const pending = { hash: 'H2', history: ['H1'] };
		const decision = decide(pending, [obs('a', ['H2'], ['H2']), obs('b', ['H9'], ['H1'])]);
		expect(decision).toEqual({ kind: 'conflict', paths: ['b', 'a'] });
	});

	it('freezes for a new file with an unknown content', () => {
		expect(decide(record, [obs('a', ['H1'], ['H1']), obs('new', ['H7'], undefined)])).toMatchObject({ kind: 'conflict' });
	});

	it('accepts a new file that has the shared content', () => {
		expect(decide(record, [obs('a', ['H1'], ['H1']), obs('new', ['H1'], undefined)])).toEqual({ kind: 'none' });
	});

	it('leaves an empty copy out of the decision', () => {
		expect(decide(record, [obs('a', ['E'], ['H1'], [true]), obs('b', ['H1'], ['H1'])])).toEqual({ kind: 'none' });
	});

	it('updates the second copy in the file where the user edited the first copy', () => {
		const decision = decide(record, [obs('a', ['H2', 'H1'], ['H1', 'H1'])]);
		expect(decision).toEqual({ kind: 'adopt', hash: 'H2', source: 'a', targets: ['a'] });
	});

	it('does not read an old second copy in a file as an edit', () => {
		const pending = { hash: 'H2', history: ['H1'] };
		expect(decide(pending, [obs('a', ['H2', 'H1'], ['H2', 'H1'])])).toEqual({ kind: 'push', targets: ['a'] });
	});

	it('falls back to the newest older content when no copy has the shared content', () => {
		const lost = { hash: 'H3', history: ['H1', 'H2'] };
		const decision = decide(lost, [obs('a', ['H1'], ['H1']), obs('b', ['H2'], ['H1'])]);
		expect(decision).toEqual({ kind: 'adopt', hash: 'H2', source: 'b', targets: ['a'] });
	});
});

describe('decideNew: a span without a record', () => {
	it('creates the record when all copies are equal', () => {
		expect(decideNew([obs('a', ['H1']), obs('b', ['H1'])])).toEqual({ kind: 'create', hash: 'H1', source: 'a' });
	});

	it('reports a conflict when the copies differ', () => {
		expect(decideNew([obs('a', ['H1']), obs('b', ['H2'])])).toMatchObject({ kind: 'conflict', paths: ['a', 'b'] });
	});

	it('waits when all copies are empty', () => {
		expect(decideNew([obs('a', ['E'], undefined, [true])])).toEqual({ kind: 'none' });
	});
});

describe('KeyedQueue: background disk sync', () => {
	const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

	it('never runs more than four jobs at the same time', async () => {
		let running = 0;
		let peak = 0;
		const queue = new KeyedQueue(async () => {
			running++;
			peak = Math.max(peak, running);
			await tick();
			running--;
		}, 4);
		for (let i = 0; i < 25; i++) queue.enqueue(`file-${i}`);
		await queue.whenIdle();
		expect(peak).toBe(4);
		expect(queue.idle).toBe(true);
	});

	it('coalesces repeated requests for one key', async () => {
		const runs: string[] = [];
		const queue = new KeyedQueue(async (key) => {
			runs.push(key);
			await tick();
		}, 1);
		queue.enqueue('a');
		queue.enqueue('b');
		for (let i = 0; i < 10; i++) queue.enqueue('b');
		for (let i = 0; i < 10; i++) queue.enqueue('a');
		await queue.whenIdle();
		expect(runs).toEqual(['a', 'b', 'a']);
	});

	it('continues after a job fails', async () => {
		const errors: string[] = [];
		const done: string[] = [];
		const queue = new KeyedQueue(
			async (key) => {
				if (key === 'bad') throw new Error('fail');
				done.push(key);
			},
			2,
			(key) => errors.push(key),
		);
		queue.enqueue('bad');
		queue.enqueue('good');
		await queue.whenIdle();
		expect(errors).toEqual(['bad']);
		expect(done).toEqual(['good']);
	});

	it('moves pending work to the new key after a rename', async () => {
		const runs: string[] = [];
		const queue = new KeyedQueue(async (key) => {
			runs.push(key);
			await tick();
		}, 1);
		queue.enqueue('first');
		queue.enqueue('old');
		queue.rename('old', 'new');
		await queue.whenIdle();
		expect(runs).toEqual(['first', 'new']);
	});
});

describe('rewrite', () => {
	it('replaces only the part of the content that differs', () => {
		expect(minimalChange(10, 'hello world', 'hello brave world')).toEqual({ from: 16, to: 16, insert: 'brave ' });
		expect(minimalChange(0, 'abc', 'abc')).toBeNull();
		expect(minimalChange(0, 'aaa', 'aa')).toEqual({ from: 2, to: 3, insert: '' });
	});

	it('updates every copy that the resolver selects', () => {
		const text = `${wrap('aaaaaa', 'old')} mid ${wrap('aaaaaa', 'old')} ${wrap('bbbbbb', 'keep')}`;
		const out = rewriteText(text, (id) => (id === 'aaaaaa' ? { content: 'new text' } : null));
		expect(out).toBe(`${wrap('aaaaaa', 'new text')} mid ${wrap('aaaaaa', 'new text')} ${wrap('bbbbbb', 'keep')}`);
	});

	it('updates a nested span inside a span that stays', () => {
		const text = wrap('aaaaaa', `outer ${wrap('bbbbbb', 'old')} end`);
		const out = rewriteText(text, (id, content) => (id === 'bbbbbb' && content !== 'new' ? { content: 'new' } : null));
		expect(out).toBe(wrap('aaaaaa', `outer ${wrap('bbbbbb', 'new')} end`));
	});

	it('removes a complete copy, and the marker lines of a block copy', () => {
		const inline = `a ${wrap('aaaaaa', 'x')} b`;
		expect(rewriteText(inline, () => 'delete')).toBe('a  b');
		const blocks = `before\n${block('aaaaaa', 'one\ntwo')}\nafter`;
		expect(rewriteText(blocks, () => 'delete')).toBe('before\nafter');
		expect(rewriteText(block('aaaaaa', 'one'), () => 'delete')).toBe('');
		expect(rewriteText(`before\n${block('aaaaaa', 'one')}`, () => 'delete')).toBe('before');
	});

	it('unlinks a copy and keeps its text', () => {
		const inline = `a ${wrap('aaaaaa', 'x')} b`;
		expect(applyChanges(inline, unlinkChanges(parseSpans(inline).spans[0]!))).toBe('a x b');
		const blocks = `before\n${block('aaaaaa', 'one\ntwo')}\nafter`;
		expect(applyChanges(blocks, unlinkChanges(parseSpans(blocks).spans[0]!))).toBe('before\none\ntwo\nafter');
	});

	it('gives the resolver the hash and the empty flag of each copy', () => {
		const text = `${wrap('aaaaaa', 'x')} ${wrap('bbbbbb', '  ')}`;
		const calls: Array<[string, string, boolean]> = [];
		planChanges(text, parseSpans(text).spans, (id, _content, hash, empty) => {
			calls.push([id, hash, empty]);
			return null;
		});
		expect(calls).toEqual([
			['aaaaaa', hashContent('x'), false],
			['bbbbbb', hashContent('  '), true],
		]);
	});
});

describe('SpanRegistry', () => {
	it('keeps older hashes until the engine clears them', () => {
		const registry = new SpanRegistry();
		const record = registry.create('aaaaaa', 'one');
		registry.adopt('aaaaaa', 'two');
		registry.adopt('aaaaaa', 'three');
		expect(record.content).toBe('three');
		expect(record.history).toEqual([hashContent('one'), hashContent('two')]);
		registry.adopt('aaaaaa', 'one');
		expect(record.history).toEqual([hashContent('two'), hashContent('three')]);
	});

	it('propagates bottom-up: a change in a span changes each span around it', () => {
		const registry = new SpanRegistry();
		registry.create('cccccc', 'leaf');
		registry.create('bbbbbb', `mid ${wrap('cccccc', 'leaf')}`);
		registry.create('aaaaaa', `top ${wrap('bbbbbb', `mid ${wrap('cccccc', 'leaf')}`)}`);
		const changed = registry.adopt('cccccc', 'LEAF');
		expect(changed).toEqual(['bbbbbb', 'aaaaaa']);
		expect(registry.get('bbbbbb')!.content).toBe(`mid ${wrap('cccccc', 'LEAF')}`);
		expect(registry.get('aaaaaa')!.content).toBe(`top ${wrap('bbbbbb', `mid ${wrap('cccccc', 'LEAF')}`)}`);
		expect(registry.get('aaaaaa')!.history).toHaveLength(1);
	});

	it('rejects a cycle', () => {
		const registry = new SpanRegistry();
		registry.create('bbbbbb', 'inner');
		registry.create('aaaaaa', `outer ${wrap('bbbbbb', 'inner')}`);
		expect(registry.wouldCycle('bbbbbb', `inner ${wrap('aaaaaa', 'x')}`)).toBe(true);
		expect(registry.wouldCycle('bbbbbb', `inner ${wrap('bbbbbb', 'x')}`)).toBe(true);
		expect(registry.wouldCycle('bbbbbb', `inner ${wrap('cccccc', 'x')}`)).toBe(false);
		expect([...registry.descendants('aaaaaa')]).toEqual(['bbbbbb']);
	});

	it('indexes the copies of each span by file', () => {
		const registry = new SpanRegistry();
		registry.setFileOccurrences('a.md', [
			{ id: 'aaaaaa', hash: 'h', empty: false },
			{ id: 'aaaaaa', hash: 'h', empty: false },
		]);
		registry.setFileOccurrences('b.md', [{ id: 'aaaaaa', hash: 'h', empty: false }]);
		expect(registry.occurrences.get('aaaaaa')!.size).toBe(3);
		expect(registry.pathsOf('aaaaaa').sort()).toEqual(['a.md', 'b.md']);
		registry.dropFileOccurrences('a.md');
		expect(registry.pathsOf('aaaaaa')).toEqual(['b.md']);
	});

	it('saves and loads its records', () => {
		const registry = new SpanRegistry();
		registry.create('aaaaaa', 'one');
		registry.adopt('aaaaaa', 'two');
		registry.get('aaaaaa')!.frozen = { reason: 'conflict', at: 1 };
		const copy = new SpanRegistry();
		copy.load(structuredClone(registry.serialize()));
		expect(copy.get('aaaaaa')).toMatchObject({ content: 'two', hash: hashContent('two'), history: [hashContent('one')] });
		expect(copy.get('aaaaaa')!.frozen?.reason).toBe('conflict');
	});
});
