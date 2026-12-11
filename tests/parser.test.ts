import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { generateId, markerRegex, parseRef, formatRef, MAX_MARKER_LENGTH, closeMarker } from '../src/core/ids';
import { hashContent } from '../src/core/hash';
import { computeCodeRanges, nestedIds, parseSpans, spanContent } from '../src/core/parser';
import { block, close, open, wrap } from './helpers';

describe('identifiers and references', () => {
	it('makes 6-character base36 identifiers and skips taken ones', () => {
		const seen = new Set<string>();
		for (let i = 0; i < 200; i++) {
			const id = generateId((candidate) => seen.has(candidate));
			expect(id).toMatch(/^[0-9a-z]{6}$/);
			seen.add(id);
		}
		expect(seen.size).toBe(200);
	});

	it('reads a reference in each accepted form', () => {
		expect(parseRef(formatRef('8f3a9c'))).toBe('8f3a9c');
		expect(parseRef('  tx:8f3a9c\n')).toBe('8f3a9c');
		expect(parseRef('<!-- tx:8f3a9c -->')).toBe('8f3a9c');
		expect(parseRef('some text tx:8f3a9c')).toBeNull();
		expect(parseRef('tx:abc')).toBeNull();
		expect(parseRef(null)).toBeNull();
	});

	it('keeps the longest marker inside the declared bound', () => {
		expect(closeMarker('12345678').length).toBe(MAX_MARKER_LENGTH);
		expect(markerRegex().test('<!--tx:abcdef-->')).toBe(true);
		expect(markerRegex().test('<!--  tx:abcdef -->')).toBe(false);
	});

	it('gives equal hashes only for equal text', () => {
		expect(hashContent('abc')).toBe(hashContent('abc'));
		expect(hashContent('abc')).not.toBe(hashContent('abd'));
		expect(hashContent('')).not.toBe(hashContent(' '));
	});
});

