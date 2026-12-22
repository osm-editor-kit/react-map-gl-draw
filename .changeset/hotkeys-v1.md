---
'@osm-editor-kit/react-map-gl-draw': patch
---

The keys for undo and redo now use `@tanstack/react-hotkeys` 1.x. An app that uses version 1 itself no longer bundles a second copy of the library. The keys and their behavior stay the same.
