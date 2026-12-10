import orderBy from 'lodash/orderBy';
import {
  type HydratedDocument,
  Model,
  type ProjectionType,
  type QueryOptions,
  type QueryWithHelpers,
  Schema,
  type SortOrder,
  type Types,
} from 'mongoose';

type Conditions = Record<string, unknown>;
type MongoSort = string | Record<string, SortOrder | string | number>;
type TreeInput = { _id: unknown; parent?: unknown };
type TreeNode<T> = T & { children: TreeNode<T>[] };
// internal view of a document handled by the plugin; the public types are in the namespace below
type MpathDoc = HydratedDocument<{ parent?: unknown; path?: string }> & {
  constructor: Model<unknown> & {
    getChildrenTree(args: object): Promise<unknown>;
  };
};

// ids and separators are user data: never put them in a regex unescaped
const escapeRegex = (str: string) => str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const mpathUtil = {
  getLevelByPathAndSeparator: (
    path: string | undefined | null,
    separator: string
  ) => (path ? path.split(separator).length : 1),

  mongoSortToLodashSort: (mongoSort: MongoSort | undefined) => {
    const lodashSort = {
      keys: [] as string[],
      orders: [] as ('asc' | 'desc')[],
    };

    // mongoose also accepts sort strings like 'name -age'
    const sortObj =
      typeof mongoSort === 'string'
        ? Object.fromEntries(
            mongoSort
              .split(/\s+/)
              .filter(Boolean)
              .map((key) => (key[0] === '-' ? [key.slice(1), -1] : [key, 1]))
          )
        : (mongoSort ?? {});

    const descending: unknown[] = [-1, '-1', 'desc', 'descending'];

    for (const [key, value] of Object.entries(sortObj)) {
      lodashSort.keys.push(key);
      lodashSort.orders.push(descending.includes(value) ? 'desc' : 'asc');
    }

    return lodashSort;
  },

  // adds `children` to each item of the list and returns the root nodes
  listToTree: <T extends TreeInput>(
    list: T[],
    sort?: MongoSort
  ): TreeNode<T>[] => {
    const nodeMap = new Map<string, TreeNode<T>>();
    let rootNodes: TreeNode<T>[] = [];
    const lodashSort = mpathUtil.mongoSortToLodashSort(sort);
    const shouldSort = lodashSort.keys.length > 0;

    for (const item of list) {
      const currentNode = item as TreeNode<T>;
      currentNode.children = [];
      nodeMap.set(String(currentNode._id), currentNode);

      const parentNode = nodeMap.get(String(currentNode.parent));

      if (parentNode) {
        parentNode.children.push(currentNode);

        if (shouldSort) {
          parentNode.children = orderBy(
            parentNode.children,
            lodashSort.keys,
            lodashSort.orders
          );
        }
      } else {
        rootNodes.push(currentNode);
      }
    }

    if (shouldSort) {
      rootNodes = orderBy(rootNodes, lodashSort.keys, lodashSort.orders);
    }

    return rootNodes;
  },
};

/**
 * Mongoose plugin that keeps a materialized path of each document in its tree.
 */
