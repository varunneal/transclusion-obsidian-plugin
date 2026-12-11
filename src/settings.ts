import { App, PluginSettingTab, Setting } from 'obsidian';
import type TransclusionPlugin from './main';

export interface TransclusionSettings {
	/** Delay between the last keystroke and the sync to other notes, in milliseconds. */
	syncDelayMs: number;
	/** Show each span as a link between its notes in the graph view. */
	graphLinks: boolean;
}

export const MIN_SYNC_DELAY = 150;
export const MAX_SYNC_DELAY = 250;

export const DEFAULT_SETTINGS: TransclusionSettings = {
	syncDelayMs: 200,
	graphLinks: true,
};

export function normalizeSettings(raw: Partial<TransclusionSettings> | null | undefined): TransclusionSettings {
	const delay = Number(raw?.syncDelayMs);
	return {
		syncDelayMs: Number.isFinite(delay)
			? Math.min(MAX_SYNC_DELAY, Math.max(MIN_SYNC_DELAY, Math.round(delay)))
			: DEFAULT_SETTINGS.syncDelayMs,
		graphLinks: typeof raw?.graphLinks === 'boolean' ? raw.graphLinks : DEFAULT_SETTINGS.graphLinks,
	};
}

export class TransclusionSettingTab extends PluginSettingTab {
	constructor(
		app: App,
		private readonly plugin: TransclusionPlugin,
	) {
		super(app, plugin);
	}

	display(): void {
		const { containerEl } = this;
		containerEl.empty();
		const engine = this.plugin.engine;

		new Setting(containerEl)
			.setName('Sync delay')
			.setDesc('Time between the last keystroke and the update of the other copies, in milliseconds.')
			.addSlider((slider) =>
				slider
					.setLimits(MIN_SYNC_DELAY, MAX_SYNC_DELAY, 10)
					.setValue(this.plugin.settings.syncDelayMs)
					.setDynamicTooltip()
					.onChange(async (value) => {
						this.plugin.settings.syncDelayMs = value;
						await this.plugin.saveNow();
					}),
			);

		new Setting(containerEl)
			.setName('Show spans in the graph')
			.setDesc(
				'Notes that hold the same span get a link in the graph view. The plugin writes nothing to the notes. ' +
					'The backlinks pane does not show these links. The filters of the graph view have the same toggle.',
			)
			.addToggle((toggle) =>
				toggle.setValue(this.plugin.settings.graphLinks).onChange(async (value) => {
					await this.plugin.setGraphLinks(value);
				}),
			);

		const spanCount = engine.registry.records.size;
		const frozen = [...engine.frozenIds()];
		new Setting(containerEl)
			.setName('Index')
			.setDesc(
				`${spanCount} ${spanCount === 1 ? 'span' : 'spans'} in this vault. ` +
					(frozen.length === 0 ? 'No span has a conflict.' : `Sync is paused for ${frozen.length}.`),
			)
			.addButton((button) =>
				button.setButtonText('Rebuild index').onClick(async () => {
					button.setDisabled(true);
					await engine.rebuild();
					this.display();
				}),
			);

		for (const id of frozen) {
			const notes = engine
				.pathsOf(id)
				.map((path) => path.replace(/\.md$/, ''))
				.join(', ');
			new Setting(containerEl)
				.setName(`Paused span ${id}`)
				.setDesc(
					`Copies in: ${notes || 'no note'}. Put the cursor in the copy to keep, then run the command "Resolve conflict: keep this copy".`,
				);
		}
	}
}
