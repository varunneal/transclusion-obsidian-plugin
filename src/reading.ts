import { MarkdownRenderChild, MarkdownRenderer, type App, type MarkdownPostProcessorContext } from 'obsidian';
import { markerRegex } from './core/ids';

const STARTS_WITH_MARKER = /^ {0,3}<!--[ \t]?\/?tx:[0-9A-Za-z]{6,8}[ \t]?-->/;

/**
 * Reading view repair.
 *
 * Markdown reads a line that starts with an HTML comment as raw HTML, to the end of that line.
 * A line that starts with a span marker then shows its Markdown syntax as plain characters.
 * This processor renders such a line again without the markers.
 */
export function createReadingViewFix(app: App) {
	return async (el: HTMLElement, ctx: MarkdownPostProcessorContext): Promise<void> => {
		const info = ctx.getSectionInfo(el);
		if (!info) return;
		const lines = info.text.split('\n').slice(info.lineStart, info.lineEnd + 1);
		if (!STARTS_WITH_MARKER.test(lines[0] ?? '')) return;
		const source = lines.join('\n').replace(markerRegex(), '');
		if (source.trim().length === 0) return;
		const child = new MarkdownRenderChild(el);
		ctx.addChild(child);
		el.empty();
		await MarkdownRenderer.render(app, source, el, ctx.sourcePath, child);
	};
}