function mpathPlugin(
  // biome-ignore lint/suspicious/noExplicitAny: the plugin accepts any user schema
  schema: Schema<any, any, any, any, any, any>,
  options: mpathPlugin.MpathOptions
): void {
  if (!options?.modelName || options.modelName.trim().length === 0) {
    throw new Error('Invalid mpath options - "modelName" is required.');
  }

  const onDelete = options.onDelete || 'REPARENT';
  const idType = options.idType || Schema.Types.ObjectId;
  const pathSeparator = options.pathSeparator || '#';

  // matches every descendant of the node with the given path
  const descendantsRegex = (path: string) => ({
    $regex: `^${escapeRegex(path + pathSeparator)}`,
  });

  // matches the paths below rootPath (every path when null) with a level in [min, max];
  // null when no level can match
  const levelRegex = (rootPath: string | null, min: number, max?: number) => {
    const sep = escapeRegex(pathSeparator);
    const segment = `(?:(?!${sep}).)+`;
    // the start of the regex matches the root's descendants at its first level, or any root
    const start =
      rootPath === null
        ? segment
        : `${escapeRegex(rootPath + pathSeparator)}${segment}`;
    const base =
      rootPath === null
        ? 1
        : mpathUtil.getLevelByPathAndSeparator(rootPath, pathSeparator) + 1;
    const from = Math.max(Math.ceil(min) - base, 0);
    // no upper bound past the regex quantifier limit (65535): no path is that deep
    const to = max && max - base < 65535 ? Math.floor(max) - base : '';

    if (from > 65535 || (to !== '' && to < from)) {
      return null;
    }

    // 's': '.' must also match a newline inside an id
    return {
      $regex: `^${start}(?:${sep}${segment}){${from},${to}}$`,
      $options: 's',
    };
  };

  schema.add({
    parent: {
      index: true,
      set: (value: unknown) =>
        value instanceof Object && '_id' in value && value._id
          ? value._id
          : value,
      type: idType,
      ref: options.modelName,
    },
    path: {
      index: true,
      type: String,
    },
    children: [],
  });

  schema.pre('save', async function preSave(this: MpathDoc) {
    // a value left by a save that failed must not drive this one
    delete this.$locals.mpathOldPath;

    // 'path' too: a failed save may have set it, then the parent was set back
    if (!this.isNew && !this.isModified('parent') && !this.isModified('path')) {
      return;
    }

    // inside a transaction the hooks must read and write through its session
    const session = this.$session() ?? undefined;

    const ownId = String(this._id);
    let newPath = ownId;

    // the stored path, not this.path: it can be unselected or set by a save that failed
    // already cast by Mongoose to the schema's id type
    const ids = [
      ...(this.parent ? [this.parent] : []),
      ...(this.isNew ? [] : [this._id]),
    ] as Types.ObjectId[];
    const stored =
      ids.length > 0
        ? await this.collection
            .find({ _id: { $in: ids } }, { projection: { path: 1 }, session })
            .toArray()
        : [];
    const oldPath = this.isNew
      ? undefined
      : stored.find((doc) => String(doc._id) === ownId)?.path;

    if (this.parent) {
      const parentDoc = stored.find(
        (doc) => String(doc._id) === String(this.parent)
      );

      if (!parentDoc) {
        throw new Error(`mpath: parent "${this.parent}" not found`);
      }

      if (!parentDoc.path) {
        throw new Error(
          `mpath: parent "${this.parent}" has no path, save it before its children (see "Existing data" in the README)`
        );
      }

      if (parentDoc.path.split(pathSeparator).includes(ownId)) {
        throw new Error(
          'mpath: a node cannot be its own parent or a child of its descendants'
        );
      }

      newPath = parentDoc.path + pathSeparator + ownId;
    }

    this.path = newPath;
    // after an aborted transaction this.path can already equal newPath while the database does not
    this.markModified('path');

    this.$locals.mpathOldPath = oldPath;
  });

  // after the write: a save that fails must not leave the descendants already moved
  schema.post('save', async function postSave(this: MpathDoc) {
    const oldPath = this.$locals.mpathOldPath as string | undefined;
    const newPath = this.path;
    delete this.$locals.mpathOldPath;

    if (oldPath && newPath && oldPath !== newPath) {
      // rewrite the path prefix of all descendants in one server-side update
      await this.collection.updateMany(
        { path: descendantsRegex(oldPath) },
        [
          {
            $set: {
              path: {
                $concat: [
                  newPath,
                  {
                    $substrCP: [
                      '$path',
                      [...oldPath].length,
                      { $strLenCP: '$path' },
                    ],
                  },
                ],
              },
            },
          },
        ],
        { session: this.$session() ?? undefined }
      );
    }
  });

  async function preDelete(this: MpathDoc) {
    if (!this.path) {
      return;
    }

    const session = this.$session() ?? undefined;

    if ('DELETE' === onDelete) {
      await this.collection.deleteMany(
        { path: descendantsRegex(this.path) },
        { session }
      );
      return;
    }

    // 'REPARENT': children move to the deleted node's parent, their save hook fixes the subtree
    const children = this.constructor
      .find({ parent: this._id })
      .session(session ?? null)
      .cursor() as AsyncIterable<MpathDoc>;

    for await (const child of children) {
      child.parent = this.parent;
      // explicit: before Mongoose 8, documents from a cursor do not carry its session
      await child.save({ session });
    }
  }

  schema.pre('deleteOne', { document: true, query: false }, preDelete);

  // Mongoose 6 only: document.remove() was removed in Mongoose 7
  if ('remove' in Model.prototype) {
    schema.pre(
      'remove' as 'deleteOne',
      { document: true, query: false },
      preDelete
    );
  }

  schema.virtual('level').get(function virtualPropLevel(this: MpathDoc) {
    return mpathUtil.getLevelByPathAndSeparator(this.path, pathSeparator);
  });

  schema.methods.getImmediateChildren = function getImmediateChildren(
    this: MpathDoc,
    conditions?: Conditions,
    fields?: ProjectionType<unknown> | null,
    options?: QueryOptions
  ) {
    return this.constructor.find(
      { ...conditions, parent: this._id },
      fields ?? null,
      options ?? {}
    );
  };

  schema.methods.getAllChildren = function getAllChildren(
    this: MpathDoc,
    conditions?: Conditions,
    fields?: ProjectionType<unknown> | null,
    options?: QueryOptions
  ) {
    return this.constructor.find(
      { ...conditions, path: descendantsRegex(this.path ?? '') },
      fields ?? null,
      options ?? {}
    );
  };

  schema.methods.getParent = function getParent(
    this: MpathDoc,
    fields?: ProjectionType<unknown> | null,
    options?: QueryOptions
  ) {
    return this.constructor.findOne(
      { _id: this.parent },
      fields ?? null,
      options ?? {}
    );
  };

  schema.methods.getAncestors = async function getAncestors(
    this: MpathDoc,
    conditions?: Conditions,
    fields?: ProjectionType<unknown> | null,
    options: QueryOptions = {}
  ) {
    const ancestorIds = this.path ? this.path.split(pathSeparator) : [];
    ancestorIds.pop();

    const result = await this.constructor.find(
      { ...conditions, _id: { $in: ancestorIds } },
      fields ?? null,
      options
    );

    if (Object.hasOwn(options, 'sort')) {
      return result;
    }

    // default order: from the root down to the direct parent
    const byId = new Map(result.map((node) => [String(node._id), node]));
    return ancestorIds.flatMap((id) => byId.get(id) ?? []);
  };

  schema.statics.getChildrenTree = function getChildrenTree(
    this: Model<unknown>,
    args?: mpathPlugin.MpathTreeArgs<unknown> & { rootDoc?: MpathDoc }
  ) {
    const minLevel = args?.minLevel || 1;
    const filters: Conditions = { ...args?.filters };
    const options: QueryOptions = { ...args?.options };
    let fields = args?.fields || null;

    // the levels are filtered by the query, on the 'path' index keys
    const rootPath = args?.rootDoc ? (args.rootDoc.path ?? '') : null;
    const levelFilter = levelRegex(rootPath, minLevel, args?.maxLevel);

    if (!levelFilter) {
      return Promise.resolve([]);
    }

    if (rootPath !== null) {
      filters.path = levelFilter;
    } else if (minLevel > 1 || args?.maxLevel) {
      // $and keeps a 'path' condition of the caller
      filters.$and = [
        ...((filters.$and as unknown[]) ?? []),
        { path: levelFilter },
      ];
    }

    // the tree is built from 'path' and 'parent': the projection must return them
    if (typeof fields === 'string') {
      const tokens = fields.split(/\s+/).filter(Boolean);
      const isInclusion = tokens.some((t) => t[0] !== '-' && t[0] !== '+');
      fields = isInclusion
        ? [...new Set([...tokens, 'path', 'parent'])].join(' ')
        : tokens.filter((t) => t !== '-path' && t !== '-parent').join(' ');
    } else if (fields) {
      const isInclusion = Object.entries(fields).some(
        ([key, value]) => key !== '_id' && (value === 1 || value === true)
      );
      const { path: _path, parent: _parent, ...rest } = fields;
      fields = isInclusion ? { ...rest, path: 1, parent: 1 } : rest;
    }

    // the caller's sort is applied to each level of the tree, the query sorts by path
    const postSort = options.sort as MongoSort | undefined;
    options.sort = { path: 1 };

    return this.find(filters, fields, options)
      .populate(args?.populate || '')
      .then((result) =>
        mpathUtil.listToTree(result as unknown as TreeInput[], postSort)
      );
  };

  // 'path' is a cache of the parent chain: recompute it from 'parent', the source of truth
  async function* pathMismatches(model: Model<unknown>) {
    const cursor = model
      .aggregate([
        { $project: { parent: 1, path: 1 } },
        {
          $graphLookup: {
            from: model.collection.collectionName,
            startWith: '$parent',
            connectFromField: 'parent',
            connectToField: '_id',
            as: 'ancestors',
            depthField: 'depth',
          },
        },
        {
          $project: {
            parent: 1,
            path: 1,
            'ancestors._id': 1,
            'ancestors.parent': 1,
            'ancestors.depth': 1,
          },
        },
      ])
      .cursor() as AsyncIterable<{
      _id: unknown;
      parent?: unknown;
      path?: string;
      ancestors: { _id: unknown; parent?: unknown; depth: number }[];
    }>;

    for await (const doc of cursor) {
      // walk up from the parent; like save(), a falsy parent ('', 0, null) ends the chain at a root
      const byDepth = doc.ancestors.sort((a, b) => a.depth - b.depth);
      const chain = [];
      let next = doc.parent;
      for (const ancestor of byDepth) {
        if (!next) {
          break;
        }
        chain.push(ancestor);
        next = ancestor.parent;
      }
      // a missing parent or a cycle leaves the chain still pointing at a parent
      const broken = Boolean(next);
      const expectedPath = broken
        ? null
        : [...chain.reverse().map((a) => String(a._id)), String(doc._id)].join(
            pathSeparator
          );

      if (expectedPath !== doc.path) {
        yield { _id: doc._id, path: doc.path ?? null, expectedPath };
      }
    }
  }

  schema.statics.verifyPaths = async function verifyPaths(
    this: Model<unknown>
  ) {
    const mismatches = [];
    for await (const mismatch of pathMismatches(this)) {
      mismatches.push(mismatch);
    }
    return mismatches;
  };

  schema.statics.rebuildPaths = async function rebuildPaths(
    this: Model<unknown>
  ) {
    const unrepairable = [];
    // the driver's type, from the collection: Mongoose 6 does not export it
    let ops: Parameters<typeof this.collection.bulkWrite>[0][number][] = [];

    for await (const mismatch of pathMismatches(this)) {
      if (mismatch.expectedPath === null) {
        unrepairable.push(mismatch);
        continue;
      }

      ops.push({
        updateOne: {
          // skip a document moved since it was read: its save already set the path
          filter: { _id: mismatch._id as Types.ObjectId, path: mismatch.path },
          update: { $set: { path: mismatch.expectedPath } },
        },
      });

      if (ops.length === 1000) {
        await this.collection.bulkWrite(ops);
        ops = [];
      }
    }

    if (ops.length > 0) {
      await this.collection.bulkWrite(ops);
    }

    return unrepairable;
  };

  schema.methods.getChildrenTree = function getChildrenTree(
    this: MpathDoc,
    args?: mpathPlugin.MpathTreeArgs<unknown>
  ) {
    return this.constructor.getChildrenTree({ ...args, rootDoc: this });
  };
}

