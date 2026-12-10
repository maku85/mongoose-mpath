import _ from 'lodash';
import mongoose, { type SchemaDefinition, type Types } from 'mongoose';
import {
  afterEach,
  beforeAll,
  beforeEach,
  chai,
  describe,
  expect,
  it,
  vi,
} from 'vitest';
import MpathPlugin, {
  type MpathDocument,
  type MpathFields,
  type MpathMethods,
  type MpathModel,
  type MpathOptions,
  type MpathStatics,
  type MpathVirtuals,
} from '../src/mpath';

const should = chai.should();

// chai.should() also extends primitives and arrays at runtime, @types/chai only types Object
declare global {
  interface Object {
    should: Chai.Assertion;
  }
  interface String {
    should: Chai.Assertion;
  }
  interface Number {
    should: Chai.Assertion;
  }
  interface Array<T> {
    should: Chai.Assertion;
  }
}

// typed the way a TypeScript user of the plugin would
interface LocationAttrs {
  _id: string;
  name: string;
}
type LocationDoc = MpathDocument<LocationAttrs, string>;
type LocationModel = MpathModel<LocationAttrs, string>;

// a model of a schema using the plugin, typed as the README shows
const createModel = <T, TId = Types.ObjectId>(
  definition: SchemaDefinition,
  options: MpathOptions
) => {
  const schema = new mongoose.Schema<
    T & MpathFields<TId>,
    MpathModel<T, TId>,
    MpathMethods<T, TId>,
    Record<string, never>,
    MpathVirtuals,
    MpathStatics<T, TId>
  >(definition);
  schema.plugin(MpathPlugin, options);
  return mongoose.model<T & MpathFields<TId>, MpathModel<T, TId>>(
    options.modelName,
    schema
  );
};

const createLocationSchema = (onDelete: MpathOptions['onDelete']) => {
  const schema = new mongoose.Schema<
    LocationAttrs & MpathFields<string>,
    LocationModel,
    MpathMethods<LocationAttrs, string>,
    Record<string, never>,
    MpathVirtuals,
    MpathStatics<LocationAttrs, string>
  >({ _id: String, name: String });

  schema.plugin(MpathPlugin, {
    modelName: 'Location',
    idType: String,
    pathSeparator: '#',
    onDelete,
  });

  return schema;
};

mongoose.set('strictQuery', false);

// document.remove() exists only in Mongoose 6
const hasRemove = 'remove' in mongoose.Model.prototype;
const removeDoc = (doc: object) =>
  (doc as { remove(): Promise<unknown> }).remove();

// transactions need a replica set: skipped on a standalone server, except in CI where one must run
const skipWithoutReplicaSet = async (ctx: { skip(): void }) => {
  const db = mongoose.connection.db as NonNullable<
    typeof mongoose.connection.db
  >;
  const hello = await db.admin().command({ isMaster: 1 });
  if (!hello.setName) {
    if (process.env.CI) {
      throw new Error('the CI must run MongoDB as a replica set');
    }
    ctx.skip();
  }
};

class AbortTransaction extends Error {}

// runs fn in a transaction, then aborts it
const abortedTransaction = (
  fn: (session: mongoose.ClientSession) => Promise<unknown>
) =>
  mongoose.connection
    .transaction(async (session) => {
      await fn(session);
      throw new AbortTransaction();
    })
    .catch((error) => {
      if (!(error instanceof AbortTransaction)) throw error;
    });

