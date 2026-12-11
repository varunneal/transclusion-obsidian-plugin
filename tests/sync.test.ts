import { afterEach, describe, expect, it, vi } from 'vitest';
import { Transaction } from '@codemirror/state';
import { EditorView, type ViewUpdate } from '@codemirror/view';
import { redo, undo } from '@codemirror/commands';
import { hashContent } from '../src/core/hash';
import { syncOrigin } from '../src/editor/annotations';
import { planCreateSpan, planPasteSpan, planUnlinkSpan } from '../src/editor/edits';
import { spanField } from '../src/editor/spanField';
import { block, destroyViews, makeRig, remove, type, wrap, type Rig } from './helpers';

const A = 'aaaaaa';
const B = 'bbbbbb';
const rigs: Rig[] = [];

async function start(files: Record<string, string>, persisted?: Parameters<Rig['engine']['start']>[0]): Promise<Rig> {
	const rig = makeRig(files);
	rigs.push(rig);
	await rig.engine.start(persisted);
	return rig;
}

afterEach(() => {
	for (const rig of rigs.splice(0)) rig.engine.stop();
	destroyViews();
	vi.useRealTimers();
});

const contentOf = (view: EditorView, id = A, index = 0) => {
	const span = view.state.field(spanField).spans.filter((item) => item.id === id)[index]!;
	return view.state.doc.sliceString(span.openTo, span.closeFrom);
};
const spanOf = (view: EditorView, id = A, index = 0) => view.state.field(spanField).spans.filter((item) => item.id === id)[index]!;