mpathPlugin.util = mpathUtil;

declare namespace mpathPlugin {
  /** Options passed to `schema.plugin(mpathPlugin, options)`. */
  interface MpathOptions {
    /** Name of the model the schema is compiled to. */
    modelName: string;
    /** String used to separate ids in `path`. Default `'#'`. */
    pathSeparator?: string;
    /** What happens to the children of a deleted document. Default `'REPARENT'`. */
    onDelete?: 'REPARENT' | 'DELETE';
    /** Type of the `_id` field. Default `Schema.Types.ObjectId`. */
    idType?:
      | typeof Schema.Types.ObjectId
      | typeof Schema.Types.UUID
      | StringConstructor
      | NumberConstructor;
  }

  /** Fields added by the plugin to the raw document type. */
  interface MpathFields<TId = Types.ObjectId> {
    parent?: TId | null;
    path: string;
    /** Filled only in the result of `getChildrenTree()`. */
    children: unknown[];
  }

  /** Virtuals added by the plugin. */
  interface MpathVirtuals {
    /** Depth of the document in the tree, roots have level 1. */
    level: number;
  }

  /** A hydrated document of a schema using the plugin. */
  type MpathDocument<T, TId = Types.ObjectId> = HydratedDocument<
    T & MpathFields<TId>,
    MpathMethods<T, TId> & MpathVirtuals
  >;

