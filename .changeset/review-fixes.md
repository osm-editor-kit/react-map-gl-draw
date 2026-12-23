---
'@osm-editor-kit/react-map-gl-draw': patch
---

Fixes from a review of the whole package.

Changes in quick succession are no longer lost: fast clicks with `keepTool` keep every shape, and a held Cmd/Ctrl+Z takes every step. This also holds when the app applies `onChange` with a delay.

Undo and redo keep properties that the app changed on its own.

Move handle: it can be released outside the map, no longer lags behind the pointer by the first step of the drag, sits in the middle of small polygons, and moves above the line when the selection changes from a polygon to a line.

Deleting: after an insert was cancelled with Escape or a second finger, Delete no longer removes a neighbouring corner. Deleting a line while it is being continued ends the continuation, and Delete on a clicked end corner removes that corner.

`closeLines` respects `limits`: a line does not become a polygon where none is allowed.

A point or line on top of the selected polygon can be clicked and dragged.

`snap` no longer throws while the map style is loading.

`react-dom` is now listed as a peer dependency. `react-map-gl` already requires it.