describe('open-pane sync', () => {
	it('sends an edit in one note to the open editor of a peer note', async () => {
		const rig = await start({ 'a.md': `A: ${wrap(A, 'shared')} end`, 'b.md': `B: ${wrap(A, 'shared')}` });
		const a = rig.openFile('a.md');
		const b = rig.openFile('b.md');
		await rig.settle();
		type(a, spanOf(a).closeFrom, ' text');
		expect(contentOf(b)).toBe('shared');
		await rig.settle();
		expect(contentOf(b)).toBe('shared text');
		expect(b.state.doc.toString()).toBe(`B: ${wrap(A, 'shared text')}`);
		expect(rig.notices).toEqual([]);
	});

	it('waits for the delay and then syncs one time', async () => {
		const rig = await start({ 'a.md': wrap(A, 'x'), 'b.md': wrap(A, 'x') });
		const a = rig.openFile('a.md');
		const b = rig.openFile('b.md');
		await rig.settle();
		vi.useFakeTimers();
		for (const char of 'hello') {
			type(a, spanOf(a).closeFrom, char);
			await vi.advanceTimersByTimeAsync(60);
			expect(contentOf(b)).toBe('x');
		}
		await vi.advanceTimersByTimeAsync(199 - 60);
		expect(contentOf(b)).toBe('x');
		await vi.advanceTimersByTimeAsync(5);
		expect(contentOf(b)).toBe('xhello');
	});

	it('marks the remote transaction with the sync origin, and the transaction makes no echo', async () => {
		const rig = await start({ 'a.md': wrap(A, 'one'), 'b.md': wrap(A, 'one') });
		const a = rig.openFile('a.md');
		const b = rig.openFile('b.md');
		const spy = vi.spyOn(rig.engine, 'onEditorUpdate');
		await rig.settle();
		spy.mockClear();
		type(a, spanOf(a).closeFrom, ' two');
		await rig.settle();
		await rig.settle();
		const all = spy.mock.calls.map(([update]) => update);
		const docChanges = all.filter((update) => update.docChanged);
		expect(docChanges).toHaveLength(2);
		const [local, remote] = docChanges as [ViewUpdate, ViewUpdate];
		expect(local.view).toBe(a);
		expect(remote.view).toBe(b);
		const tr = remote.transactions[0]!;
		expect(tr.annotation(syncOrigin)).toBe(true);
		expect(tr.annotation(Transaction.addToHistory)).toBe(false);
		expect(tr.annotation(Transaction.remote)).toBe(true);
		expect(tr.scrollIntoView).toBe(false);
		expect(tr.selection).toBeUndefined();
		expect(a.state.doc.toString()).toBe(wrap(A, 'one two'));
	});

	it('keeps the cursor and the selection of the peer editor', async () => {
		const rig = await start({
			'a.md': wrap(A, 'alpha beta gamma'),
			'b.md': `long intro\n\n${wrap(A, 'alpha beta gamma')}\n\ntail of the note`,
		});
		const a = rig.openFile('a.md');
		const b = rig.openFile('b.md');
		await rig.settle();
		const tail = b.state.doc.toString().indexOf('tail');
		b.dispatch({ selection: { anchor: tail, head: tail + 4 } });
		type(a, spanOf(a).openTo, 'NEW ');
		await rig.settle();
		expect(b.state.sliceDoc(b.state.selection.main.from, b.state.selection.main.to)).toBe('tail');

		const inside = spanOf(b).openTo + 'NEW alpha be'.length;
		b.dispatch({ selection: { anchor: inside } });
		type(a, spanOf(a).closeFrom, ' delta');
		await rig.settle();
		expect(b.state.selection.main.head).toBe(inside);
		expect(contentOf(b)).toBe('NEW alpha beta gamma delta');
	});

	it('changes only the part of the content that differs', async () => {
		const rig = await start({ 'a.md': wrap(A, 'alpha beta gamma'), 'b.md': wrap(A, 'alpha beta gamma') });
		const a = rig.openFile('a.md');
		const b = rig.openFile('b.md');
		await rig.settle();
		const spy = vi.spyOn(rig.engine, 'onEditorUpdate');
		const at = spanOf(a).openTo + 'alpha '.length;
		a.dispatch({ changes: { from: at, to: at + 4, insert: 'BETA' }, userEvent: 'input.type' });
		await rig.settle();
		const remote = spy.mock.calls.map(([update]) => update).find((update) => update.view === b && update.docChanged)!;
		const changed: Array<[number, number, string]> = [];
		remote.changes.iterChanges((fromA, toA, _fromB, _toB, inserted) => changed.push([fromA, toA, inserted.toString()]));
		expect(changed).toEqual([[spanOf(b).openTo + 6, spanOf(b).openTo + 10, 'BETA']]);
	});

	it('syncs in both directions without a conflict', async () => {
		const rig = await start({ 'a.md': wrap(A, 'one'), 'b.md': wrap(A, 'one') });
		const a = rig.openFile('a.md');
		const b = rig.openFile('b.md');
		await rig.settle();
		type(a, spanOf(a).closeFrom, ' two');
		await rig.settle();
		type(b, spanOf(b).closeFrom, ' three');
		await rig.settle();
		type(a, spanOf(a).openTo, 'zero ');
		await rig.settle();
		expect(contentOf(a)).toBe('zero one two three');
		expect(contentOf(b)).toBe('zero one two three');
		expect(rig.engine.frozenIds().size).toBe(0);
	});

	it('updates the second copy of a span in the same note', async () => {
		const rig = await start({ 'a.md': `${wrap(A, 'twin')} and ${wrap(A, 'twin')}` });
		const a = rig.openFile('a.md');
		await rig.settle();
		type(a, spanOf(a, A, 1).closeFrom, 's');
		await rig.settle();
		expect(a.state.doc.toString()).toBe(`${wrap(A, 'twins')} and ${wrap(A, 'twins')}`);
	});

	it('uses the editor that the user changed when a note is open in two panes', async () => {
		const rig = await start({ 'a.md': wrap(A, 'one'), 'b.md': wrap(A, 'one') });
		const first = rig.openFile('a.md');
		const second = rig.openFile('a.md');
		const b = rig.openFile('b.md');
		await rig.settle();
		type(second, spanOf(second).closeFrom, ' two');
		// The other pane of the same note still shows the old text. Obsidian updates it a moment later.
		await rig.settle();
		expect(contentOf(b)).toBe('one two');
		expect(contentOf(first)).toBe('one');
		first.dispatch({ changes: { from: spanOf(first).closeFrom, insert: ' two' }, userEvent: 'set' });
		await rig.settle();
		expect(rig.engine.frozenIds().size).toBe(0);
		expect(contentOf(second)).toBe('one two');
		expect(contentOf(b)).toBe('one two');
	});

	it('brings an editor up to date when its note opens with old text', async () => {
		const rig = await start({ 'a.md': wrap(A, 'one'), 'b.md': wrap(A, 'one') });
		const a = rig.openFile('a.md');
		await rig.settle();
		rig.vault.latency = 30;
		type(a, spanOf(a).closeFrom, ' two');
		await rig.engine.flushNow();
		// The write to b.md is still in the queue when the user opens b.md.
		expect(rig.vault.text('b.md')).toBe(wrap(A, 'one'));
		const b = rig.openFile('b.md');
		await rig.settle();
		expect(contentOf(b)).toBe('one two');
	});
});