  /** Result of `getChildrenTree()`: nodes with their `children` filled. */
  type MpathTree<D> = Array<D & { children: MpathTree<D> }>;

  /** Arguments of `getChildrenTree()`. */
  interface MpathTreeArgs<T, TId = Types.ObjectId> {
    filters?: Record<string, unknown>;
    fields?: string | Record<string, number | boolean> | null;
    /** `options.sort` sorts the children of each node. */
    options?: QueryOptions;
    populate?: string;
    /** Minimum level to include. Default 1. */
    minLevel?: number;
    /** Maximum level to include. Default: no limit. */
    maxLevel?: number;
    /** Only the descendants of this document (static method only). */
    rootDoc?: MpathDocument<T, TId>;
  }

  /** Instance methods added by the plugin. */
  interface MpathMethods<T, TId = Types.ObjectId> {
    getImmediateChildren(
      conditions?: Record<string, unknown>,
      fields?: ProjectionType<T> | null,
      options?: QueryOptions
    ): QueryWithHelpers<MpathDocument<T, TId>[], MpathDocument<T, TId>>;
    getAllChildren(
      conditions?: Record<string, unknown>,
      fields?: ProjectionType<T> | null,
      options?: QueryOptions
    ): QueryWithHelpers<MpathDocument<T, TId>[], MpathDocument<T, TId>>;
    getParent(
      fields?: ProjectionType<T> | null,
      options?: QueryOptions
    ): QueryWithHelpers<MpathDocument<T, TId> | null, MpathDocument<T, TId>>;
    getAncestors(
      conditions?: Record<string, unknown>,
      fields?: ProjectionType<T> | null,
      options?: QueryOptions
    ): Promise<MpathDocument<T, TId>[]>;
    getChildrenTree(
      args?: Omit<MpathTreeArgs<T, TId>, 'rootDoc'>
    ): Promise<MpathTree<MpathDocument<T, TId>>>;
  }

  /** Static methods added by the plugin. */
  interface MpathStatics<T, TId = Types.ObjectId> {
    getChildrenTree(
      args?: MpathTreeArgs<T, TId>
    ): Promise<MpathTree<MpathDocument<T, TId>>>;
    /** Documents whose `path` does not match their `parent` chain. Changes nothing. */
    verifyPaths(): Promise<PathMismatch<TId>[]>;
    /**
     * Rewrites every `path` that does not match its `parent` chain.
     * Returns the documents it cannot repair: a missing parent or a cycle.
     */
    rebuildPaths(): Promise<PathMismatch<TId>[]>;
  }

  /** A document whose stored `path` differs from the one computed from its `parent` chain. */
  interface PathMismatch<TId = Types.ObjectId> {
    _id: TId;
    /** The stored path, null when missing. */
    path: string | null;
    /** The path computed from the parents, null when the chain has a missing parent or a cycle. */
    expectedPath: string | null;
  }

  /** Model type of a schema using the plugin. */
  type MpathModel<T, TId = Types.ObjectId> = Model<
    T & MpathFields<TId>,
    Record<string, never>,
    MpathMethods<T, TId>,
    MpathVirtuals
  > &
    MpathStatics<T, TId>;
}

export = mpathPlugin;
