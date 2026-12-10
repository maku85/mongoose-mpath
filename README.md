# Mongoose Materialized Path [![npm version](https://badge.fury.io/js/mongoose-mpath.svg)](https://www.npmjs.com/package/mongoose-mpath) [![test](https://github.com/maku85/mongoose-mpath/actions/workflows/test.yml/badge.svg)](https://github.com/maku85/mongoose-mpath/actions/workflows/test.yml)

> Mongoose plugin for tree hierarchy using the [materialized path pattern](https://docs.mongodb.com/manual/tutorial/model-tree-structures-with-materialized-paths/).

## Requirements

- Node.js >= 22.12
- Mongoose 6, 7, 8 or 9 (peer dependency, install it yourself)
- MongoDB >= 4.2, within the range supported by your Mongoose version:

| Mongoose | MongoDB   |
| -------- | --------- |
| 6.x      | 4.2 – 6.0 |
| 7.x      | 4.2 – 7.0 |
| 8.x      | 4.2 – 8.2 |
| 9.x      | 4.4 – 9.0 |

Supported versions follow the projects themselves: when Node.js stops supporting a version or Mongoose stops releasing a major,
it is dropped in the next major of this plugin.

## Installation

```shell
npm install mongoose mongoose-mpath
```

## Setup

> **Important note**
>
> This plugin adds `parent`, `path` and `children` fields to the schema. You should not define them in the schema which the plugin is enabled on.

**Semantics**

```javascript
MySchema.plugin(MpathPlugin, [PLUGIN OPTIONS]);
```

**Plugin options**

```javascript
const options = {
  modelName: 'MyModel', // Name of model
  pathSeparator: '#', // (optional) String used to separate ids in path
  onDelete: 'REPARENT', // (optional) 'REPARENT' or 'DELETE'
  idType: Schema.ObjectId, // (optional) Type used for model id
};
```

**Example setup**

```javascript
import Mongoose from 'mongoose';
import MpathPlugin from 'mongoose-mpath';

const LocationSchema = new Mongoose.Schema({ name: String });
LocationSchema.plugin(MpathPlugin, { modelName: 'Location' });

const LocationModel = Mongoose.model('Location', LocationSchema);

const europe = new LocationModel({ name: 'europe' });
const sweden = new LocationModel({ name: 'sweden', parent: europe });
const stockholm = new LocationModel({ name: 'stockholm', parent: sweden });

await europe.save();
await sweden.save();
await stockholm.save();
```

At this point in mongoDB you will have documents similar to

```
{
  "_id" : ObjectId("50136e40c78c4b9403000001"),
  "name" : "europe",
  "path" : "50136e40c78c4b9403000001"
}
{
  "_id" : ObjectId("50136e40c78c4b9403000002"),
  "name" : "sweden",
  "parent" : ObjectId("50136e40c78c4b9403000001"),
  "path" : "50136e40c78c4b9403000001#50136e40c78c4b9403000002"
}
{
  "_id" : ObjectId("50136e40c78c4b9403000003"),
  "name" : "stockholm",
  "parent" : ObjectId("50136e40c78c4b9403000002"),
  "path" : "50136e40c78c4b9403000001#50136e40c78c4b9403000002#50136e40c78c4b9403000003"
}
```

The `path` is used for recursive methods and is kept up to date by the plugin if the `parent` is changed.

`save()` is rejected when:

- `parent` points to a document that does not exist;
- the new `parent` is the document itself or one of its descendants (it would create a cycle).

### Deleting documents

Delete documents with `document.deleteOne()` (or `document.remove()` on Mongoose 6): the plugin then applies the `onDelete` option.

- `'REPARENT'` (default): the children of the deleted document are moved to its parent (or become root nodes).
- `'DELETE'`: all descendants are deleted too.

```javascript
await sweden.deleteOne(); // stockholm and skansen are now under europe
```

### What bypasses the plugin

The plugin works through document middleware (`save()`, `deleteOne()`). Operations that skip it do not update the tree:

- query-level deletes (`Model.deleteOne()`, `Model.deleteMany()`, `Model.findOneAndDelete()`) leave the children of the deleted documents untouched;
- query-level updates of `parent` (`Model.updateOne()`, `Model.findOneAndUpdate()`, `bulkWrite()`) do not update `path`;
- `Model.insertMany()` and documents written before the plugin was added have no `path`;
- deleting a document loaded without `path` or `parent` (e.g. `findById(id, 'name')`) leaves its descendants untouched,
  or reparents them as roots;
- with Mongoose 6, `Model.bulkSave()` moves the descendants of a moved document but not the document itself.

The descendants of a moved document are updated after the document is written, in a `post('save')` hook. Your own
`post('save')` hooks see the new descendant paths only if they are registered after `schema.plugin(mpathPlugin)`. If
that update fails (e.g. on a network error), `save()` rejects but the document is already written with its new path,
and saving it again does not retry the update: run [`rebuildPaths()`](#rebuildpaths).

The hooks read and write through the document's session: a document saved with `save({ session })` or loaded with
`.session(session)` is moved or deleted inside the transaction. Two cases are not covered:

- with Mongoose 6, `doc.deleteOne({ session })` does not attach the session to the document: load it with
  `.session(session)` first;
- a transaction that relies on `transactionAsyncLocalStorage` instead of passing the session explicitly.

### Existing data

Documents without a `path` cannot be used as parents: `save()` rejects their children. To add the plugin to a collection
that already has data, or to repair documents written by `insertMany()` or by any operation listed above, rebuild the
paths from the `parent` references:

```javascript
const unrepairable = await LocationModel.rebuildPaths();
// documents whose parent does not exist or whose parents form a cycle: fix their `parent`, then run it again
```

`verifyPaths()` lists the same mismatches without writing anything: run it in a test or a periodic check to catch
writes that bypass the plugin. Both read the whole collection: they are maintenance operations, not request-time ones.
They use `$graphLookup`, which cannot read a sharded collection before MongoDB 5.1.

### Materialized path or `$graphLookup`?

MongoDB can also walk a tree that stores only `parent`, with the
[`$graphLookup`](https://www.mongodb.com/docs/manual/reference/operator/aggregation/graphLookup/) aggregation stage.
Neither is better in general:

|                                | mongoose-mpath (`path` stored)                                    | `parent` only + `$graphLookup`                                                           |
| ------------------------------ | ----------------------------------------------------------------- | ---------------------------------------------------------------------------------------- |
| Move a subtree                 | rewrites the `path` of every descendant                           | one write                                                                                |
| Derived data that can go stale | `path`, see [What bypasses the plugin](#what-bypasses-the-plugin) | none                                                                                     |
| All descendants                | one index scan                                                    | one indexed query per level                                                              |
| Sort and paginate descendants  | a normal `find()` with `sort`, `skip`, `limit`                    | hard: the result is one array, in no order                                               |
| Limits                         | none in practice                                                  | the result array lives in one document (16 MB), the stage is limited to 100 MB of memory |

Use the plugin when the tree is read often and moved rarely; store only `parent` when the tree changes often, is small,
or is written by code that does not go through Mongoose.

## TypeScript

Types are included. A Mongoose plugin cannot add its fields and methods to your schema type by itself,
so pass the plugin types to `Schema` and `model`:

```typescript
import { model, Schema } from 'mongoose';
import MpathPlugin, {
  type MpathFields,
  type MpathMethods,
  type MpathModel,
  type MpathStatics,
  type MpathVirtuals,
} from 'mongoose-mpath';

interface Location {
  name: string;
}

const LocationSchema = new Schema<
  Location & MpathFields,
  MpathModel<Location>,
  MpathMethods<Location>,
  Record<string, never>,
  MpathVirtuals,
  MpathStatics<Location>
>({ name: String });
LocationSchema.plugin(MpathPlugin, { modelName: 'Location' });

const LocationModel = model<Location & MpathFields, MpathModel<Location>>(
  'Location',
  LocationSchema
);

const europe = await LocationModel.findOne({ name: 'europe' });
europe?.level; // number
const tree = await europe?.getChildrenTree(); // nodes typed as documents, with typed `children`
```

With a custom `idType`, pass the id type as second parameter, e.g. `MpathFields<string>` and `MpathModel<Location, string>`.

The default import needs `esModuleInterop` (on by default with `"module": "nodenext"`); otherwise use
`import MpathPlugin = require('mongoose-mpath')`.

Query options passed as arguments do not change the result type: with `{ lean: true }` the methods resolve to plain objects
but are typed as documents. `getImmediateChildren()`, `getAllChildren()` and `getParent()` return a query: chain `.lean()`
instead (e.g. `doc.getAllChildren().lean()`) to get the lean type.

With TypeScript >= 6, add `"types": ["node"]` to your `tsconfig.json`: Mongoose's types need the Node.js types, which are no
longer loaded by default.

## Upgrading to 4.x

### From 3.x

Version 4 still supports Mongoose 6, so you can upgrade the plugin without upgrading Mongoose.

- Install `mongoose` yourself: it is now a peer dependency (6.x to 9.x).
- Node.js >= 22.12 and MongoDB >= 4.2 are required.
- If you also upgrade to Mongoose 7 or later, replace `document.remove()` (removed by Mongoose) with `document.deleteOne()`.
- `getChildrenTree()` now rejects on errors instead of logging them and resolving `undefined`.
- `save()` now rejects a missing `parent`, a `parent` without `path` (see [Existing data](#existing-data)) and a `parent`
  that would create a cycle.
- Deep imports such as `mongoose-mpath/lib/mpath` no longer exist: import `mongoose-mpath`.

See the [changelog](CHANGELOG.md) for the full list.

### From 2.x

Version 2 runs on Mongoose 5, which is no longer supported: upgrade Mongoose to 6 or later first, following its migration
guides ([to 6](https://mongoosejs.com/docs/migrating_to_6.html), [to 7](https://mongoosejs.com/docs/migrating_to_7.html),
[to 8](https://mongoosejs.com/docs/migrating_to_8.html), [to 9](https://mongoosejs.com/docs/migrating_to_9.html)).
Then, in addition to the [changes from 3.x](#from-3x):

- Pass the model name to the plugin: `schema.plugin(MpathPlugin, { modelName: 'Location' })`. It is now required and
  must match the name given to `mongoose.model()`.
- Conditions wrapped in `$query` (e.g. `doc.getAllChildren({ $query: { name: 'x' } })`) are no longer supported: pass the
  conditions directly (`doc.getAllChildren({ name: 'x' })`).
- `getAncestors()` returns a promise instead of a query, so it cannot be chained (`.lean()`, `.populate()`, ...): pass
  `fields` and `options` instead. Ancestors are sorted from the root down unless `options.sort` is given.

## API

- [`getAncestors()`](#getancestors)
- [`getAllChildren()`](#getallchildren)
- [`getImmediateChildren()`](#getimmediatechildren)
- [`getChildrenTree()`](#getchildrentree)
- [`getParent()`](#getparent)
- [`verifyPaths()`](#verifypaths)
- [`rebuildPaths()`](#rebuildpaths)
- [`level`](#level)

All examples below are based on the following document hierarchy:

```
africa
europe
 - norway
 - sweden
   -- stockholm
     --- skansen
```

### getAncestors()

Returns ancestors of a document, from the root down to the direct parent (unless `options.sort` is given). Returns a promise.

**Signature**

```
document.getAncestors([conditions], [fields], [options])
```

**Arguments**

- See official docs on [Model.find()](https://mongoosejs.com/docs/api/model.html#Model.find()) for description of arguments.

**Example**

```javascript
const ancestors = await stockholm.getAncestors({}); // (Array) [europe, sweden]
```

### getAllChildren()

Returns all descendants of a document. Returns a query (chain `.lean()`, `.populate()`, ... or `await` it).

**Signature**

```
document.getAllChildren([conditions], [fields], [options])
```

**Arguments**

- See official docs on [Model.find()](https://mongoosejs.com/docs/api/model.html#Model.find()) for description of arguments.

**Example**

```javascript
const children = await sweden.getAllChildren({}); // (Array) [stockholm, skansen]
const children = await stockholm.getAllChildren({}); // (Array) [skansen]
```

### getChildrenTree()

Returns all children of a document formatted as a tree hierarchy. Returns a promise.

**Signature**

```
document.getChildrenTree([args])    // as method
model.getChildrenTree([args])       // as static
```

**Arguments**

- (Object) `args`

  ```
  {
      (Object) filters: {},            // mongoose query filters
      (Object|String) fields: null,    // mongoose query fields (null equals all fields)
      (Object) options: {},            // mongoose query options
      (String) populate: '',           // string to passed to populate()
      (int) minLevel: 1,               // minimum level to include
      (int) maxLevel,                  // maximum level to include, no limit by default
      (Mongoose.document) rootDoc      // mongoose document
  }
  ```

  Example

  ```javascript
  const args = {
    filters: {author: 'vikpe'},
    fields: '_id name',
    options: {sort: 'name'},
    populate: 'repos',
    minLevel: 2,
    maxLevel: 4
  }
  ```

**Example**

```javascript
const tree = await sweden.getChildrenTree({});
// tree is an array similar to
/*
[
  {
    'name': 'stockholm',
    'children': [
      {
        'name': 'skansen',
        'children': [],          
      }
    ],
  }
]
*/
```

### getImmediateChildren()

Returns immediate children of a document. Returns a query.

**Signature**

```
document.getImmediateChildren([conditions], [fields], [options])
```

**Arguments**

- See official docs on [Model.find()](https://mongoosejs.com/docs/api/model.html#Model.find()) for description of arguments.

**Example**

```javascript
const children = await europe.getImmediateChildren({}); // (Array) [norway, sweden]
const children = await sweden.getImmediateChildren({}); // (Array) [stockholm]
```

### getParent()

Returns parent of a document, or `null` for a root. Returns a query.

**Signature**

```
document.getParent([fields], [options])
```

**Arguments**

- See official docs on [Model.find()](https://mongoosejs.com/docs/api/model.html#Model.find()) for description of arguments.

**Example**

```javascript
const parent = await sweden.getParent(); // (Object) europe
const parent = await stockholm.getParent(); // (Object) sweden
```

### verifyPaths()

Lists the documents whose `path` does not match their chain of `parent` references. Changes nothing. Returns a promise.

**Signature**

```
model.verifyPaths()
```

**Example**

```javascript
await LocationModel.updateOne({ _id: stockholm._id }, { path: 'wrong' }); // bypasses the plugin

const mismatches = await LocationModel.verifyPaths();
// [{ _id: stockholm._id, path: 'wrong', expectedPath: '<europe id>#<sweden id>#<stockholm id>' }]
```

`expectedPath` is `null` when the chain cannot be followed: a `parent` that does not exist, or a cycle.

### rebuildPaths()

Rewrites every `path` that does not match its chain of `parent` references, see [Existing data](#existing-data).
Returns a promise of the documents it could not repair, in the format of [`verifyPaths()`](#verifypaths).

**Signature**

```
model.rebuildPaths()
```

### level

A Virtual field that equals to the level of a document in the hierarchy.

**Signature**

```
(Number) document.level
```

**Example**

```
africa.level    // 1
sweden.level    // 2
skansen.level   // 4
```

### children

Placeholder variable populated when calling `.getChildrenTree()`.

## More examples

Given the following document hierarchy:

```
africa
europe
 - norway
 - sweden
   -- stockholm
     --- skansen
```

**getAncestors()**

```
europe.getAncestors()       // (Array) []
stockholm.getAncestors()    // (Array) [europe, sweden]
skansen.getAncestors()      // (Array) [europe, sweden, stockholm]
```

**getAllChildren()**

```
europe.getAllChildren()       // (Array) [norway, sweden, stockholm, skansen]
stockholm.getAllChildren()    // (Array) [skansen]
skansen.getAllChildren()      // (Array) []
```

**getImmediateChildren()**

```
europe.getImmediateChildren()       // (Array) [norway, sweden]
stockholm.getImmediateChildren()    // (Array) [skansen]
skansen.getImmediateChildren()      // (Array) []
```

**getChildrenTree()**

```
europe.getChildrenTree()

/*
[
  {
    'name': 'norway',
    'children': []
  },
  {
    'name': 'sweden',
    'children': [
        {
          'name': 'stockholm',
          'children': [
            {
              'name': 'skansen',
              'children': []          
            }
          ],
        }
    ]
   }  
]
*/


sweden.getChildrenTree()

/*
[
  {
    'name': 'stockholm',
    'children': [
      {
        'name': 'skansen',
        'children': [],          
      }
    ],
  }
]
*/
```

**getParent()**

```
europe.getParent()       // (null)
stockholm.getParent()    // (Object) sweden
skansen.getParent()      // (Object) stockholm
```

**level**

```
africa.level       // (Number) 1
europe.level       // (Number) 1
norway.level       // (Number) 2
sweden.level       // (Number) 2
stockholm.level    // (Number) 3
skansen.level      // (Number) 4
```

## Development

Feedback and pull requests are most welcome! See [CONTRIBUTING.md](CONTRIBUTING.md) for the details, and [SECURITY.md](SECURITY.md) to report a vulnerability.

1. `pnpm install`
2. Start MongoDB on `localhost:27017`, e.g. `docker run -d -p 27017:27017 mongo:8`
3. Run tests: `pnpm test` (they use the `mongoose-path-tree` database). Type tests run too.
4. Lint and format: `pnpm lint` / `pnpm format`. Build: `pnpm build` (runs automatically on `pnpm pack` / `pnpm publish`).

The source is in `src/mpath.ts` and is compiled to `dist/`.

## Credits

Created by [Viktor Persson](https://github.com/vikpe) in 2017, maintained by [maku85](https://github.com/maku85) since 2026.
Thanks to [everyone who contributed](https://github.com/maku85/mongoose-mpath/graphs/contributors).

This plugin is inspired by `mongoose-path-tree` by [swayf](https://github.com/swayf).