describe('keyboard and undo', () => {
	it('keeps remote changes out of the undo history of the peer', async () => {
		const rig = await start({ 'a.md': wrap(A, 'shared'), 'b.md': `${wrap(A, 'shared')} local` });
		const a = rig.openFile('a.md');
		const b = rig.openFile('b.md');
		await rig.settle();
		type(b, b.state.doc.length, ' note');
		type(a, spanOf(a).closeFrom, ' text');
		await rig.settle();
		expect(b.state.doc.toString()).toBe(`${wrap(A, 'shared text')} local note`);
		undo(b);
		expect(b.state.doc.toString()).toBe(`${wrap(A, 'shared text')} local`);
		expect(undo(b)).toBe(false);
		await rig.settle();
		expect(contentOf(a)).toBe('shared text');
	});

	it('undo in note A changes note A and then syncs, and does not corrupt note B', async () => {
		const rig = await start({ 'a.md': wrap(A, 'base'), 'b.md': `intro ${wrap(A, 'base')}` });
		const a = rig.openFile('a.md');
		const b = rig.openFile('b.md');
		await rig.settle();
		type(a, spanOf(a).closeFrom, ' one');
		await rig.settle();
		type(b, 0, 'B-only ');
		await rig.settle();
		undo(a);
		expect(contentOf(a)).toBe('base');
		await rig.settle();
		expect(b.state.doc.toString()).toBe(`B-only intro ${wrap(A, 'base')}`);
		redo(a);
		await rig.settle();
		expect(b.state.doc.toString()).toBe(`B-only intro ${wrap(A, 'base one')}`);
		undo(b);
		expect(b.state.doc.toString()).toBe(`intro ${wrap(A, 'base one')}`);
		expect(rig.engine.frozenIds().size).toBe(0);
	});

	it('does not put back an edit that the user removed with undo while a disk write is pending', async () => {
		const rig = await start({ 'a.md': wrap(A, 'base'), 'b.md': wrap(A, 'base') });
		const a = rig.openFile('a.md');
		await rig.settle();
		rig.vault.latency = 20;
		type(a, spanOf(a).closeFrom, ' one');
		await rig.engine.flushNow();
		undo(a);
		await rig.settle();
		expect(contentOf(a)).toBe('base');
		expect(rig.vault.text('b.md')).toBe(wrap(A, 'base'));
		expect(rig.engine.frozenIds().size).toBe(0);
	});
});

describe('background disk sync', () => {
	it('updates a peer note that is not open', async () => {
		const rig = await start({ 'a.md': wrap(A, 'one'), 'b.md': `# Peer\n\n${wrap(A, 'one')}\n\nother text` });
		const a = rig.openFile('a.md');
		await rig.settle();
		type(a, spanOf(a).closeFrom, ' two');
		await rig.settle();
		expect(rig.vault.text('b.md')).toBe(`# Peer\n\n${wrap(A, 'one two')}\n\nother text`);
		expect(rig.vault.writes).toEqual(['b.md']);
	});

	it('writes at most four files at the same time', async () => {
		const files: Record<string, string> = { 'a.md': wrap(A, 'one') };
		for (let i = 0; i < 20; i++) files[`peer-${i}.md`] = `peer ${i}: ${wrap(A, 'one')}`;
		const rig = await start(files);
		const a = rig.openFile('a.md');
		await rig.settle();
		rig.vault.latency = 5;
		rig.vault.maxParallel = 0;
		type(a, spanOf(a).closeFrom, ' two');
		await rig.settle();
		expect(rig.vault.maxParallel).toBe(4);
		for (let i = 0; i < 20; i++) expect(rig.vault.text(`peer-${i}.md`)).toBe(`peer ${i}: ${wrap(A, 'one two')}`);
	});

	it('coalesces many edits into few writes', async () => {
		const rig = await start({ 'a.md': wrap(A, ''.padEnd(3, 'x')), 'b.md': wrap(A, 'xxx') });
		const a = rig.openFile('a.md');
		await rig.settle();
		rig.vault.latency = 25;
		for (let i = 0; i < 12; i++) {
			type(a, spanOf(a).closeFrom, String(i % 10));
			await rig.engine.flushNow();
		}
		await rig.settle();
		expect(rig.vault.text('b.md')).toBe(wrap(A, 'xxx012345678901'));
		expect(rig.vault.writes.length).toBeLessThanOrEqual(3);
	});

	it('does not touch a file that Obsidian has open in an editor', async () => {
		const rig = await start({ 'a.md': wrap(A, 'one'), 'b.md': wrap(A, 'one') });
		const a = rig.openFile('a.md');
		const b = rig.openFile('b.md');
		await rig.settle();
		type(a, spanOf(a).closeFrom, ' two');
		await rig.settle();
		expect(rig.vault.writes).toEqual([]);
		expect(contentOf(b)).toBe('one two');
		rig.save(a);
		rig.save(b);
		await rig.settle();
		expect(rig.vault.writes).toEqual([]);
		expect(rig.engine.registry.get(A)!.history).toEqual([]);
	});

	it('takes an external change of one closed peer and sends it to the other copies', async () => {
		const rig = await start({ 'a.md': wrap(A, 'one'), 'b.md': wrap(A, 'one'), 'c.md': `c ${wrap(A, 'one')}` });
		const a = rig.openFile('a.md');
		await rig.settle();
		rig.vault.set('b.md', wrap(A, 'one from git'));
		await rig.settle();
		expect(contentOf(a)).toBe('one from git');
		expect(rig.vault.text('c.md')).toBe(`c ${wrap(A, 'one from git')}`);
		expect(rig.notices).toEqual([]);
	});

	it('follows a renamed note and forgets a deleted note', async () => {
		const rig = await start({ 'a.md': wrap(A, 'one'), 'b.md': wrap(A, 'one') });
		const a = rig.openFile('a.md');
		await rig.settle();
		const file = rig.vault.files.get('b.md')!;
		rig.vault.files.delete('b.md');
		rig.vault.files.set('folder/renamed.md', file);
		rig.engine.onFileRenamed('b.md', 'folder/renamed.md');
		type(a, spanOf(a).closeFrom, ' two');
		await rig.settle();
		expect(rig.vault.text('folder/renamed.md')).toBe(wrap(A, 'one two'));
		expect(rig.engine.pathsOf(A).sort()).toEqual(['a.md', 'folder/renamed.md']);

		rig.vault.files.delete('folder/renamed.md');
		rig.engine.onFileDeleted('folder/renamed.md');
		await rig.settle();
		expect(rig.engine.pathsOf(A)).toEqual(['a.md']);
		rig.closeFile(a);
		rig.vault.files.delete('a.md');
		rig.engine.onFileDeleted('a.md');
		await rig.settle();
		expect(rig.engine.registry.get(A)).toBeUndefined();
	});

	it('does not move text back when a note with unsaved changes closes', async () => {
		const rig = await start({ 'a.md': wrap(A, 'one'), 'b.md': wrap(A, 'one') });
		const a = rig.openFile('a.md');
		const b = rig.openFile('b.md');
		await rig.settle();
		type(a, spanOf(a).closeFrom, ' two');
		await rig.settle();
		// The pane closes before the note is on disk. The disk still has the old text for a moment.
		const text = a.state.doc.toString();
		rig.closeFile(a);
		await rig.settle();
		expect(contentOf(b)).toBe('one two');
		rig.vault.set('a.md', text);
		await rig.settle();
		expect(contentOf(b)).toBe('one two');
		expect(rig.engine.frozenIds().size).toBe(0);
	});
});

