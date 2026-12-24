## What it is

An editable JSON document: **JsonTree**'s treegrid with editing, undo, and a strict rule about what reaches the caller.

## The contract

```
@json?   — starting document as text. Followed until the first edit; the editor owns it from then on
@value?  — starting document as a plain JavaScript value
@label?  — accessible name for the grid
@expandAll?, @query?, @pageSize? — as JsonTree
@indent? — spaces per indent level in the emitted text. Default 2; 0 is compact
@historyLimit? — undo depth. Default 200
@readonly? — nothing can be edited; the grid still navigates and copies
@onChange? — fires after every committed edit, ALWAYS with a valid document
@onIssue?  — fires when an edit is rejected or degraded

<:empty>
```

**`@onChange` always carries a valid document** — the serialised text _and_ the plain value — and never fires for a pending or rejected edit. That is the contract's centre: **a caller can persist the payload unconditionally**, with no "is this parseable yet" check at the boundary.

**Invalid state is surfaced, never resolved by coercing the data.** An unreadable number, a duplicate property name, a lossy type change all go to `@onIssue` for the caller to render. The editor does not quietly make the document valid, because the quiet fix is how a value silently changes meaning.

**The editor owns the document from the first edit on.** Until then, a later `@json` or `@value` replaces the tree, or the paste box's text; after it, changes to them do not push into a live editor.

**A blank document is a paste box.** With no `@json` or `@value`, or an empty `{}` or `[]`, an editable editor shows a textarea in place of the grid. Text that parses into a non-empty object or array becomes the tree on that keystroke, takes focus on its first row, and goes out through `@onChange`; a lone number, string, boolean or `null` waits until the textarea loses focus, since `1` is also the start of `123`. An empty `{}` or `[]` of the kind the document already is leaves it as it was; the other kind commits on blur, so a blank object can become a blank array. Text typed into the box that still doesn't parse on blur shows the parser's message under it, announced, and goes to `@onIssue`, as do a parsed document's warnings, such as a duplicate property name. A `@json` that doesn't parse also counts as blank: the paste box starts with that text and its error, so it can be repaired, and any valid text it is repaired to, `{}` included, goes out through `@onChange`. The box shows under a filter too, since a blank document has no rows to filter. Removing the last entry, or undoing back to an empty document, brings the paste box back and moves focus into it when focus was in the grid; Ctrl/Cmd+Z in the box, before anything is typed in it, undoes the removal. A pressed Undo or Redo that disables itself moves focus back to the row that had it, or the first row if that one is gone, or into the paste box when the document is blank. Text typed in the box counts only for the `@json` it was typed over: a different `@json` replaces it, and so does a document that replaces the box. Setting the same `@json` again keeps it. A read-only blank document shows a notice instead, saying the document is empty, or giving the parser's message when `@json` doesn't parse. `<:empty>` replaces the paste box and the notice; focus that was in the grid then moves to Undo.

**`@readonly` keeps navigation and copying.** A read-only JSON view is still a view you want to move around in.

## Prior art

Built on the kit's own **JsonTree**, which is itself modelled on JsonTree.js as a specification.

Where Pretui is better: the valid-only change channel. Most JSON editors are a text area with syntax highlighting, which means every keystroke is a potentially invalid document and the caller owns the parsing. A structured editor that only emits valid documents moves that problem out of every consumer.

Where it is thinner: no schema validation, no JSON Pointer navigation, no diff or merge, and no text mode — this is structural editing only, so a reader can paste a document wholesale only into a blank editor.

## Accessibility

- **Everything JsonTree provides**: `role='treegrid'`, `aria-level` per row, one tab stop with arrow navigation.
- **Treegrid is the right pattern precisely because rows have controls.** An editable JSON tree where the edit affordance is unreachable by keyboard would be a read-only editor for a lot of people.
- **Rejected edits are reported rather than silently reverted**, which is the difference between "that did not work" and nothing happening.
- **Undo is bounded at `@historyLimit`** and is the recovery path for an edit that was accepted but wrong.
- **`@pageSize` truncation applies here too**, and an editor showing 100 of 10,000 children is editing a partial view — a reader who is not told is being misled.

## Theming

Inherited from **JsonTree** — `--pretui-json-indent`, `--pretui-json-row-height`, `--pretui-json-max-height`, `--destructive-ink` for rejected edits.

`@indent` here is a different thing from the tree's indent token: it is spaces in the _emitted text_, not pixels on screen. Both exist because one is a serialisation choice and the other is a display one.

The styles sit in `@layer PretComponent`, so a caller's unlayered CSS overrides them without a more specific selector.
