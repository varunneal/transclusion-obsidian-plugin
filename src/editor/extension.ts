import { Prec, type Extension } from '@codemirror/state';
import { clipboardGuard } from './clipboard';
import { decoField } from './decorations';
import { exitSpanKeymap } from './exit';
import { markerGuard } from './guard';
import { frozenField, txHost, type TxHost } from './host';
import { syncListener } from './listener';
import { spanField } from './spanField';

/** The complete editor extension. The host connects it to the plugin. */
export function transclusionExtension(host: TxHost): Extension {
	return [
		txHost.of(host),
		spanField,
		frozenField,
		decoField,
		markerGuard,
		Prec.highest(clipboardGuard),
		exitSpanKeymap,
		syncListener,
	];
}
