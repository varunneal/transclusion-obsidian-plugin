// jsdom has no layout engine. CodeMirror asks for these measurements when it draws.
const emptyRects = () => ({ length: 0, item: () => null, [Symbol.iterator]: [][Symbol.iterator] }) as unknown as DOMRectList;
const zeroRect = () => ({ x: 0, y: 0, top: 0, left: 0, right: 0, bottom: 0, width: 0, height: 0, toJSON: () => ({}) }) as DOMRect;

Range.prototype.getClientRects = emptyRects;
Range.prototype.getBoundingClientRect = zeroRect;
if (!Element.prototype.getClientRects) Element.prototype.getClientRects = emptyRects;
if (!('ResizeObserver' in globalThis)) {
	(globalThis as Record<string, unknown>).ResizeObserver = class {
		observe() {}
		unobserve() {}
		disconnect() {}
	};
}

// Obsidian adds these DOM helpers to every window. The widgets use them.
interface SpanInfo {
	cls?: string;
	text?: string;
	attr?: Record<string, string>;
}
function makeSpan(info: SpanInfo = {}): HTMLSpanElement {
	const el = document.createElement('span');
	if (info.cls) el.className = info.cls;
	if (info.text) el.textContent = info.text;
	for (const [name, value] of Object.entries(info.attr ?? {})) el.setAttribute(name, value);
	return el;
}
(globalThis as Record<string, unknown>).createSpan = makeSpan;
(Node.prototype as unknown as Record<string, unknown>).createSpan = function (this: Node, info?: SpanInfo) {
	return this.appendChild(makeSpan(info));
};