describe('parseSpans', () => {
	it('parses the inline example of the spec', () => {
		const text = `The protocol requires ${wrap('8f3a9c', 'zero-trust key rotation')} in production.`;
		const { spans, issues } = parseSpans(text);
		expect(issues).toEqual([]);
		expect(spans).toHaveLength(1);
		expect(spans[0]).toMatchObject({ id: '8f3a9c', depth: 0, parent: -1, block: false });
		expect(spanContent(text, spans[0]!)).toBe('zero-trust key rotation');
	});

	it('parses the block example of the spec', () => {
		const text = block('8f3a9c', '- Step 1: Rotate keys\n- Step 2: Invalidate sessions');
		const { spans } = parseSpans(text);
		expect(spans).toHaveLength(1);
		expect(spans[0]!.block).toBe(true);
		expect(spanContent(text, spans[0]!)).toBe('\n- Step 1: Rotate keys\n- Step 2: Invalidate sessions\n');
	});

	it('finds no span in the design spec file, where every marker is inside code', () => {
		const spec = readFileSync('transclusion_plugin_design_spec_v0_1.md', 'utf8');
		const result = parseSpans(spec);
		expect(result.candidates).toBeGreaterThanOrEqual(4);
		expect(result.spans).toEqual([]);
		expect(result.issues).toEqual([]);
	});

	it('ignores markers inside inline code', () => {
		expect(parseSpans(`a \`${wrap('aaaaaa', 'x')}\` b`).spans).toEqual([]);
		expect(parseSpans(`a \`\`${open('aaaaaa')} \` x${close('aaaaaa')}\`\` b`).spans).toEqual([]);
	});

	it('ignores markers inside fenced code blocks of each style', () => {
		const inner = wrap('aaaaaa', 'x');
		expect(parseSpans(`\`\`\`md\n${inner}\n\`\`\`\n`).spans).toEqual([]);
		expect(parseSpans(`~~~\n${inner}\n~~~\n`).spans).toEqual([]);
		expect(parseSpans(`- item\n  \`\`\`markdown\n  ${inner}\n  \`\`\`\n`).spans).toEqual([]);
		expect(parseSpans(`> \`\`\`\n> ${inner}\n> \`\`\`\n`).spans).toEqual([]);
		expect(parseSpans(`\`\`\`\n${inner}\n`).spans).toEqual([]);
		expect(parseSpans(`\`\`\`\`\n\`\`\`\n${inner}\n\`\`\`\`\n`).spans).toEqual([]);
	});

	it('finds spans around code', () => {
		const text = `\`\`\`\ncode\n\`\`\`\n${wrap('aaaaaa', 'x `y` z')} and \`code\` ${wrap('bbbbbb', 'w')}`;
		expect(parseSpans(text).spans.map((span) => span.id)).toEqual(['aaaaaa', 'bbbbbb']);
	});

	it('does not pair backticks across a blank line', () => {
		const text = `one \` tick\n\n${wrap('aaaaaa', 'x')}\n\nother \` tick`;
		expect(parseSpans(text).spans).toHaveLength(1);
	});

	it('does not read an escaped backtick as code', () => {
		expect(parseSpans(`\\\`${wrap('aaaaaa', 'x')}\\\``).spans).toHaveLength(1);
	});

	it('does not read inline triple backticks as a fence', () => {
		expect(parseSpans(`\`\`\`not a fence\`\`\` ${wrap('aaaaaa', 'x')}`).spans).toHaveLength(1);
	});

	it('records nesting with depth and parent', () => {
		const text = wrap('aaaaaa', `one ${wrap('bbbbbb', `two ${wrap('cccccc', 'three')}`)} ${wrap('dddddd', 'four')}`);
		const { spans, issues } = parseSpans(text);
		expect(issues).toEqual([]);
		expect(spans.map((span) => [span.id, span.depth, span.parent])).toEqual([
			['aaaaaa', 0, -1],
			['bbbbbb', 1, 0],
			['cccccc', 2, 1],
			['dddddd', 1, 0],
		]);
		expect([...nestedIds(spanContent(text, spans[0]!))].sort()).toEqual(['bbbbbb', 'cccccc', 'dddddd']);
	});

	it('permits the same span two times in one text', () => {
		const text = `${wrap('aaaaaa', 'x')} and ${wrap('aaaaaa', 'x')}`;
		expect(parseSpans(text).spans).toHaveLength(2);
	});

	it('rejects a span inside itself', () => {
		const text = wrap('aaaaaa', `x ${wrap('aaaaaa', 'y')} z`);
		const { spans, issues } = parseSpans(text);
		expect(issues.map((issue) => issue.kind)).toEqual(['self-nested', 'orphan-close']);
		expect(spans).toHaveLength(1);
	});

	it('reports markers without a partner and markers that cross', () => {
		expect(parseSpans(`${open('aaaaaa')} text`).issues.map((i) => i.kind)).toEqual(['orphan-open']);
		expect(parseSpans(`text ${close('aaaaaa')}`).issues.map((i) => i.kind)).toEqual(['orphan-close']);
		const crossing = parseSpans(`${open('aaaaaa')}1${open('bbbbbb')}2${close('aaaaaa')}3${close('bbbbbb')}`);
		expect(crossing.spans.map((span) => span.id)).toEqual(['aaaaaa']);
		expect(crossing.issues.map((i) => [i.kind, i.id])).toEqual([
			['crossing', 'bbbbbb'],
			['orphan-close', 'bbbbbb'],
		]);
	});

	it('marks block form only when both markers have their own line', () => {
		expect(parseSpans(`before\n${block('aaaaaa', 'line')}\nafter`).spans[0]!.block).toBe(true);
		expect(parseSpans(`x ${open('aaaaaa')}\nline\n${close('aaaaaa')}`).spans[0]!.block).toBe(false);
		expect(parseSpans(`${open('aaaaaa')}\nline\n${close('aaaaaa')} y`).spans[0]!.block).toBe(false);
		expect(parseSpans(`${open('aaaaaa')}\n${close('aaaaaa')}`).spans[0]!.block).toBe(false);
	});

	it('returns sorted code ranges that do not overlap', () => {
		const ranges = computeCodeRanges('a `b` c\n\n```\nd\n```\ne ``f`` g');
		expect(ranges).toEqual([
			[2, 5],
			[9, 18],
			[21, 26],
		]);
	});

	it('exits fast when the text has no marker', () => {
		const result = parseSpans('plain text with <!-- a comment --> and `code`');
		expect(result).toEqual({ spans: [], issues: [], candidates: 0 });
	});
});