describe('mpath plugin', () => {
  // Utils
  const locationsToPathObject = (locations: LocationDoc[]): object =>
    Object.fromEntries(locations.map((l) => [l.name, l.path]));

  // Mongoose
  let Location: LocationModel;
  let LocationSchema = createLocationSchema('REPARENT');

  /*
  Sample locations
  --------------------------
  africa
  europe
    norway
    sweden
      stockholm
        skansen
  */

  let africa: LocationDoc;
  let europe: LocationDoc;
  let sweden: LocationDoc;
  let stockholm: LocationDoc;
  let skansen: LocationDoc;
  let norway: LocationDoc;

  const createLocations = async () => {
    africa = new Location({ _id: 'af', name: 'Africa' });
    europe = new Location({ _id: 'eu', name: 'Europe' });
    norway = new Location({ _id: 'no', name: 'Norway', parent: europe });
    sweden = new Location({ _id: 'se', name: 'Sweden', parent: europe });
    stockholm = new Location({
      _id: 'sthlm',
      name: 'Stockholm',
      parent: sweden,
    });
    skansen = new Location({
      _id: 'skansen',
      name: 'Skansen',
      parent: stockholm,
    });

    await Location.deleteMany();
    await africa.save();
    await europe.save();
    await norway.save();
    await sweden.save();
    await stockholm.save();
    await skansen.save();
  };

  // Set up the fixture
  beforeAll(async () => {
    await mongoose.connect(
      process.env.MONGODB_URI ?? 'mongodb://localhost:27017/mongoose-path-tree',
      {
        connectTimeoutMS: 3000,
      }
    );

    Location = mongoose.model<
      LocationAttrs & MpathFields<string>,
      LocationModel
    >('Location', LocationSchema);
  });

  beforeEach(async () => {
    await Location.deleteMany({});
    await createLocations();
  });

  describe('setup', () => {
    it('should throw if ref is not defined', () => {
      const init = () => {
        const DefaultLocationSchema = new mongoose.Schema({ name: String });
        DefaultLocationSchema.plugin(MpathPlugin);
      };

      should.Throw(
        () => init(),
        Error,
        'Invalid mpath options - "modelName" is required'
      );
    });

    it('should throw if ref is empty', () => {
      const init = () => {
        const DefaultLocationSchema = new mongoose.Schema({ name: String });
        DefaultLocationSchema.plugin(MpathPlugin, { modelName: '' });
      };

      should.Throw(
        () => init(),
        Error,
        'Invalid mpath options - "modelName" is required'
      );
    });

    it('should add fields to schema (default options)', () => {
      const LocationModel = createModel<{ name: string }>(
        { name: String },
        { modelName: 'SomeLocation' }
      );

      const schemaPaths = LocationModel.schema.paths;
      should.exist(schemaPaths.children);
      should.exist(schemaPaths.parent);
      should.exist(schemaPaths.path);
    });

    it('should add fields to schema (custom options)', async () => {
      const randomId = () => _.shuffle(_.range(0, 9)).join('');

      const CustomLocation = createModel<LocationAttrs, string>(
        { _id: { type: String, default: randomId }, name: String },
        { modelName: 'SomeOtherLocation', idType: String, pathSeparator: '|' }
      );
      await CustomLocation.deleteMany({}); // delete existing entries

      const schemaPaths = CustomLocation.schema.paths;

      // check parent type
      schemaPaths.parent.options.type.should.eql(String);

      // check path separator
      const parentLocation = new CustomLocation({ name: 'Super City' });
      const childLocation = new CustomLocation({
        name: 'Sub City',
        parent: parentLocation,
      });

      await parentLocation.save();
      await childLocation.save();

      const expectedPath = `${parentLocation._id.toString()}|${childLocation._id.toString()}`;
      childLocation.path.should.equal(expectedPath);
    });
  });

  describe('pre save middleware', () => {
    it("should not perform any operations when document isn't new or hasn't changed parent", async () => {
      const updateMany = vi.spyOn(sweden.collection, 'updateMany');

      const pathBeforeSave = sweden.path;

      await sweden.save();

      sweden.path.should.equal(pathBeforeSave);
      expect(updateMany).not.toHaveBeenCalled();
    });

    it('should set parent', () => {
      should.not.exist(africa.parent);
      should.not.exist(europe.parent);
      should.equal(norway.parent, europe._id);
      should.equal(sweden.parent, europe._id);
      should.equal(stockholm.parent, sweden._id);
      should.equal(skansen.parent, stockholm._id);
    });

    it('should set path', () => {
      africa.path.should.equal('af');
      europe.path.should.equal('eu');
      norway.path.should.equal('eu#no');
      sweden.path.should.equal('eu#se');
      stockholm.path.should.equal('eu#se#sthlm');
      skansen.path.should.equal('eu#se#sthlm#skansen');
    });

    it('should update child paths', async () => {
      sweden.parent = africa._id;
      await sweden.save();

      const locations = await Location.find({});
      const pathObject = locationsToPathObject(locations);

      pathObject.should.eql({
        Africa: 'af',
        Europe: 'eu',
        Norway: 'eu#no',
        Sweden: 'af#se',
        Stockholm: 'af#se#sthlm',
        Skansen: 'af#se#sthlm#skansen',
      });
    });

    it('should allow empty parent when using string as ID type', async () => {
      const randomId = () => _.shuffle(_.range(0, 9)).join('');
      const LocationModel = createModel<LocationAttrs, string>(
        { _id: { type: String, default: randomId }, name: String },
        { modelName: 'LocationWithStringAsIdType', idType: String }
      );
      await LocationModel.deleteMany({});

      const world = new LocationModel({ _id: 'wo', name: 'World', parent: '' });
      await world.save();
    });
  });

  describe('pre remove middleware', () => {
    it('should not reparent/delete children when path is undefined', async () => {
      // @ts-expect-error path is always set by the plugin, unset it to test the guard
      sweden.path = undefined;
      await sweden.deleteOne();

      const locations = await Location.find({});
      const pathObject = locationsToPathObject(locations);

      pathObject.should.eql({
        Africa: 'af',
        Europe: 'eu',
        Norway: 'eu#no',
        Stockholm: 'eu#se#sthlm',
        Skansen: 'eu#se#sthlm#skansen',
      });
    });

    describe('using onDelete="REPARENT" (default)', () => {
      it('should remove leaf nodes', async () => {
        await norway.deleteOne();

        const locations = await Location.find({});
        const pathObject = locationsToPathObject(locations);

        pathObject.should.eql({
          Africa: 'af',
          Europe: 'eu',
          Sweden: 'eu#se',
          Stockholm: 'eu#se#sthlm',
          Skansen: 'eu#se#sthlm#skansen',
        });
      });

      it('should reparent when new parent is defined', async () => {
        await sweden.deleteOne();

        const locations = await Location.find({});
        const pathObject = locationsToPathObject(locations);

        pathObject.should.eql({
          Africa: 'af',
          Europe: 'eu',
          Norway: 'eu#no',
          Stockholm: 'eu#sthlm',
          Skansen: 'eu#sthlm#skansen',
        });
      });

      it.skipIf(!hasRemove)('should reparent on remove()', async () => {
        await removeDoc(sweden);

        const locations = await Location.find({});
        locationsToPathObject(locations).should.eql({
          Africa: 'af',
          Europe: 'eu',
          Norway: 'eu#no',
          Stockholm: 'eu#sthlm',
          Skansen: 'eu#sthlm#skansen',
        });
      });

      it('should reparent when new parent is undefined', async () => {
        await europe.deleteOne();

        const locations = await Location.find({});
        const pathObject = locationsToPathObject(locations);

        pathObject.should.eql({
          Africa: 'af',
          Norway: 'no',
          Sweden: 'se',
          Stockholm: 'se#sthlm',
          Skansen: 'se#sthlm#skansen',
        });
      });
    });

    describe('using onDelete="DELETE"', () => {
      beforeAll(async () => {
        // re-setup schema, model, database
        await mongoose.connection.close();

        LocationSchema = createLocationSchema('DELETE');

        await mongoose.connect(
          process.env.MONGODB_URI ??
            'mongodb://localhost:27017/mongoose-path-tree',
          {
            connectTimeoutMS: 3000,
          }
        );

        mongoose.connection.deleteModel('Location');
        Location = mongoose.model<
          LocationAttrs & MpathFields<string>,
          LocationModel
        >('Location', LocationSchema);
      });

      beforeEach(async () => await createLocations());
      afterEach(async () => await Location.deleteMany({}));

      it.skipIf(!hasRemove)('should delete children on remove()', async () => {
        await removeDoc(sweden);

        const locations = await Location.find({});
        locationsToPathObject(locations).should.eql({
          Africa: 'af',
          Europe: 'eu',
          Norway: 'eu#no',
        });
      });

      it('should delete itself and all children', async () => {
        await sweden.deleteOne();

        const locations = await Location.find({});
        const pathObject = locationsToPathObject(locations);

        pathObject.should.eql({
          Africa: 'af',
          Europe: 'eu',
          Norway: 'eu#no',
        });
      });
    });
  });

  describe('virtual field "level"', () => {
    it('should equal the number of ancestors', () => {
      africa.level.should.equal(1);
      europe.level.should.equal(1);
      norway.level.should.equal(2);
      sweden.level.should.equal(2);
      stockholm.level.should.equal(3);
      skansen.level.should.equal(4);
    });
  });

  describe('getImmediateChildren()', () => {
    it('using default params', async () => {
      const conditions = {};
      const fields = null;
      const options = {};

      const locations = await europe.getImmediateChildren(
        conditions,
        fields,
        options
      );

      locations.map((l) => l.name).should.eql(['Norway', 'Sweden']);
    });

    it('using conditions (object)', async () => {
      const conditions = { name: 'Norway' };
      const fields = null;
      const options = {};

      const locations = await europe.getImmediateChildren(
        conditions,
        fields,
        options
      );

      locations.map((l) => l.name).should.eql(['Norway']);
    });

    it('using fields', async () => {
      const conditions = {};
      const fields = '_id';
      const options = { lean: true };

      const locations = await europe.getImmediateChildren(
        conditions,
        fields,
        options
      );
      locations.should.eql([{ _id: 'no' }, { _id: 'se' }]);
    });

    describe('using options (sort)', () => {
      it('ASC', async () => {
        const conditions = {};
        const fields = 'name';
        const options = {
          sort: { name: 1 },
          lean: true,
        };

        const locations = await europe.getImmediateChildren(
          conditions,
          fields,
          options
        );

        locations.should.eql([
          { _id: 'no', name: 'Norway' },
          { _id: 'se', name: 'Sweden' },
        ]);
      });

      it('DESC', async () => {
        const conditions = {};
        const fields = 'name';
        const options = {
          sort: { name: -1 },
          lean: true,
        };

        const locations = await europe.getImmediateChildren(
          conditions,
          fields,
          options
        );

        locations.should.eql([
          { _id: 'se', name: 'Sweden' },
          { _id: 'no', name: 'Norway' },
        ]);
      });
    });
  });

  describe('getAllChildren()', () => {
    it('using default params', async () => {
      const conditions = {};
      const fields = null;
      const options = {};

      const locations = await europe.getAllChildren(
        conditions,
        fields,
        options
      );

      locations
        .map((l) => l.name)
        .should.eql(['Norway', 'Sweden', 'Stockholm', 'Skansen']);
    });

    it('using conditions (object)', async () => {
      const conditions = { name: 'Stockholm' };
      const fields = null;
      const options = {};

      const locations = await europe.getAllChildren(
        conditions,
        fields,
        options
      );

      locations.map((l) => l.name).should.eql(['Stockholm']);
    });

    it('using fields', async () => {
      const conditions = {};
      const fields = '_id';
      const options = { lean: true };

      const locations = await europe.getAllChildren(
        conditions,
        fields,
        options
      );

      locations.should.eql([
        { _id: 'no' },
        { _id: 'se' },
        { _id: 'sthlm' },
        { _id: 'skansen' },
      ]);
    });

    describe('using options (sort)', () => {
      it('ASC', async () => {
        const conditions = {};
        const fields = 'name';
        const options = {
          sort: { name: 1 },
          lean: true,
        };

        const locations = await europe.getAllChildren(
          conditions,
          fields,
          options
        );

        locations.should.eql([
          { _id: 'no', name: 'Norway' },
          { _id: 'skansen', name: 'Skansen' },
          { _id: 'sthlm', name: 'Stockholm' },
          { _id: 'se', name: 'Sweden' },
        ]);
      });

      it('DESC', async () => {
        const conditions = {};
        const fields = 'name';
        const options = {
          sort: { name: -1 },
          lean: true,
        };

        const locations = await europe.getAllChildren(
          conditions,
          fields,
          options
        );

        locations.should.eql([
          { _id: 'se', name: 'Sweden' },
          { _id: 'sthlm', name: 'Stockholm' },
          { _id: 'skansen', name: 'Skansen' },
          { _id: 'no', name: 'Norway' },
        ]);
      });
    });
  });

  describe('getParent()', () => {
    it('should get the parent', async () => {
      const fields = 'name';
      const options = { lean: true };

      const expectedParents: [LocationDoc, object | null][] = [
        [europe, null],
        [norway, { _id: 'eu', name: 'Europe' }],
        [sweden, { _id: 'eu', name: 'Europe' }],
        [stockholm, { _id: 'se', name: 'Sweden' }],
        [skansen, { _id: 'sthlm', name: 'Stockholm' }],
        [africa, null],
      ];

      for (const [child, expectedParent] of expectedParents) {
        const parent = await child.getParent(fields, options);
        if (null === expectedParent) {
          should.not.exist(parent);
        } else {
          should.exist(parent);
          parent?.should.eql(expectedParent);
        }
      }
    });
  });

  describe('getAncestors()', () => {
    it('using default params', async () => {
      // initial
      let ancestors = await skansen.getAncestors();
      ancestors
        .map((l) => l.name)
        .should.eql(['Europe', 'Sweden', 'Stockholm']);

      // after parent change
      const gothenburg = new Location({
        _id: 'gtb',
        name: 'Gothenburg',
        parent: sweden,
      });
      await gothenburg.save();

      skansen.parent = gothenburg._id;
      await skansen.save();
      skansen = await Location.findOne({ _id: 'skansen' }).orFail();

      ancestors = await skansen.getAncestors();
      ancestors
        .map((l) => l.name)
        .should.eql(['Europe', 'Sweden', 'Gothenburg']);
    });

    it('using default params (idType = ObjectID)', async () => {
      const ObjectIdModel = createModel<{ name: string }>(
        { name: String },
        { modelName: 'ObjectIdModel' }
      );

      const alpha = new ObjectIdModel({ name: 'Alpha' });
      const beta = new ObjectIdModel({ name: 'Beta', parent: alpha });
      let gamma = new ObjectIdModel({ name: 'Gamma', parent: beta });
      await alpha.save();
      await beta.save();
      await gamma.save();

      // initial
      let ancestors = await gamma.getAncestors();
      ancestors.map((l) => l.name).should.eql(['Alpha', 'Beta']);

      // after parent change
      const delta = new ObjectIdModel({ name: 'Delta' });
      await delta.save();
      beta.parent = delta._id;
      await beta.save();
      gamma = await ObjectIdModel.findOne({ name: 'Gamma' }).orFail();

      ancestors = await gamma.getAncestors();
      ancestors.map((l) => l.name).should.eql(['Delta', 'Beta']);

      await ObjectIdModel.deleteMany();
    });

    it('using conditions (plain object)', async () => {
      const conditions = { name: 'Europe' };
      const fields = null;
      const options = {};

      const locations = await stockholm.getAncestors(
        conditions,
        fields,
        options
      );

      locations.map((l) => l.name).should.eql(['Europe']);
    });

    it('using fields', async () => {
      const conditions = {};
      const fields = '_id';
      const options = { lean: true };

      const locations = await stockholm.getAncestors(
        conditions,
        fields,
        options
      );

      locations.should.eql([{ _id: 'eu' }, { _id: 'se' }]);
    });

    it('using options (sort)', async () => {
      const conditions = {};
      const fields = '_id';
      const options = {
        sort: { name: -1 },
        lean: true,
      };

      const locations = await stockholm.getAncestors(
        conditions,
        fields,
        options
      );

      locations.should.eql([{ _id: 'se' }, { _id: 'eu' }]);
    });
  });

  describe('getChildrenTree()', () => {
    it('static method - no args', async () => {
      const expectedTree = [
        {
          __v: 0,
          _id: 'af',
          children: [],
          name: 'Africa',
          path: 'af',
        },
        {
          __v: 0,
          _id: 'eu',
          children: [
            {
              __v: 0,
              _id: 'no',
              children: [],
              name: 'Norway',
              parent: 'eu',
              path: 'eu#no',
            },
            {
              __v: 0,
              _id: 'se',
              children: [
                {
                  __v: 0,
                  _id: 'sthlm',
                  children: [
                    {
                      __v: 0,
                      _id: 'skansen',
                      children: [],
                      name: 'Skansen',
                      parent: 'sthlm',
                      path: 'eu#se#sthlm#skansen',
                    },
                  ],
                  name: 'Stockholm',
                  parent: 'se',
                  path: 'eu#se#sthlm',
                },
              ],
              name: 'Sweden',
              parent: 'eu',
              path: 'eu#se',
            },
          ],
          name: 'Europe',
          path: 'eu',
        },
      ];

      const locationTree = await Location.getChildrenTree();
      expect(locationTree).toMatchObject(expectedTree);
    });

    it('static method - args', async () => {
      const args = {
        fields: '_id name parent path',
        options: { lean: true },
      };

      const expectedTree = [
        {
          _id: 'af',
          name: 'Africa',
          path: 'af',
          children: [],
        },
        {
          _id: 'eu',
          name: 'Europe',
          path: 'eu',
          children: [
            {
              _id: 'no',

              name: 'Norway',
              parent: 'eu',
              path: 'eu#no',
              children: [],
            },
            {
              _id: 'se',
              name: 'Sweden',
              parent: 'eu',
              path: 'eu#se',
              children: [
                {
                  _id: 'sthlm',
                  name: 'Stockholm',
                  parent: 'se',
                  path: 'eu#se#sthlm',
                  children: [
                    {
                      _id: 'skansen',
                      children: [],
                      name: 'Skansen',
                      parent: 'sthlm',
                      path: 'eu#se#sthlm#skansen',
                    },
                  ],
                },
              ],
            },
          ],
        },
      ];

      const locationTree = await Location.getChildrenTree(args);
      locationTree.should.eql(expectedTree);
    });

    it('includes path and parent fields', async () => {
      const args = {
        fields: '_id name',
        options: { lean: true },
      };

      const expectedTree = [
        {
          _id: 'sthlm',
          children: [
            {
              _id: 'skansen',
              children: [],
              name: 'Skansen',
              parent: 'sthlm',
              path: 'eu#se#sthlm#skansen',
            },
          ],
          name: 'Stockholm',
          parent: 'se',
          path: 'eu#se#sthlm',
        },
      ];

      const locationTree = await sweden.getChildrenTree(args);
      locationTree.should.eql(expectedTree);
    });

    it('fields as object', async () => {
      const args = {
        fields: { _id: 1, name: 1 },
        options: { lean: true },
      };

      const expectedTree = [
        {
          _id: 'sthlm',
          children: [
            {
              _id: 'skansen',
              children: [],
              name: 'Skansen',
              parent: 'sthlm',
              path: 'eu#se#sthlm#skansen',
            },
          ],
          name: 'Stockholm',
          parent: 'se',
          path: 'eu#se#sthlm',
        },
      ];

      const locationTree = await sweden.getChildrenTree(args);
      locationTree.should.eql(expectedTree);
    });

    describe('options.lean=false should return Mongoose Documents', () => {
      it('document method', async () => {
        const args = { fields: { _id: 1, name: 1 }, options: { lean: false } };

        const tree = await sweden.getChildrenTree(args);
        tree[0].name.should.eql('Stockholm');
        tree[0].children[0].name.should.eql('Skansen');

        const subtree = await tree[0].getChildrenTree(args);
        subtree[0].name.should.eql('Skansen');
      });

      it('static method', async () => {
        const args = { fields: { _id: 1, name: 1 }, options: { lean: false } };

        return Location.getChildrenTree(args).then((tree) => {
          tree[0].name.should.eql('Africa');
          tree[1].name.should.eql('Europe');
          tree[1].children[0].name.should.eql('Norway');
          tree[1].children[1].name.should.eql('Sweden');
          tree[1].children[1].children[0].name.should.eql('Stockholm');
          tree[1].children[1].children[0].children[0].name.should.eql(
            'Skansen'
          );
        });
      });
    });

    it('should filter by minLevel', async () => {
      const args = {
        fields: { _id: 1, name: 1 },
        options: { lean: true },
        minLevel: 3,
      };
      const tree = await Location.getChildrenTree(args);

      tree.should.eql([
        {
          _id: 'sthlm',
          name: 'Stockholm',
          parent: 'se',
          path: 'eu#se#sthlm',
          children: [
            {
              _id: 'skansen',
              children: [],
              name: 'Skansen',
              parent: 'sthlm',
              path: 'eu#se#sthlm#skansen',
            },
          ],
        },
      ]);
    });

    it('should filter by maxLevel', async () => {
      const args = {
        fields: { _id: 1, name: 1 },
        options: { lean: true },
        maxLevel: 2,
      };
      const tree = await Location.getChildrenTree(args);

      tree.should.eql([
        {
          _id: 'af',
          name: 'Africa',
          path: 'af',
          children: [],
        },
        {
          _id: 'eu',
          name: 'Europe',
          path: 'eu',
          children: [
            {
              _id: 'no',

              name: 'Norway',
              parent: 'eu',
              path: 'eu#no',
              children: [],
            },
            {
              _id: 'se',
              name: 'Sweden',
              parent: 'eu',
              path: 'eu#se',
              children: [],
            },
          ],
        },
      ]);
    });

    it('should filter by minLevel and maxLevel', async () => {
      const args = {
        fields: { _id: 1, name: 1 },
        options: { lean: true },
        minLevel: 2,
        maxLevel: 2,
      };
      const tree = await Location.getChildrenTree(args);

      tree.should.eql([
        {
          _id: 'no',

          name: 'Norway',
          parent: 'eu',
          path: 'eu#no',
          children: [],
        },
        {
          _id: 'se',
          name: 'Sweden',
          parent: 'eu',
          path: 'eu#se',
          children: [],
        },
      ]);
    });

    describe('should sort', () => {
      it('ASC', async () => {
        const args = {
          filters: { parent: 'eu' },
          fields: { _id: 1, name: 1 },
          options: {
            lean: true,
            sort: { name: 1 },
          },
        };
        const tree = await Location.getChildrenTree(args);

        tree.should.eql([
          {
            _id: 'no',
            name: 'Norway',
            parent: 'eu',
            path: 'eu#no',
            children: [],
          },
          {
            _id: 'se',
            name: 'Sweden',
            parent: 'eu',
            path: 'eu#se',
            children: [],
          },
        ]);
      });

      it('DESC', async () => {
        const args = {
          filters: { parent: 'eu' },
          fields: { _id: 1, name: 1 },
          options: {
            lean: true,
            sort: { name: -1 },
          },
        };
        const tree = await Location.getChildrenTree(args);

        tree.should.eql([
          {
            _id: 'se',
            name: 'Sweden',
            parent: 'eu',
            path: 'eu#se',
            children: [],
          },
          {
            _id: 'no',
            name: 'Norway',
            parent: 'eu',
            path: 'eu#no',
            children: [],
          },
        ]);
      });
    });
  });

  describe('find() using populate()', () => {
    it('should populate', async () => {
      const sthlm = await Location.findOne({ name: 'Stockholm' })
        .populate<{ parent: LocationDoc }>('parent')
        .orFail();
      sthlm.name.should.eql('Stockholm');
      sthlm.parent.name.should.eql('Sweden');
    });
  });

  describe('regressions', () => {
    it('should reject a missing parent', async () => {
      const orphan = new Location({ _id: 'orphan', parent: 'nope' });
      await expect(orphan.save()).rejects.toThrow(/parent "nope" not found/);
    });

    it('should reject a parent without path (saved before the plugin)', async () => {
      // insertMany() does not run save middleware, so the plugin sets no path
      await Location.insertMany([{ _id: 'legacy', name: 'Legacy' }]);
      const kid = new Location({ _id: 'kid', name: 'Kid', parent: 'legacy' });
      await expect(kid.save()).rejects.toThrow(/parent "legacy" has no path/);
    });

    it('rebuildPaths() assigns the paths of documents written without the plugin', async () => {
      await Location.deleteMany({});
      // children before parents, as in an unordered import
      await Location.insertMany([
        { _id: 'c', name: 'C', parent: 'b' },
        { _id: 'b', name: 'B', parent: 'a' },
        { _id: 'a', name: 'A' },
      ]);

      (await Location.verifyPaths()).should.have.deep.members([
        { _id: 'a', path: null, expectedPath: 'a' },
        { _id: 'b', path: null, expectedPath: 'a#b' },
        { _id: 'c', path: null, expectedPath: 'a#b#c' },
      ]);

      (await Location.rebuildPaths()).should.eql([]);

      locationsToPathObject(await Location.find({})).should.eql({
        A: 'a',
        B: 'a#b',
        C: 'a#b#c',
      });
      (await Location.verifyPaths()).should.eql([]);
    });

    it('rebuildPaths() repairs paths changed behind the plugin', async () => {
      // updateOne() does not run save middleware
      await Location.updateOne({ _id: 'sthlm' }, { path: 'wrong' });
      await Location.updateOne({ _id: 'se' }, { $unset: { path: 1 } });

      (await Location.verifyPaths()).should.have.deep.members([
        { _id: 'se', path: null, expectedPath: 'eu#se' },
        { _id: 'sthlm', path: 'wrong', expectedPath: 'eu#se#sthlm' },
      ]);

      await Location.rebuildPaths();
      (await Location.verifyPaths()).should.eql([]);
    });

    it('rebuildPaths() reports and leaves untouched a missing parent or a cycle', async () => {
      await Location.insertMany([
        { _id: 'orphan', name: 'Orphan', parent: 'nope' },
        { _id: 'p', name: 'P', parent: 'q', path: 'old' },
        { _id: 'q', name: 'Q', parent: 'p' },
      ]);

      const expected = [
        { _id: 'orphan', path: null, expectedPath: null },
        { _id: 'p', path: 'old', expectedPath: null },
        { _id: 'q', path: null, expectedPath: null },
      ];
      (await Location.rebuildPaths()).should.have.deep.members(expected);
      (await Location.verifyPaths()).should.have.deep.members(expected);
    });

    it('rebuildPaths() works with ObjectId ids', async () => {
      const ObjectIdModel = createModel<{ name: string }>(
        { name: String },
        { modelName: 'RebuildObjectIdModel' }
      );
      await ObjectIdModel.deleteMany({});
      const alpha = await new ObjectIdModel({ name: 'Alpha' }).save();
      const beta = await new ObjectIdModel({
        name: 'Beta',
        parent: alpha,
      }).save();
      await ObjectIdModel.updateOne({ _id: beta._id }, { $unset: { path: 1 } });

      await ObjectIdModel.rebuildPaths();
      const rebuilt = await ObjectIdModel.findById(beta._id).orFail();
      rebuilt.path.should.equal(`${alpha._id}#${beta._id}`);
    });

    it('a save that fails does not move the descendants', async () => {
      const Unique = createModel<LocationAttrs, string>(
        { _id: String, name: { type: String, unique: true } },
        { modelName: 'UniqueLocation', idType: String }
      );
      await Unique.deleteMany({});
      await Unique.syncIndexes();

      const x = await new Unique({ _id: 'x', name: 'x' }).save();
      const y = await new Unique({ _id: 'y', name: 'y' }).save();
      const c = await new Unique({ _id: 'c', name: 'c', parent: x }).save();
      await new Unique({ _id: 'g', name: 'g', parent: c }).save();

      c.parent = y._id;
      c.name = 'x'; // duplicate key: the write fails after the save middleware
      await expect(c.save()).rejects.toThrow(/E11000/);

      (await Unique.verifyPaths()).should.eql([]);
      locationsToPathObject(await Unique.find({})).should.eql({
        x: 'x',
        y: 'y',
        c: 'x#c',
        g: 'x#c#g',
      });
    });

    it('a save that fails, then succeeds with another parent, moves the descendants', async () => {
      const Retry = createModel<LocationAttrs, string>(
        { _id: String, name: { type: String, unique: true } },
        { modelName: 'RetryLocation', idType: String }
      );
      await Retry.deleteMany({});
      await Retry.syncIndexes();

      const x = await new Retry({ _id: 'x', name: 'x' }).save();
      const y = await new Retry({ _id: 'y', name: 'y' }).save();
      const z = await new Retry({ _id: 'z', name: 'z' }).save();
      const c = await new Retry({ _id: 'c', name: 'c', parent: x }).save();
      await new Retry({ _id: 'g', name: 'g', parent: c }).save();

      c.parent = y._id;
      c.name = 'x';
      await expect(c.save()).rejects.toThrow(/E11000/);

      c.parent = z._id;
      c.name = 'c';
      await c.save();

      (await Retry.verifyPaths()).should.eql([]);
      locationsToPathObject(
        await Retry.find({ _id: { $in: ['c', 'g'] } })
      ).should.eql({ c: 'z#c', g: 'z#c#g' });
    });

    it('moving a document loaded without its path moves the descendants', async () => {
      const se = await Location.findById('se', 'name').orFail();
      se.parent = 'af';
      await se.save();

      (await Location.verifyPaths()).should.eql([]);
      locationsToPathObject(await Location.find({})).should.include({
        Sweden: 'af#se',
        Stockholm: 'af#se#sthlm',
        Skansen: 'af#se#sthlm#skansen',
      });
    });

    it('verifyPaths() treats an empty parent as a root, like save()', async () => {
      await new Location({ _id: 'empty', name: 'Empty', parent: '' }).save();
      (await Location.verifyPaths()).should.eql([]);
    });

    it('moving a document twice in one transaction moves the descendants', async (ctx) => {
      await skipWithoutReplicaSet(ctx);

      await mongoose.connection.transaction(async (session) => {
        const se = await Location.findById('se').session(session).orFail();
        se.parent = 'af';
        await se.save({ session });
        se.parent = 'no';
        await se.save({ session });
      });

      (await Location.verifyPaths()).should.eql([]);
      locationsToPathObject(await Location.find({})).should.include({
        Sweden: 'eu#no#se',
        Skansen: 'eu#no#se#sthlm#skansen',
      });
    });

    it('creates and reparents documents inside one transaction', async (ctx) => {
      await skipWithoutReplicaSet(ctx);

      // its own model: Location is left with onDelete 'DELETE' by an earlier block
      const Tx = createModel<LocationAttrs, string>(
        { _id: String, name: String },
        { modelName: 'TxLocation', idType: String }
      );
      await Tx.deleteMany({});
      await Tx.createCollection();

      await mongoose.connection.transaction(async (session) => {
        const asia = await new Tx({ _id: 'as', name: 'Asia' }).save({
          session,
        });
        const japan = new Tx({ _id: 'jp', name: 'Japan', parent: asia });
        await japan.save({ session });
        await new Tx({ _id: 'tk', name: 'Tokyo', parent: japan }).save({
          session,
        });
        await japan.deleteOne({ session });
      });

      (await Tx.verifyPaths()).should.eql([]);
      locationsToPathObject(await Tx.find({})).should.eql({
        Asia: 'as',
        Tokyo: 'as#tk',
      });
    });

    it('an aborted move leaves the tree as it was, a later save moves it', async (ctx) => {
      await skipWithoutReplicaSet(ctx);

      const se = await Location.findById('se').orFail();
      await abortedTransaction(async (session) => {
        se.parent = 'af';
        await se.save({ session });
      });

      // nothing of the move survives the abort
      (await Location.verifyPaths()).should.eql([]);
      locationsToPathObject(await Location.find({})).should.include({
        Sweden: 'eu#se',
        Stockholm: 'eu#se#sthlm',
      });

      // the document still holds the move: saving it outside the transaction applies it
      await se.save({ session: null });
      (await Location.verifyPaths()).should.eql([]);
      locationsToPathObject(await Location.find({})).should.include({
        Sweden: 'af#se',
        Stockholm: 'af#se#sthlm',
      });
    });

    it('an aborted delete keeps the descendants (onDelete DELETE)', async (ctx) => {
      await skipWithoutReplicaSet(ctx);

      await abortedTransaction(async (session) => {
        const se = await Location.findById('se').session(session).orFail();
        await se.deleteOne({ session });
      });

      (await Location.countDocuments({ path: /^eu#se/ })).should.equal(3);
    });

    it('a save that fails, then succeeds with the parent reverted, changes nothing', async () => {
      const Revert = createModel<LocationAttrs, string>(
        { _id: String, name: { type: String, unique: true } },
        { modelName: 'RevertLocation', idType: String }
      );
      await Revert.deleteMany({});
      await Revert.syncIndexes();

      const a = await new Revert({ _id: 'a', name: 'a' }).save();
      const b = await new Revert({ _id: 'b', name: 'b' }).save();
      const c = await new Revert({ _id: 'c', name: 'c', parent: a }).save();
      await new Revert({ _id: 'g', name: 'g', parent: c }).save();

      c.parent = b._id;
      c.name = 'a';
      await expect(c.save()).rejects.toThrow(/E11000/);

      c.parent = a._id;
      c.name = 'c';
      await c.save();

      (await Revert.verifyPaths()).should.eql([]);
      locationsToPathObject(
        await Revert.find({ _id: { $in: ['c', 'g'] } })
      ).should.eql({ c: 'a#c', g: 'a#c#g' });
    });

    it('getChildrenTree() returns nothing for a minLevel beyond the regex limits', async () => {
      (await Location.getChildrenTree({ minLevel: 70000 })).should.eql([]);
      (await europe.getChildrenTree({ minLevel: 70000 })).should.eql([]);
    });

    it('verifyPaths() treats a falsy parent id as a root, like save()', async () => {
      const NumberModel = createModel<{ _id: number; name: string }, number>(
        { _id: Number, name: String },
        { modelName: 'NumberLocation', idType: Number }
      );
      await NumberModel.deleteMany({});
      await new NumberModel({ _id: 0, name: 'zero' }).save();
      const one = await new NumberModel({
        _id: 1,
        name: 'one',
        parent: 0,
      }).save();
      await new NumberModel({ _id: 2, name: 'two', parent: 1 }).save();
      one.path.should.equal('1');

      (await NumberModel.verifyPaths()).should.eql([]);
    });

    it('rebuildPaths() repairs more documents than one write batch', async () => {
      await Location.insertMany(
        Array.from({ length: 1001 }, (_, i) => ({
          _id: `bulk${i}`,
          name: `Bulk ${i}`,
          parent: 'af',
        }))
      );

      const bulkWrite = vi.spyOn(Location.collection, 'bulkWrite');
      try {
        (await Location.rebuildPaths()).should.eql([]);
        bulkWrite.mock.calls
          .map((call) => call[0].length)
          .should.eql([1000, 1]);
      } finally {
        bulkWrite.mockRestore();
      }
      (await Location.verifyPaths()).should.eql([]);
      (await Location.countDocuments({ path: /^af#bulk/ })).should.equal(1001);
    });

    it('rebuildPaths() does not overwrite a document changed after it was read', async () => {
      await Location.updateOne({ _id: 'se' }, { $unset: { path: 1 } });

      // a concurrent write lands between the read of the mismatches and their repair
      const original = Location.collection.bulkWrite.bind(Location.collection);
      const bulkWrite = vi
        .spyOn(Location.collection, 'bulkWrite')
        .mockImplementationOnce(async (...args) => {
          await Location.updateOne({ _id: 'se' }, { path: 'concurrent' });
          return original(...args);
        });
      try {
        await Location.rebuildPaths();
      } finally {
        bulkWrite.mockRestore();
      }

      const se = await Location.findById('se').orFail();
      se.path.should.equal('concurrent');
    });

    it('getChildrenTree() accepts a maxLevel beyond the regex limits', async () => {
      for (const maxLevel of [Number.POSITIVE_INFINITY, 100000]) {
        const tree = await Location.getChildrenTree({ minLevel: 2, maxLevel });
        tree.map((n) => n.name).should.eql(['Norway', 'Sweden']);
        (await europe.getChildrenTree({ maxLevel }))
          .map((n) => n.name)
          .should.eql(['Norway', 'Sweden']);
      }
    });

    it('getChildrenTree() filters levels below a document', async () => {
      (await sweden.getChildrenTree({ maxLevel: 3 }))
        .map((n) => n.name)
        .should.eql(['Stockholm']);
      (await sweden.getChildrenTree({ maxLevel: 3 }))[0].children.should.eql(
        []
      );
      (await europe.getChildrenTree({ minLevel: 4 }))
        .map((n) => n.name)
        .should.eql(['Skansen']);
      (await europe.getChildrenTree({ minLevel: 3, maxLevel: 2 })).should.eql(
        []
      );
      (await sweden.getChildrenTree({ maxLevel: 2 })).should.eql([]);
      (await sweden.getChildrenTree({ minLevel: 2.5, maxLevel: 3.5 }))
        .map((n) => n.name)
        .should.eql(['Stockholm']);
    });

    it('getChildrenTree() keeps documents without path when no level is set', async () => {
      await Location.insertMany([{ _id: 'nopath', name: 'No path' }]);
      const tree = await Location.getChildrenTree();
      tree.map((n) => n.name).should.include('No path');
    });

    it('getChildrenTree() filters levels of ids containing a newline', async () => {
      const Newline = createModel<LocationAttrs, string>(
        { _id: String, name: String },
        { modelName: 'NewlineLocation', idType: String }
      );
      await Newline.deleteMany({});
      const root = await new Newline({ _id: 'r', name: 'root' }).save();
      await new Newline({ _id: 'x\ny', name: 'newline', parent: root }).save();
      await new Newline({ _id: 'z', name: 'plain', parent: root }).save();

      const tree = await Newline.getChildrenTree({ maxLevel: 2 });
      tree[0].children.should.have.length(2);
      (await root.getChildrenTree({ maxLevel: 2 })).should.have.length(2);
    });

    it('getChildrenTree() keeps a path filter of the caller with levels', async () => {
      const tree = await Location.getChildrenTree({
        filters: { path: /^eu#se/ },
        maxLevel: 3,
      });
      tree.map((n) => n.name).should.eql(['Sweden']);
      tree[0].children.should.have.length(1);
      tree[0].children[0].name.should.equal('Stockholm');
    });

    it('getChildrenTree() supports exclusion projections', async () => {
      for (const fields of ['-name', { name: 0 }, '-name -path -parent']) {
        const tree = await europe.getChildrenTree({ fields });
        tree.map((n) => n.id).should.eql(['no', 'se']);
        should.not.exist(tree[0].name);
        tree[1].children[0].path.should.equal('eu#se#sthlm');
      }
    });

    it('should reject moving a node under itself or a descendant', async () => {
      europe.parent = skansen._id;
      await expect(europe.save()).rejects.toThrow(/cannot be its own parent/);

      sweden.parent = sweden._id;
      await expect(sweden.save()).rejects.toThrow(/cannot be its own parent/);

      const locations = await Location.find({});
      should.equal(
        locations.find((l) => l.name === 'Skansen')?.path,
        'eu#se#sthlm#skansen'
      );
    });

    it('getChildrenTree() on a document works without args', async () => {
      const tree = await sweden.getChildrenTree();
      tree.map((n) => n.name).should.eql(['Stockholm']);
    });

    it('getChildrenTree() does not mutate caller args', async () => {
      const args = { filters: {}, options: { sort: { name: 1 } } };
      await Location.getChildrenTree(args);
      args.should.eql({ filters: {}, options: { sort: { name: 1 } } });
    });

    it('query methods do not mutate caller conditions', async () => {
      const conditions = { name: { $exists: true } };
      await europe.getImmediateChildren(conditions);
      await europe.getAllChildren(conditions);
      await skansen.getAncestors(conditions);
      conditions.should.eql({ name: { $exists: true } });
    });

    it('should escape regex characters in the path separator', async () => {
      const Pipe = createModel<LocationAttrs, string>(
        { _id: String, name: String },
        { modelName: 'PipeLocation', idType: String, pathSeparator: '|' }
      );
      await Pipe.deleteMany({});

      const root = await new Pipe({ _id: 'r', name: 'root' }).save();
      await new Pipe({ _id: 'c', name: 'child', parent: root }).save();
      await new Pipe({ _id: 'x', name: 'other root' }).save();

      const tree = await root.getChildrenTree();
      tree.map((n) => n.name).should.eql(['child']);

      const children = await root.getAllChildren();
      children.map((n) => n.name).should.eql(['child']);

      const level1 = await Pipe.getChildrenTree({ maxLevel: 1 });
      level1.map((n) => n.name).should.eql(['root', 'other root']);
    });
  });

  describe('util', () => {
    it('should get level', () => {
      let level: number;

      level = MpathPlugin.util.getLevelByPathAndSeparator('', '#');
      level.should.equal(1);

      level = MpathPlugin.util.getLevelByPathAndSeparator('foo', '#');
      level.should.equal(1);

      level = MpathPlugin.util.getLevelByPathAndSeparator('foo#bar', '#');
      level.should.equal(2);
    });

    describe('should createTree', () => {
      it('default options', () => {
        const nodes = [
          { _id: 'eu', name: 'Europe', parent: '', path: 'eu' },
          { _id: 'no', name: 'Norway', parent: 'eu', path: 'eu#no' },
          { _id: 'se', name: 'Sweden', parent: 'eu', path: 'eu#se' },
          {
            _id: 'sthlm',
            name: 'Stockholm',
            parent: 'se',
            path: 'eu#se#sthlm',
          },
          {
            _id: 'skansen',
            name: 'Skansen',
            parent: 'sthlm',
            path: 'eu#se#sthlm#skansen',
          },
        ];

        const expectedTree = [
          {
            _id: 'eu',
            name: 'Europe',
            parent: '',
            path: 'eu',
            children: [
              {
                _id: 'no',
                name: 'Norway',
                parent: 'eu',
                path: 'eu#no',
                children: [],
              },
              {
                _id: 'se',
                name: 'Sweden',
                parent: 'eu',
                path: 'eu#se',
                children: [
                  {
                    _id: 'sthlm',
                    name: 'Stockholm',
                    parent: 'se',
                    path: 'eu#se#sthlm',
                    children: [
                      {
                        _id: 'skansen',
                        name: 'Skansen',
                        parent: 'sthlm',
                        path: 'eu#se#sthlm#skansen',
                        children: [],
                      },
                    ],
                  },
                ],
              },
            ],
          },
        ];

        const result = MpathPlugin.util.listToTree(nodes);
        result.should.eql(expectedTree);
      });

      describe('using sort', () => {
        const nodes = [
          { _id: 'af', name: 'Africa', parent: '', path: 'af' },
          { _id: 'eu', name: 'Europe', parent: '', path: 'eu' },
          { _id: 'se', name: 'Sweden', parent: 'eu', path: 'eu#se' },
          { _id: 'no', name: 'Norway', parent: 'eu', path: 'eu#no' },
        ];

        it('ASC', () => {
          const expectedTree = [
            {
              _id: 'af',
              name: 'Africa',
              parent: '',
              path: 'af',
              children: [],
            },
            {
              _id: 'eu',
              name: 'Europe',
              parent: '',
              path: 'eu',
              children: [
                {
                  _id: 'no',
                  name: 'Norway',
                  parent: 'eu',
                  path: 'eu#no',
                  children: [],
                },
                {
                  _id: 'se',
                  name: 'Sweden',
                  parent: 'eu',
                  path: 'eu#se',
                  children: [],
                },
              ],
            },
          ];

          const result = MpathPlugin.util.listToTree(nodes, { name: 1 });
          result.should.eql(expectedTree);
        });

        it('DESC', () => {
          const expectedTree = [
            {
              _id: 'eu',
              name: 'Europe',
              parent: '',
              path: 'eu',
              children: [
                {
                  _id: 'se',
                  name: 'Sweden',
                  parent: 'eu',
                  path: 'eu#se',
                  children: [],
                },
                {
                  _id: 'no',
                  name: 'Norway',
                  parent: 'eu',
                  path: 'eu#no',
                  children: [],
                },
              ],
            },
            {
              _id: 'af',
              name: 'Africa',
              parent: '',
              path: 'af',
              children: [],
            },
          ];

          const result = MpathPlugin.util.listToTree(nodes, { name: -1 });
          result.should.eql(expectedTree);
        });
      });
    });

    it('should mongoSortToLodashSort', () => {
      const testsValues: [
        Parameters<typeof MpathPlugin.util.mongoSortToLodashSort>[0],
        object,
      ][] = [
        [{}, { keys: [], orders: [] }],
        [{ name: 1 }, { keys: ['name'], orders: ['asc'] }],
        [{ name: -1 }, { keys: ['name'], orders: ['desc'] }],
        [
          { name: 1, title: -1 },
          { keys: ['name', 'title'], orders: ['asc', 'desc'] },
        ],
        [{ name: 'desc' }, { keys: ['name'], orders: ['desc'] }],
        ['name', { keys: ['name'], orders: ['asc'] }],
        [
          ' name  -title ',
          { keys: ['name', 'title'], orders: ['asc', 'desc'] },
        ],
      ];

      testsValues.forEach((value) => {
        MpathPlugin.util.mongoSortToLodashSort(value[0]).should.eql(value[1]);
      });
    });
  });
});
