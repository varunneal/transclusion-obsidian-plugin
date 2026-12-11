import { Setting, type App, type ToggleComponent, type View } from 'obsidian';

const GRAPH_VIEW_TYPES = ['graph', 'localgraph'];
const ROW_CLASS = 'tx-graph-toggle';

/** The part of the graph view that this file uses. The graph view is not in the public typings. */
interface GraphViewLike extends View {
	dataEngine?: { filterOptions?: { childrenEl?: HTMLElement } };
}

/**
 * Adds a "Transclusions" toggle to the Filters section of each graph view.
 *
 * The toggle is the same setting as "Show spans in the graph" in the plugin settings,
 * so it applies to all graphs. If a later version of Obsidian changes the graph controls,
 * the toggle does not appear and the setting in the plugin settings still works.
 */
export class GraphToggle {
	private rows = new Map<HTMLElement, ToggleComponent>();

	constructor(
		private readonly app: App,
		private readonly get: () => boolean,
		private readonly set: (value: boolean) => void,
	) {}

	/** Adds the toggle to each graph view that does not have it. Safe to call again. */
	attach(): void {
		for (const [row] of this.rows) if (!row.isConnected && !row.parentElement) this.rows.delete(row);
		for (const type of GRAPH_VIEW_TYPES) {
			for (const leaf of this.app.workspace.getLeavesOfType(type)) {
				try {
					this.attachTo(leaf.view);
				} catch (error) {
					console.error('Transclusion: the graph toggle failed', error);
				}
			}
		}
	}

	private attachTo(view: GraphViewLike): void {
		const section =
			view.dataEngine?.filterOptions?.childrenEl ??
			view.containerEl.querySelector<HTMLElement>('.graph-control-section.mod-filter .tree-item-children');
		if (!section || section.querySelector(`.${ROW_CLASS}`)) return;
		const setting = new Setting(section)
			.setName('Transclusions')
			.setTooltip('Show a link between notes that hold the same span.')
			.setClass('mod-toggle')
			.setClass(ROW_CLASS);
		setting.addToggle((toggle) => {
			toggle.setValue(this.get()).onChange((value) => {
				if (value !== this.get()) this.set(value);
			});
			this.rows.set(setting.settingEl, toggle);
		});
	}

	/** Shows a new value of the setting in each toggle. */
	sync(): void {
		const value = this.get();
		for (const toggle of this.rows.values()) if (toggle.getValue() !== value) toggle.setValue(value);
	}

	detach(): void {
		for (const row of this.rows.keys()) row.remove();
		this.rows.clear();
	}
}
