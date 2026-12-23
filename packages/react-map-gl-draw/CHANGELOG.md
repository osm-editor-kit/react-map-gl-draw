# @osm-editor-kit/react-map-gl-draw

## 1.0.1

### Patch Changes

- b6305b8: The keys for undo and redo now use `@tanstack/react-hotkeys` 1.x. An app that uses version 1 itself no longer bundles a second copy of the library. The keys and their behavior stay the same.
- 087dbc4: Fixes from a review of the whole package.

  Changes in quick succession are no longer lost: fast clicks with `keepTool` keep every shape, and a held Cmd/Ctrl+Z takes every step. This also holds when the app applies `onChange` with a delay.

  Undo and redo keep properties that the app changed on its own.

  Move handle: it can be released outside the map, no longer lags behind the pointer by the first step of the drag, sits in the middle of small polygons, and moves above the line when the selection changes from a polygon to a line.

  Deleting: after an insert was cancelled with Escape or a second finger, Delete no longer removes a neighbouring corner. Deleting a line while it is being continued ends the continuation, and Delete on a clicked end corner removes that corner.

  `closeLines` respects `limits`: a line does not become a polygon where none is allowed.

  A point or line on top of the selected polygon can be clicked and dragged.

  `snap` no longer throws while the map style is loading.

  `react-dom` is now listed as a peer dependency. `react-map-gl` already requires it.

## 1.0.0

### Major Changes

- 2b7ca0a: First stable release. Stable API to draw and edit points, lines and polygons on a react-map-gl map as a controlled React component: value in, onChange out, styles as layer styles. The API follows semantic versioning from here on; nothing changes compared to 0.2.1.

## 0.2.1

### Patch Changes

- f3863a6: `createId` is told the type of the new shape (`'point'`, `'line'` or `'polygon'`), so ids can
  be told apart per type. A hidden `<DrawLoupe>` no longer follows the pointer, so it requests no
  tiles while it is not shown.

## 0.2.0

### Minor Changes

- 6dfa7b5: Add `<DrawLoupe>`, a magnifier that follows the corner being placed or dragged, and the hooks
  `useDrawDraft` (the shape still being drawn) and `useDrawFocus` (the corner being worked on).
  The rubber band now ends when the pointer leaves the map.

## 0.1.0

### Minor Changes

- 146ff21: Undo and redo. `createDrawHistory()` passed as the new `history` option keeps every finished change as one step; `useDraw` returns `undo()`, `redo()`, `canUndo` and `canRedo`, and `<DrawLayers>` listens for Cmd/Ctrl+Z, Shift+Cmd/Ctrl+Z and Ctrl+Y. While a line or polygon is drawn, a step is one corner (also without `history`). `replace(next)` applies a change from outside the map as a step.

  `historyKey` names what is edited when one surface edits different records in turn; steps are only offered under the key they were recorded with.

  `onChange` is now called once the map has drawn a change that was not already visible as the preview of a drag (at most 250 ms later), so the app's reaction does not delay it.

  `onChange` now also reports `{ reason: 'undo' | 'redo' | 'replace' }`, without a `featureId`.

  New dependency: `@tanstack/react-hotkeys` for the undo and redo keys.

## 0.0.2

### Patch Changes

- Release (patch).
