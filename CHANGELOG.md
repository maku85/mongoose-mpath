# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [4.1.0](https://github.com/maku85/mongoose-mpath/releases/tag/v4.1.0) - 2026-12-10

### Added

- `Model.verifyPaths()` lists the documents whose `path` does not match their `parent` chain.
- `Model.rebuildPaths()` recomputes those paths from the `parent` references with `$graphLookup`. It replaces the
  migration loop previously documented under "Existing data".

### Changed

- `getChildrenTree()` filters `minLevel` and `maxLevel` in the query instead of loading the whole tree and filtering it
  in memory. `options.limit` and `options.skip` now apply after the level filter, and documents without `path` (e.g.
  written by `insertMany()`) are no longer returned when a level is set. `maxLevel` has no default cap (was 9999).
- The descendants of a moved document are updated in a `post('save')` hook instead of `pre('save')`. A `post('save')`
  hook of yours registered before `schema.plugin(mpathPlugin)` runs before them and sees the old descendant paths;
  register it after the plugin to see the new ones. The promise of `save()` still resolves after every update.

### Fixed

- A `save()` that moved a node and then failed (e.g. on a duplicate key) left its descendants with the new path. The
  descendants are now updated only after the node is written.
- Moving a document loaded without its `path` (e.g. `findById(id, 'name')`) did not move its descendants. The old path is
  now read from the database, in the same query that reads the parent.
- Inside a transaction, a child of a parent created in the same transaction failed with `parent not found`, and the
  descendants of a moved document were updated outside the transaction. The hooks now use the document's session.
- Saving a moved document again after its transaction was aborted left the document with its old path.

## [4.0.0](https://github.com/maku85/mongoose-mpath/releases/tag/v4.0.0) - 2026-12-07

### Added

- TypeScript types: `MpathOptions`, `MpathFields`, `MpathVirtuals`, `MpathMethods`, `MpathStatics`, `MpathModel`, `MpathDocument`, `MpathTree`, `MpathTreeArgs`.

### Changed

- Source rewritten in TypeScript and published as compiled CommonJS in `dist/`. `require('mongoose-mpath')` still returns the plugin function with `.util`.
- Support Mongoose 6.x to 9.x. `mongoose` is now a peer dependency.
- Delete hooks run on `document.deleteOne()`, and on `document.remove()` with Mongoose 6 (it no longer exists in Mongoose 7+).
- Descendant paths are rewritten with a single server-side `updateMany` (requires MongoDB >= 4.2; Mongoose 9 itself requires MongoDB >= 4.4).
- `getChildrenTree()` rejects on query errors instead of logging them and resolving `undefined`.

### Fixed

- Path separators and ids with regex characters (e.g. `|`, `.`) no longer match unrelated documents.
- Saving with a parent that does not exist now fails with a clear error.
- Moving a node under itself or one of its descendants is rejected instead of corrupting paths.
- `doc.getChildrenTree()` without arguments no longer throws.
- `getChildrenTree()` no longer mutates the `filters`, `options` and `fields` passed in.
- `getImmediateChildren()`, `getAllChildren()` and `getAncestors()` no longer mutate the `conditions` passed in.
- Saving a child of a document without `path` (e.g. written by `insertMany()` or before the plugin was added) fails with a clear error instead of a `TypeError`; in 3.x it silently stored a corrupted path.
- `getChildrenTree()` supports exclusion projections (`fields: '-name'` or `{ name: 0 }`), which made the query fail.
- `getChildrenTree()` honours sort strings (`'name -age'`) and `'desc'`/`'descending'` sort values; they were silently ignored.

### Removed

- Removed support for Mongoose < 6 and Node.js < 22.12 (Node.js 20 is end-of-life).
- Removed dependency `stream-worker`.
- Removed the `lib/` folder and root `index.js`. The package now has an `exports` map: deep imports like `mongoose-mpath/lib/mpath` no longer work.

## [3.0.2](https://github.com/maku85/mongoose-mpath/releases/tag/v3.0.2) - 2023-02-05

### Changed

- `getAncestors()` sorts the result by level by default.

## [3.0.1](https://github.com/maku85/mongoose-mpath/releases/tag/v3.0.1) - 2022-12-30

### Changed

- `modelName` plugin option is required.

## [3.0.0](https://github.com/maku85/mongoose-mpath/releases/tag/v3.0.0) - 2022-12-29

### Added

- Added support for Mongoose 6.x
- Added required field `modelName` to plugin options.

### Removed

- Removed support for Mongoose <6.x
- Removed support for Node.js 12.x

## 2.3.1 to 2.4.14

### Changed

- Updated dependencies

## [2.3.0](https://github.com/maku85/mongoose-mpath/releases/tag/v2.3.0) - 2020-09-17

### Added

- Added parameter `maxLevel` to `getChildrenTree()`