describe('startup index', () => {
	it('builds the map from span to copies', async () => {
		const rig = await start({
			'a.md': `${wrap(A, 'one')} ${wrap(B, 'two')}`,
			'b.md': `${wrap(A, 'one')} and ${wrap(A, 'one')}`,
			'c.md': 'no spans',
		});
		const copies = [...rig.engine.registry.occurrences.get(A)!].map((item) => [item.path, item.index, item.hash]);
		expect(copies.sort()).toEqual([
			['a.md', 0, hashContent('one')],
			['b.md', 0, hashContent('one')],
			['b.md', 1, hashContent('one')],
		]);
		expect(rig.engine.registry.get(A)!.content).toBe('one');
		expect(rig.engine.registry.get(B)!.content).toBe('two');
		expect(rig.vault.reads.sort()).toEqual(['a.md', 'b.md', 'c.md']);
	});

	it('reads no file on the next start when no change time differs', async () => {
		const files = { 'a.md': wrap(A, 'one'), 'b.md': wrap(A, 'one'), 'c.md': 'plain' };
		const first = await start(files);
		const saved = structuredClone(first.engine.serialize());
		const second = makeRig(files);
		rigs.push(second);
		for (const [path, file] of first.vault.files) second.vault.files.set(path, { ...file });
		await second.engine.start(saved);
		expect(second.vault.reads).toEqual([]);
		expect(second.engine.registry.occurrences.get(A)!.size).toBe(2);
		const a = second.openFile('a.md');
		await second.settle();
		type(a, spanOf(a).closeFrom, ' two');
		await second.settle();
		expect(second.vault.text('b.md')).toBe(wrap(A, 'one two'));
	});

	it('reads only the files that changed while the plugin was off, and syncs their edit', async () => {
		const files = { 'a.md': wrap(A, 'one'), 'b.md': wrap(A, 'one'), 'c.md': wrap(A, 'one') };
		const first = await start(files);
		const saved = structuredClone(first.engine.serialize());
		const second = makeRig({});
		rigs.push(second);
		for (const [path, file] of first.vault.files) second.vault.files.set(path, { ...file });
		second.vault.set('b.md', wrap(A, 'edited offline'), false);
		await second.engine.start(saved);
		await second.settle();
		expect(second.vault.reads.filter((path) => path !== 'b.md')).toEqual([]);
		expect(second.vault.text('a.md')).toBe(wrap(A, 'edited offline'));
		expect(second.vault.text('c.md')).toBe(wrap(A, 'edited offline'));
		expect(second.notices).toEqual([]);
	});

	it('finishes a sync that was pending when the app stopped', async () => {
		const first = await start({ 'a.md': wrap(A, 'one'), 'b.md': wrap(A, 'one') });
		const a = first.openFile('a.md');
		await first.settle();
		first.vault.latency = 1000;
		type(a, spanOf(a).closeFrom, ' two');
		await first.engine.flushNow();
		first.save(a);
		const saved = structuredClone(first.engine.serialize());
		first.engine.stop();

		const second = makeRig({});
		rigs.push(second);
		second.vault.set('a.md', wrap(A, 'one two'), false);
		second.vault.set('b.md', wrap(A, 'one'), false);
		await second.engine.start(saved);
		await second.settle();
		expect(second.vault.text('b.md')).toBe(wrap(A, 'one two'));
		expect(second.notices).toEqual([]);
	});

	it('saves and restores a frozen span', async () => {
		const first = await start({ 'a.md': wrap(A, 'left'), 'b.md': wrap(A, 'right') });
		expect(first.engine.frozenIds().has(A)).toBe(true);
		const saved = structuredClone(first.engine.serialize());
		const second = makeRig({});
		rigs.push(second);
		for (const [path, file] of first.vault.files) second.vault.files.set(path, { ...file });
		await second.engine.start(saved);
		expect(second.engine.frozenIds().has(A)).toBe(true);
		expect(second.notices).toEqual([]);
	});
});

