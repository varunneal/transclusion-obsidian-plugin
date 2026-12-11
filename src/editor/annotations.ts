import { Annotation } from '@codemirror/state';

/**
 * Marks a transaction that the sync engine sends to a peer editor.
 * The change listener ignores these transactions, so a synced edit never starts a new sync.
 */
export const syncOrigin = Annotation.define<boolean>();

/** Marks an edit made by a plugin command. The marker guard does not change these edits. */
export const txInternal = Annotation.define<boolean>();
