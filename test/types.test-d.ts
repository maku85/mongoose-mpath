import { model, Schema, type Types } from 'mongoose';
import { describe, expectTypeOf, it } from 'vitest';
import mpathPlugin, {
  type MpathDocument,
  type MpathFields,
  type MpathMethods,
  type MpathModel,
  type MpathStatics,
  type MpathVirtuals,
} from '../src/mpath';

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
LocationSchema.plugin(mpathPlugin, { modelName: 'Location' });
const LocationModel = model<Location & MpathFields, MpathModel<Location>>(
  'Location',
  LocationSchema
);

describe('types', () => {
  it('plugin options are checked', () => {
    // @ts-expect-error modelName is required
    LocationSchema.plugin(mpathPlugin, {});
    // @ts-expect-error onDelete only accepts REPARENT or DELETE
    LocationSchema.plugin(mpathPlugin, { modelName: 'X', onDelete: 'NOPE' });
    LocationSchema.plugin(mpathPlugin, {
      modelName: 'X',
      idType: String,
      onDelete: 'DELETE',
      pathSeparator: '|',
    });
  });

  it('documents have fields, virtuals and methods', async () => {
    const doc = new LocationModel({ name: 'europe' });

    expectTypeOf(doc.name).toEqualTypeOf<string>();
    expectTypeOf(doc.path).toEqualTypeOf<string>();
    expectTypeOf(doc.level).toEqualTypeOf<number>();
    expectTypeOf(doc.parent).toEqualTypeOf<Types.ObjectId | null | undefined>();

    const children = await doc.getImmediateChildren();
    expectTypeOf(children).toEqualTypeOf<MpathDocument<Location>[]>();
    expectTypeOf(children[0].name).toEqualTypeOf<string>();

    const lean = await doc.getAllChildren().lean();
    expectTypeOf(lean[0].name).toEqualTypeOf<string>();

    const parent = await doc.getParent('name');
    expectTypeOf(parent).toEqualTypeOf<MpathDocument<Location> | null>();

    const ancestors = await doc.getAncestors({}, null, { sort: { name: 1 } });
    expectTypeOf(ancestors[0].level).toEqualTypeOf<number>();

    const tree = await doc.getChildrenTree({ maxLevel: 2 });
    expectTypeOf(tree[0].children[0].children[0].name).toEqualTypeOf<string>();
  });

  it('the model has the static getChildrenTree', async () => {
    const root = new LocationModel({ name: 'europe' });
    const tree = await LocationModel.getChildrenTree({ rootDoc: root });
    expectTypeOf(tree[0].getParent).toBeFunction();
  });

  it('the model has verifyPaths and rebuildPaths', async () => {
    const mismatches = await LocationModel.verifyPaths();
    expectTypeOf(mismatches[0]._id).toEqualTypeOf<Types.ObjectId>();
    expectTypeOf(mismatches[0].expectedPath).toEqualTypeOf<string | null>();
    expectTypeOf(LocationModel.rebuildPaths()).toEqualTypeOf(
      LocationModel.verifyPaths()
    );
  });

  it('supports string ids', () => {
    interface Tag {
      _id: string;
      label: string;
    }
    const TagSchema = new Schema<
      Tag & MpathFields<string>,
      MpathModel<Tag, string>,
      MpathMethods<Tag, string>,
      Record<string, never>,
      MpathVirtuals,
      MpathStatics<Tag, string>
    >({ _id: String, label: String });
    TagSchema.plugin(mpathPlugin, { modelName: 'Tag', idType: String });
    const TagModel = model<Tag & MpathFields<string>, MpathModel<Tag, string>>(
      'Tag',
      TagSchema
    );

    const tag = new TagModel({ _id: 'a', label: 'A', parent: 'b' });
    expectTypeOf(tag.parent).toEqualTypeOf<string | null | undefined>();
  });
});