describe('conflict policy', () => {
	it('freezes the span when two peers diverged, tells the user, and overwrites nothing', async () => {
		const rig = await start({ 'a.md': wrap(A, 'one'), 'b.md': wrap(A, 'one'), 'c.md': wrap(A, 'one') });
		rig.vault.set('a.md', wrap(A, 'from laptop'), false);
		rig.vault.set('b.md', wrap(A, 'from phone'), false);
		rig.engine.onFileChanged('a.md');
		rig.engine.onFileChanged('b.md');
		await rig.settle();
		expect(rig.engine.frozenIds().has(A)).toBe(true);
		expect(rig.notices).toHaveLength(1);
		expect(rig.notices[0]).toContain('Sync is paused for this span');
		expect(rig.notices[0]).toMatch(/in a, b|in b, a/);
		expect(rig.vault.text('a.md')).toBe(wrap(A, 'from laptop'));
		expect(rig.vault.text('b.md')).toBe(wrap(A, 'from phone'));
		expect(rig.vault.text('c.md')).toBe(wrap(A, 'one'));
		expect(rig.vault.writes).toEqual([]);
	});

	it('does not sync edits of a frozen span and shows the frozen state in open editors', async () => {
		const rig = await start({ 'a.md': wrap(A, 'left'), 'b.md': wrap(A, 'right') });
		const a = rig.openFile('a.md');
		await rig.settle();
		expect(a.dom.querySelector('.tx-span.tx-frozen')).not.toBeNull();
		type(a, spanOf(a).closeFrom, ' more');
		await rig.settle();
		expect(rig.vault.text('b.md')).toBe(wrap(A, 'right'));
		expect(rig.notices).toHaveLength(1);
	});

	it('resolves a conflict with the copy that the user keeps', async () => {
		const rig = await start({ 'a.md': wrap(A, 'left'), 'b.md': wrap(A, 'right'), 'c.md': `c ${wrap(A, 'third')}` });
		const b = rig.openFile('b.md');
		await rig.settle();
		expect(rig.engine.resolveKeep(A, contentOf(b))).toBe(true);
		await rig.settle();
		expect(rig.engine.frozenIds().size).toBe(0);
		expect(rig.vault.text('a.md')).toBe(wrap(A, 'right'));
		expect(rig.vault.text('c.md')).toBe(`c ${wrap(A, 'right')}`);
		expect(b.dom.querySelector('.tx-frozen')).toBeNull();
		type(b, spanOf(b).closeFrom, ' again');
		await rig.settle();
		expect(rig.vault.text('a.md')).toBe(wrap(A, 'right again'));
	});

	it('starts sync again when the user makes all copies equal by hand', async () => {
		const rig = await start({ 'a.md': wrap(A, 'left'), 'b.md': wrap(A, 'right') });
		rig.vault.set('b.md', wrap(A, 'left'));
		await rig.settle();
		expect(rig.engine.frozenIds().size).toBe(0);
		expect(rig.notices[1]).toContain('Sync is on');
		rig.vault.set('a.md', wrap(A, 'left and more'));
		await rig.settle();
		expect(rig.vault.text('b.md')).toBe(wrap(A, 'left and more'));
	});

	it('freezes when an open editor and a closed file change to different texts', async () => {
		const rig = await start({ 'a.md': wrap(A, 'one'), 'b.md': wrap(A, 'one') });
		const a = rig.openFile('a.md');
		await rig.settle();
		type(a, spanOf(a).closeFrom, ' local');
		rig.vault.set('b.md', wrap(A, 'one external'));
		await rig.settle();
		expect(rig.engine.frozenIds().has(A)).toBe(true);
		expect(contentOf(a)).toBe('one local');
		expect(rig.vault.text('b.md')).toBe(wrap(A, 'one external'));
	});

	it('does not overwrite a closed copy that changed after the decision', async () => {
		const rig = await start({ 'a.md': wrap(A, 'one'), 'b.md': wrap(A, 'one') });
		const a = rig.openFile('a.md');
		await rig.settle();
		rig.vault.latency = 20;
		type(a, spanOf(a).closeFrom, ' local');
		await rig.engine.flushNow();
		// The write is in the queue. An external tool changes the file first.
		rig.vault.set('b.md', wrap(A, 'one external'), false);
		await rig.settle();
		expect(rig.vault.text('b.md')).toBe(wrap(A, 'one external'));
		expect(rig.engine.frozenIds().has(A)).toBe(true);
	});

	it('freezes a new copy that arrives with a different text', async () => {
		const rig = await start({ 'a.md': wrap(A, 'one') });
		rig.vault.set('old-backup.md', wrap(A, 'very old text'));
		await rig.settle();
		expect(rig.engine.frozenIds().has(A)).toBe(true);
		expect(rig.vault.text('a.md')).toBe(wrap(A, 'one'));
	});
});

