import get from 'lodash/get';
import intersection from 'lodash/intersection';
import merge from 'lodash/merge';
import union from 'lodash/union';
import uniq from 'lodash/uniq';
import { addMigration } from './migrations.js';
import { check, Match } from 'meteor/check';
import { cacheUpdateOptions } from './updateOptions.js';

Mongo.Collection.prototype.cacheCount = function (options) {
  check(options, {
    collection: Mongo.Collection,
    cacheField: String,
    referenceField: String,
    selector: Match.Optional(Object),
    bypassSchema: Match.Optional(Boolean),
    updateOptions: Match.Optional(Object),
  });

  const parentCollection = this;
  let childCollection = options.collection;
  let selector = options.selector || {};
  let cacheField = options.cacheField;
  let referenceField = options.referenceField;
  let watchedFields = union([referenceField], Object.keys(selector));
  const topFields = uniq(watchedFields.map(field => field.split('.')[0]));

  if (referenceField.split(/[.:]/)[0] == cacheField.split(/[.:]/)[0]) {
    throw new Error(
      'referenceField and cacheField must not share the same top field',
    );
  }

  async function update(child) {
    let ref = get(child, referenceField);
    if (ref) {
      let select = merge(selector, { [referenceField]: ref });
      await parentCollection.updateAsync(
        { _id: ref },
        {
          $set: {
            [cacheField]: await childCollection.find(select).countAsync(),
          },
        },
        cacheUpdateOptions(options),
      );
    }
  }

  async function insert(userId, parent) {
    let select = merge(selector, { [referenceField]: parent._id });
    await parentCollection.updateAsync(parent._id, {
      $set: { [cacheField]: await childCollection.find(select).countAsync() },
    }, cacheUpdateOptions(options));
  }

  addMigration(parentCollection, insert, options);

  parentCollection.after.insert(insert);

  childCollection.after.insert(async (userId, child) => {
    await update(child);
  });

  childCollection.after.update(async function (userId, child, changedFields) {
    if (intersection(changedFields, topFields).length) {
      await update(child);
      await update(this.previous);
    }
  }, { fetchPrevious: true });

  childCollection.after.remove(async (userId, child) => {
    await update(child);
  });
};
