# Transclusion — Design Spec (v0.1)

**Plugin Name:** Transclusion  
**Plugin ID:** `transclusion`

## Overview
Span-level, **materialized peer-to-peer transclusion** for Obsidian. A chunk of text (inline or multi-line) can live in multiple notes simultaneously—editing any copy updates all peers seamlessly.

Because every note holds the actual text inside invisible HTML comment markers, files stay 100% readable outside Obsidian and editing happens natively in CodeMirror 6 without nested-editor glitches.

---

## 1. Storage & Syntax

* **Inline span:**
  ```markdown
  The protocol requires <!-- tx:8f3a9c -->zero-trust key rotation<!-- /tx:8f3a9c --> in production.
  ```
* **Multi-line / block span:**
  ```markdown
  <!-- tx:8f3a9c -->
  - Step 1: Rotate keys
  - Step 2: Invalidate sessions
  <!-- /tx:8f3a9c -->
  ```
* **Peer model:** No master/replica hierarchy. Every occurrence is an equal peer addressed by `SpanId` (6–8 char base36/nanoid). Renaming or moving notes never breaks links.
* **Parser rules:**
  * Ignore markers inside inline code (`` `...` ``) and fenced code blocks (```` ``` ````).
  * Nested spans are allowed as a strict DAG (cycles rejected; updates propagate bottom-up).

---

## 2. Sync & Performance Model

Typing latency stays at **0 ms** by decoupling local edits from vault I/O:

1. **Local Typing:** Native CM6 edit; zero synchronous parsing or syncing on keydown.
2. **Open-Pane Sync:** Debounced (`150–250 ms`). Dispatches in-memory CM6 transactions to all other open `EditorView`s containing `SpanId`, tagged with a `SyncOrigin` annotation to prevent echo loops.
3. **Background Disk Sync:** Unopened peer files are updated via an async `vault.process()` queue (max concurrency: 4) with dirty-state coalescing.
4. **Startup Index:** `Map<SpanId, Set<SpanOccurrence>>` hydrated on `layoutReady` from a persisted `mtime` + content-hash cache in `data.json`.
5. **Conflict Policy (v0.1):** Compare peer hashes against `lastSyncedHash` on open/sync. If 2+ peers diverged externally (e.g., Git/Obsidian Sync), freeze sync for that `SpanId` and notify the user rather than silently overwriting.

---

## 3. UX & User Flows

### Core Loop (Command Palette)
No default hotkeys are bound; all actions live under the **Transclusion** command prefix (bindable in Obsidian Hotkeys):

* **`Transclusion: Create span from selection`:** Wraps the current selection in `<!-- tx:id -->...<!-- /tx:id -->`, registers the span, and auto-copies the span reference to the clipboard.
* **`Transclusion: Paste synced span`:** Inserts the materialized peer span at the cursor and registers the current note as a peer. Standard `Cmd/Ctrl+C` / `Cmd/Ctrl+V` remains plain text to prevent accidental linking.
* **`Transclusion: Unlink span at cursor`:** Strips markers from the current note only, leaving static Markdown behind.

### Visual States (Live Preview)
* **Resting (cursor outside):** Subtle `1px dotted` underline (inline) or `2px` muted left-gutter bar (multi-line) using `--text-faint`. No background tint.
* **Active (cursor inside):** Border/bar subtly accents (`--interactive-accent`) and a compact **trailing-edge chip** (`⇄`) appears at the end of the span. Clicking the chip copies the span reference for Instant Paste (`✓` confirmation).

### Guardrails
* **Empty-span protection:** Deleting all text inside a span pauses propagation and prompts: *Unlink here* vs. *Delete in all peers*.
* **Boundary backspace:** Pressing `Backspace` immediately after a hidden closing marker protects the marker rather than corrupting the HTML comment.

---

## 4. CM6 Editor & Regression Guarantees

* **Focus:** Hidden markers are registered as `EditorView.atomicRanges` so arrow keys and cursor jumps never get trapped inside comment tags.
* **Keyboard & Undo:** Local edits use the host editor's undo stack; incoming remote sync transactions use `Transaction.addToHistory.of(false)` so undoing in Note A doesn't corrupt Note B.
* **Scroll Stability:** Synchronous `StateField` decorations prevent layout reflow; remote multi-line edits above the viewport preserve scroll position (`scrollIntoView: false`).
* **Pane Lifecycle:** All state derives from `EditorState` + `SpanRegistry` (no stale DOM refs), cleanly surviving Live Preview / Source / Reading View toggles and split-pane remounts.

---

## 5. Scope

* **v0.1:** Command Palette create/paste/unlink flows, resting + active trailing-edge chip, live open-pane + background disk sync, conflict freeze, CM6 regression test suite (`vitest`).
* **Deferred (v0.2+):** Inline fuzzy suggester (`((` / `/tx`), Peer Pill Popover (peer list, jump-to-note, aliases), 3-way conflict diff modal.