describe('guardrails in the engine', () => {
	it('pauses propagation when the user deletes all text of a span', async () => {
		const rig = await start({ 'a.md': `a ${wrap(A, 'text')} z`, 'b.md': wrap(A, 'text') });
		const a = rig.openFile('a.md');
		const b = rig.openFile('b.md');
		await rig.settle();
		remove(a, spanOf(a).openTo, spanOf(a).closeFrom);
		await rig.settle();
		expect(contentOf(a)).toBe('');
		expect(contentOf(b)).toBe('text');
		expect(a.dom.querySelector('.tx-empty')).not.toBeNull();
		expect(rig.engine.frozenIds().size).toBe(0);

		// An edit in the peer does not fill the paused copy.
		type(b, spanOf(b).closeFrom, ' more');
		await rig.settle();
		expect(contentOf(a)).toBe('');

		// The user types the peer text into the paused copy. The copy is in sync again.
		type(a, spanOf(a).openTo, 'text more');
		await rig.settle();
		expect(contentOf(b)).toBe('text more');
		expect(rig.engine.frozenIds().size).toBe(0);
	});

	it('syncs new text that the user types into a span after the user emptied it', async () => {
		const rig = await start({ 'a.md': `a ${wrap(A, 'text')} z`, 'b.md': wrap(A, 'text') });
		const a = rig.openFile('a.md');
		await rig.settle();
		remove(a, spanOf(a).openTo, spanOf(a).closeFrom);
		await rig.settle();
		expect(rig.vault.text('b.md')).toBe(wrap(A, 'text'));
		type(a, spanOf(a).openTo, 'rewritten');
		await rig.settle();
		expect(rig.vault.text('b.md')).toBe(wrap(A, 'rewritten'));
		expect(rig.engine.frozenIds().size).toBe(0);
		expect(rig.notices).toEqual([]);
	});

	it('keeps an empty copy in a closed note as it is', async () => {
		const rig = await start({ 'a.md': wrap(A, 'text'), 'b.md': `b ${wrap(A, '')} z`, 'c.md': wrap(A, 'text') });
		const a = rig.openFile('a.md');
		await rig.settle();
		type(a, spanOf(a).closeFrom, ' v2');
		await rig.settle();
		expect(rig.vault.text('b.md')).toBe(`b ${wrap(A, '')} z`);
		expect(rig.vault.text('c.md')).toBe(wrap(A, 'text v2'));
		expect(rig.engine.frozenIds().size).toBe(0);
	});

	it('"Unlink here" leaves the peers as they are', async () => {
		const rig = await start({ 'a.md': `a ${wrap(A, 'text')} z`, 'b.md': wrap(A, 'text') });
		const a = rig.openFile('a.md');
		await rig.settle();
		remove(a, spanOf(a).openTo, spanOf(a).closeFrom);
		await rig.settle();
		(a.dom.querySelectorAll('.tx-empty-action')[0] as HTMLElement).click();
		await rig.settle();
		expect(a.state.doc.toString()).toBe('a  z');
		expect(rig.vault.text('b.md')).toBe(wrap(A, 'text'));
		expect(rig.engine.pathsOf(A)).toEqual(['b.md']);
	});

	it('"Delete in all peers" removes every copy, open or closed', async () => {
		const rig = await start({
			'a.md': `a ${wrap(A, 'text')} z`,
			'b.md': `b ${wrap(A, 'text')} z`,
			'c.md': `before\n${block(A, 'text')}\nafter`,
		});
		const a = rig.openFile('a.md');
		const b = rig.openFile('b.md');
		await rig.settle();
		remove(a, spanOf(a).openTo, spanOf(a).closeFrom);
		await rig.settle();
		(a.dom.querySelectorAll('.tx-empty-action')[1] as HTMLElement).click();
		await rig.settle();
		expect(a.state.doc.toString()).toBe('a  z');
		expect(b.state.doc.toString()).toBe('b  z');
		expect(rig.vault.text('c.md')).toBe('before\nafter');
		expect(rig.engine.registry.get(A)).toBeUndefined();
	});

	it('the unlink command stops sync for this note only', async () => {
		const rig = await start({ 'a.md': wrap(A, 'text'), 'b.md': wrap(A, 'text'), 'c.md': wrap(A, 'text') });
		const a = rig.openFile('a.md');
		const b = rig.openFile('b.md');
		await rig.settle();
		const plan = planUnlinkSpan(a.state, spanOf(a).openTo + 1);
		if (plan.ok) a.dispatch(plan.spec);
		await rig.settle();
		expect(a.state.doc.toString()).toBe('text');
		type(b, spanOf(b).closeFrom, ' v2');
		await rig.settle();
		expect(a.state.doc.toString()).toBe('text');
		expect(rig.vault.text('c.md')).toBe(wrap(A, 'text v2'));
	});
});

