import compact from 'lodash/compact';
import get from 'lodash/get';
import includes from 'lodash/includes';
import intersection from 'lodash/intersection';
import map from 'lodash/map';
import pick from 'lodash/pick';
import uniq from 'lodash/uniq';
import { addMigration } from './migrations.js';
import { check, Match } from 'meteor/check';
import { cacheUpdateOptions } from './updateOptions.js';
import { Meteor } from 'meteor/meteor';

Mongo.Collection.prototype.cacheField = async function (options) {
  check(options, {
    cacheField: String,
    fields: [String],
    transform: Match.Optional(Function),
    bypassSchema: Match.Optional(Boolean),
    updateOptions: Match.Optional(Object),
  });

  const collection = this;
  let cacheField = options.cacheField;
  let fields = options.fields;
  let topFields = uniq(map(fields, (field) => field.split('.')[0]));
  let transform = options.transform;
  if (!transform) {
    transform = function (doc) {
      return compact(map(fields, (field) => get(doc, field))).join(', ');
    };
  }

  if (includes(topFields, cacheField.split(/[.:]/)[0])) {
    throw new Error(
      'watching the cacheField for changes would cause an infinite loop',
    );
  }

  async function insertHook(userid, doc) {
    await collection.updateAsync(doc._id, {
      $set: { [cacheField]: await transform(pick(doc, fields)) },
    }, cacheUpdateOptions(options));
  }

  addMigration(collection, insertHook, options);

  collection.after.insert(insertHook);

  collection.after.update(function (userId, doc, changedFields) {
    if (intersection(changedFields, topFields).length) {
      Meteor.defer(async () => {
        await collection.updateAsync(doc._id, {
          $set: { [cacheField]: await transform(pick(doc, fields)) },
        }, cacheUpdateOptions(options));
      });
    }
  });
};
