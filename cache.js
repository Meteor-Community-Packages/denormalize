import { addMigration, autoMigrate, migrate } from './migrations.js';
import clone from 'lodash/clone';
import difference from 'lodash/difference';
import each from 'lodash/each';
import findIndex from 'lodash/findIndex';
import flatten from 'lodash/flatten';
import get from 'lodash/get';
import includes from 'lodash/includes';
import intersection from 'lodash/intersection';
import isEqual from 'lodash/isEqual';
import map from 'lodash/map';
import pick from 'lodash/pick';
import pull from 'lodash/pull';
import union from 'lodash/union';
import uniq from 'lodash/uniq';
import { check, Match } from 'meteor/check';
import { cacheUpdateOptions } from './updateOptions.js';

export { migrate, autoMigrate };

function flattenFields(object, prefix) {
  prefix = prefix || '';
  let fields = [];
  each(object, (val, key) => {
    if (typeof val == 'object') {
      fields = union(fields, flattenFields(val, prefix + key + '.'));
    } else {
      fields.push(prefix + key);
    }
  });
  return fields;
}

Mongo.Collection.prototype.cache = function (options) {
  check(options, {
    collection: Match.Where(
      (collection) => collection instanceof Mongo.Collection,
    ),
    fields: Match.OneOf([String], Object),
    type: Match.OneOf(
      'one',
      'many',
      'inversed',
      'inverse',
      'many-inversed',
      'many-inverse',
    ),
    referenceField: String,
    cacheField: String,
    bypassSchema: Match.Optional(Boolean),
    updateOptions: Match.Optional(Object),
  });
  if (options.type == 'inverse') options.type = 'inversed'; //Not sure which is best, so why not support both and be typo-friendly
  if (options.type == 'many-inverse') options.type = 'many-inversed';

  const parentCollection = this;
  let childCollection = options.collection;
  let type = options.type;
  let referenceField = options.referenceField;
  let cacheField = options.cacheField;
  let watchedFields = options.fields;

  if (referenceField.split(/[.:]/)[0] == cacheField.split(/[.:]/)[0]) {
    throw new Error(
      'referenceField and cacheField must not share the same top field',
    );
  }

  if (!Array.isArray(watchedFields)) {
    watchedFields = flattenFields(watchedFields);
  }

  let childFields = clone(watchedFields);
  if (type !== 'one') {
    if (!includes(childFields, '_id')) {
      childFields.push('_id');
    }
    pull(childFields, referenceField);
  }
  let childOpts = { transform: null, fields: { _id: 0 } };
  each(childFields, (field) => (childOpts.fields[field] = 1));

  let parentOpts = { transform: null, fields: { _id: 1, [cacheField]: 1 } };
  if (type !== 'inversed' && type !== 'many-inversed') {
    parentOpts.fields[referenceField.split(':')[0]] = 1;
  }

  let idField, referencePath;
  if (type == 'many' || type == 'many-inversed') {
    referencePath = referenceField.replace(':', '.');
    idField = referenceField.split(':')[1];
    referenceField = referenceField.split(':')[0];
  }

  if (
    type == 'inversed' ||
    (type == 'many-inversed' && !includes(watchedFields, referencePath))
  ) {
    watchedFields.push(referencePath || referenceField);
  }

  let topFields = uniq(watchedFields.map((field) => field.split('.')[0]));

  function getNestedReferences(document) {
    //Used for nested references in "many" links
    let references = get(document, referenceField) || [];
    if (idField && references.length) {
      references = map(references, (item) => get(item, idField));
    }
    return uniq(flatten(references));
  }

  if (type == 'one') {
    let insert = async function insert(userId, parent) {
      if (get(parent, referenceField)) {
        let child = await childCollection.findOneAsync(
          get(parent, referenceField),
          childOpts,
        );
        if (child) {
          await parentCollection.updateAsync(parent._id, {
            $set: { [cacheField]: child },
          }, cacheUpdateOptions(options));
        }
      }
    };
    addMigration(parentCollection, insert, options);
    parentCollection.after.insert(insert);

    parentCollection.after.update(async function (
      userId,
      parent,
      changedFields,
    ) {
      if (includes(changedFields, referenceField.split('.')[0])) {
        let child =
          get(parent, referenceField) &&
          (await childCollection.findOneAsync(
            get(parent, referenceField),
            childOpts,
          ));
        if (child) {
          await parentCollection.updateAsync(parent._id, {
            $set: { [cacheField]: child },
          }, cacheUpdateOptions(options));
        } else {
          await parentCollection.updateAsync(parent._id, {
            $unset: { [cacheField]: 1 },
          }, cacheUpdateOptions(options));
        }
      }
    });

    childCollection.after.insert(async function (userId, child) {
      let pickedChild = pick(child, childFields);
      await parentCollection.updateAsync(
        { [referenceField]: child._id },
        { $set: { [cacheField]: pickedChild } },
        cacheUpdateOptions(options, true),
      );
    });

    childCollection.after.update(async function (userId, child, changedFields) {
      if (intersection(changedFields, topFields).length) {
        let pickedChild = pick(child, childFields);
        // test if the object has been modified
        let previousPickedChild = pick(this.previous, childFields);
        if (!isEqual(previousPickedChild, pickedChild)){
          await parentCollection.updateAsync(
            { [referenceField]: child._id },
            { $set: { [cacheField]: pickedChild } },
            cacheUpdateOptions(options, true),
          );
        }
      }
    });

    childCollection.after.remove(async function (userId, child) {
      await parentCollection.updateAsync(
        { [referenceField]: child._id },
        { $unset: { [cacheField]: 1 } },
        cacheUpdateOptions(options, true),
      );
    });
  } else if (type == 'many') {
    let insert = async function insert(userId, parent) {
      let references = getNestedReferences(parent);
      if (references.length) {
        let children = await childCollection
          .find({ _id: { $in: references } }, childOpts)
          .fetchAsync();
        await parentCollection.updateAsync(parent._id, {
          $set: { [cacheField]: children },
        }, cacheUpdateOptions(options));
      } else {
        await parentCollection.updateAsync(parent._id, {
          $set: { [cacheField]: [] },
        }, cacheUpdateOptions(options));
      }
    };
    addMigration(parentCollection, insert, options);
    parentCollection.after.insert(insert);

    parentCollection.after.update(async function (
      userId,
      parent,
      changedFields,
    ) {
      if (includes(changedFields, referencePath.split('.')[0])) {
        let references = getNestedReferences(parent);
        if (references.length) {
          let children = await childCollection
            .find({ _id: { $in: references } }, childOpts)
            .fetchAsync();
          await parentCollection.updateAsync(parent._id, {
            $set: { [cacheField]: children },
          }, cacheUpdateOptions(options));
        } else {
          await parentCollection.updateAsync(parent._id, {
            $set: { [cacheField]: [] },
          }, cacheUpdateOptions(options));
        }
      }
    });

    childCollection.after.insert(async function (userId, child) {
      let pickedChild = pick(child, childFields);
      await parentCollection.updateAsync(
        { [referencePath]: child._id },
        { $push: { [cacheField]: pickedChild } },
        cacheUpdateOptions(options, true),
      );
    });

    childCollection.after.update(async function (userId, child, changedFields) {
      if (intersection(changedFields, topFields).length) {
        let pickedChild = pick(child, childFields);
        await parentCollection
          .find({ [referencePath]: child._id }, parentOpts)
          .forEachAsync(async (parent) => {
            let index = findIndex(get(parent, cacheField), {
              _id: child._id,
            });
            if (index > -1) {
              await parentCollection.updateAsync(parent._id, {
                $set: { [cacheField + '.' + index]: pickedChild },
              }, cacheUpdateOptions(options));
            } else {
              await parentCollection.updateAsync(parent._id, {
                $push: { [cacheField]: pickedChild },
              }, cacheUpdateOptions(options));
            }
          });
      }
    });

    childCollection.after.remove(async function (userId, child) {
      await parentCollection.updateAsync(
        { [referencePath]: child._id },
        { $pull: { [cacheField]: { _id: child._id } } },
        cacheUpdateOptions(options, true),
      );
    });
  } else if (type == 'inversed') {
    let insert = async function insert(userId, parent) {
      let children = await childCollection
        .find({ [referenceField]: parent._id }, childOpts)
        .fetchAsync();
      await parentCollection.updateAsync(parent._id, {
        $set: { [cacheField]: children },
      }, cacheUpdateOptions(options));
    };
    addMigration(parentCollection, insert, options);

    parentCollection.after.insert(insert);

    parentCollection.after.update(async function (
      userId,
      parent,
      changedFields,
    ) {
      if (includes(changedFields, referenceField.split('.')[0])) {
        if (get(parent, referenceField)) {
          let children = await childCollection
            .find({ [referenceField]: parent._id }, childOpts)
            .fetchAsync();
          await parentCollection.updateAsync(parent._id, {
            $set: { [cacheField]: children },
          }, cacheUpdateOptions(options));
        } else {
          await parentCollection.updateAsync(parent._id, {
            $set: { [cacheField]: [] },
          }, cacheUpdateOptions(options));
        }
      }
    });

    childCollection.after.insert(async function (userId, child) {
      let pickedChild = pick(child, childFields);
      if (get(child, referenceField)) {
        await parentCollection.updateAsync(
          { _id: get(child, referenceField) },
          { $push: { [cacheField]: pickedChild } },
          cacheUpdateOptions(options),
        );
      }
    });

    childCollection.after.update(async function (userId, child, changedFields) {
      if (intersection(changedFields, topFields).length) {
        let pickedChild = pick(child, childFields);
        let previousId = this.previous && get(this.previous, referenceField);
        if (previousId && previousId !== get(child, referenceField)) {
          await parentCollection.updateAsync(
            { _id: previousId },
            { $pull: { [cacheField]: { _id: child._id } } },
            cacheUpdateOptions(options),
          );
        }
        await parentCollection
          .find({ _id: get(child, referenceField) }, parentOpts)
          .forEachAsync(async (parent) => {
            let index = findIndex(get(parent, cacheField), {
              _id: child._id,
            });
            if (index > -1) {
              await parentCollection.updateAsync(parent._id, {
                $set: { [cacheField + '.' + index]: pickedChild },
              }, cacheUpdateOptions(options));
            } else {
              await parentCollection.updateAsync(parent._id, {
                $push: { [cacheField]: pickedChild },
              }, cacheUpdateOptions(options));
            }
          });
      }
    }, { fetchPrevious: true });

    childCollection.after.remove(async function (userId, child) {
      await parentCollection.updateAsync(
        { _id: get(child, referenceField) },
        { $pull: { [cacheField]: { _id: child._id } } },
        cacheUpdateOptions(options),
      );
    });
  } else if (type == 'many-inversed') {
    let insert = async function insert(userId, parent) {
      let children = await childCollection
        .find({ [referencePath]: parent._id }, childOpts)
        .fetchAsync();
      await parentCollection.updateAsync(parent._id, {
        $set: { [cacheField]: children },
      }, cacheUpdateOptions(options));
    };
    addMigration(parentCollection, insert, options);

    parentCollection.after.insert(insert);

    parentCollection.after.update(async function (
      userId,
      parent,
      changedFields,
    ) {
      if (includes(changedFields, referencePath.split('.')[0])) {
        let children = await childCollection
          .find({ [referencePath]: parent._id }, childOpts)
          .fetchAsync();
        await parentCollection.updateAsync(parent._id, {
          $set: { [cacheField]: children },
        }, cacheUpdateOptions(options));
      }
    });

    childCollection.after.insert(async function (userId, child) {
      let references = getNestedReferences(child);
      if (references.length) {
        let pickedChild = pick(child, childFields);
        await parentCollection.updateAsync(
          { _id: { $in: references } },
          { $push: { [cacheField]: pickedChild } },
          cacheUpdateOptions(options, true),
        );
      }
    });

    childCollection.after.update(async function (userId, child, changedFields) {
      if (intersection(changedFields, topFields).length) {
        let references = getNestedReferences(child);
        let previousIds = this.previous && getNestedReferences(this.previous);
        previousIds = difference(previousIds, references);
        if (previousIds.length) {
          await parentCollection.updateAsync(
            { _id: { $in: previousIds } },
            { $pull: { [cacheField]: { _id: child._id } } },
            cacheUpdateOptions(options, true),
          );
        }
        if (references.length) {
          let pickedChild = pick(child, childFields);
          await parentCollection
            .find({ _id: { $in: references } }, parentOpts)
            .forEachAsync(async (parent) => {
              let index = findIndex(get(parent, cacheField), {
                _id: child._id,
              });
              if (index > -1) {
                await parentCollection.updateAsync(parent._id, {
                  $set: { [cacheField + '.' + index]: pickedChild },
                }, cacheUpdateOptions(options));
              } else {
                await parentCollection.updateAsync(parent._id, {
                  $push: { [cacheField]: pickedChild },
                }, cacheUpdateOptions(options));
              }
            });
        }
      }
    });

    childCollection.after.remove(async function (userId, child) {
      let references = getNestedReferences(child);
      if (references.length) {
        await parentCollection.updateAsync(
          { _id: { $in: references } },
          { $pull: { [cacheField]: { _id: child._id } } },
          cacheUpdateOptions(options, true),
        );
      }
    });
  }
};