describe('core loop: create, paste, edit', () => {
	it('creates a span, pastes it in another note, and keeps both copies equal', async () => {
		const rig = await start({ 'a.md': 'The protocol requires zero-trust key rotation in production.', 'b.md': 'Runbook: ' });
		const a = rig.openFile('a.md');
		a.dispatch({ selection: { anchor: 22, head: 45 } });
		const created = planCreateSpan(a.state, '8f3a9c');
		if (!created.ok) throw new Error(created.reason);
		a.dispatch(created.spec);
		await rig.engine.flushNow();
		expect(rig.engine.registry.get('8f3a9c')!.content).toBe('zero-trust key rotation');

		const b = rig.openFile('b.md', 9);
		const record = rig.engine.registry.get('8f3a9c')!;
		const pasted = planPasteSpan(b.state, '8f3a9c', record.content, (around) => rig.engine.wouldCycle('8f3a9c', around));
		if (!pasted.ok) throw new Error(pasted.reason);
		b.dispatch(pasted.spec);
		await rig.settle();
		expect(b.state.doc.toString()).toBe('Runbook: <!-- tx:8f3a9c -->zero-trust key rotation<!-- /tx:8f3a9c -->');
		expect(rig.engine.pathsOf('8f3a9c').sort()).toEqual(['a.md', 'b.md']);

		type(b, spanOf(b, '8f3a9c').closeFrom, ' every 30 days');
		await rig.settle();
		expect(contentOf(a, '8f3a9c')).toBe('zero-trust key rotation every 30 days');
		rig.save(a);
		rig.save(b);
		await rig.settle();
		expect(rig.vault.text('a.md')).toBe(
			'The protocol requires <!-- tx:8f3a9c -->zero-trust key rotation every 30 days<!-- /tx:8f3a9c --> in production.',
		);
		expect(rig.notices).toEqual([]);
	});

	it('undo of the create command removes the span and its record', async () => {
		const rig = await start({ 'a.md': 'some text here' });
		const a = rig.openFile('a.md');
		a.dispatch({ selection: { anchor: 5, head: 9 } });
		const created = planCreateSpan(a.state, A);
		if (created.ok) a.dispatch(created.spec);
		await rig.settle();
		expect(rig.engine.registry.get(A)).toBeDefined();
		undo(a);
		await rig.settle();
		expect(a.state.doc.toString()).toBe('some text here');
		expect(rig.engine.registry.get(A)).toBeUndefined();
	});
});

describe('nested spans', () => {
	it('propagates an inner edit to every copy of the inner span and of the outer span', async () => {
		const outer = (inner: string) => wrap(A, `outer [${wrap(B, inner)}] end`);
		const rig = await start({
			'a.md': outer('leaf'),
			'b.md': `copy of outer: ${outer('leaf')}`,
			'c.md': `only inner: ${wrap(B, 'leaf')}`,
			'd.md': `closed outer: ${outer('leaf')}`,
		});
		const a = rig.openFile('a.md');
		const b = rig.openFile('b.md');
		await rig.settle();
		type(a, spanOf(a, B).closeFrom, ' v2');
		await rig.settle();
		expect(b.state.doc.toString()).toBe(`copy of outer: ${outer('leaf v2')}`);
		expect(rig.vault.text('c.md')).toBe(`only inner: ${wrap(B, 'leaf v2')}`);
		expect(rig.vault.text('d.md')).toBe(`closed outer: ${outer('leaf v2')}`);
		expect(rig.engine.registry.get(A)!.content).toBe(`outer [${wrap(B, 'leaf v2')}] end`);
		expect(rig.engine.frozenIds().size).toBe(0);
		expect(rig.notices).toEqual([]);
	});

	it('propagates an edit of the inner span that comes from a note without the outer span', async () => {
		const outer = (inner: string) => wrap(A, `outer [${wrap(B, inner)}] end`);
		const rig = await start({ 'a.md': outer('leaf'), 'b.md': outer('leaf'), 'c.md': wrap(B, 'leaf') });
		const a = rig.openFile('a.md');
		const c = rig.openFile('c.md');
		await rig.settle();
		type(c, spanOf(c, B).closeFrom, '!');
		await rig.settle();
		expect(a.state.doc.toString()).toBe(outer('leaf!'));
		expect(rig.vault.text('b.md')).toBe(outer('leaf!'));
		type(a, spanOf(a, A).openTo, 'new ');
		await rig.settle();
		expect(rig.vault.text('b.md')).toBe(wrap(A, `new outer [${wrap(B, 'leaf!')}] end`));
		expect(c.state.doc.toString()).toBe(wrap(B, 'leaf!'));
		expect(rig.engine.frozenIds().size).toBe(0);
	});

	it('makes no false conflict when quick inner edits overlap slow writes of outer copies', async () => {
		const outer = (inner: string) => wrap(A, `outer [${wrap(B, inner)}] end`);
		const rig = await start({
			'a.md': outer('leaf'),
			'c.md': wrap(B, 'leaf'),
			'd.md': `closed 1: ${outer('leaf')}`,
			'e.md': `closed 2: ${outer('leaf')} and ${wrap(B, 'leaf')}`,
		});
		const a = rig.openFile('a.md');
		const c = rig.openFile('c.md');
		await rig.settle();
		rig.vault.latency = 15;
		for (const char of '12345') {
			type(c, spanOf(c, B).closeFrom, char);
			await rig.engine.flushNow();
			await new Promise((resolve) => setTimeout(resolve, 7));
		}
		type(a, spanOf(a, A).openTo, 'new ');
		await rig.settle();
		const final = wrap(A, `new outer [${wrap(B, 'leaf12345')}] end`);
		expect(a.state.doc.toString()).toBe(final);
		expect(rig.vault.text('d.md')).toBe(`closed 1: ${final}`);
		expect(rig.vault.text('e.md')).toBe(`closed 2: ${final} and ${wrap(B, 'leaf12345')}`);
		expect(rig.engine.frozenIds().size).toBe(0);
		expect(rig.notices).toEqual([]);
	});

	it('rejects a cycle and does not propagate it', async () => {
		const rig = await start({ 'a.md': wrap(A, `outer ${wrap(B, 'inner')}`), 'b.md': wrap(B, 'inner') });
		const b = rig.openFile('b.md');
		await rig.settle();
		expect(rig.engine.wouldCycle(A, [B])).toBe(true);
		// A second copy of the inner span inside the outer span is not a cycle.
		expect(rig.engine.wouldCycle(B, [A])).toBe(false);
		expect(rig.engine.wouldCycle(A, [A])).toBe(true);
		expect(rig.engine.wouldCycle(A, [])).toBe(false);
		// The user types the markers of the outer span inside the inner span by hand.
		b.dispatch({ changes: { from: spanOf(b, B).closeFrom, insert: ` ${wrap(A, 'x')}` } });
		await rig.settle();
		expect(rig.engine.frozenIds().has(B)).toBe(true);
		expect(rig.notices.join(' ')).toContain('would contain a copy of itself');
		expect(rig.vault.text('a.md')).toBe(wrap(A, `outer ${wrap(B, 'inner')}`));
	});
});
