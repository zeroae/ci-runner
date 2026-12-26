'use strict';
// A fake of the launcher's waiting table, for its tests: DynamoDB's PutItem,
// DeleteItem and Query as the launcher uses them (test/launcher-line.test.js runs
// them against the real shapes). Not a test file itself.
// Query answers one item a page, to check LastEvaluatedKey is followed. Unless it
// is a consistent read it finds nothing, since DynamoDB may miss recent writes.
function fakeTable() {
  const items = new Map();
  const key = (k) => `${k.capacity.S} ${k.place.S}`;
  return {
    putItem: async ({ Item }) => { items.set(key(Item), Item); return {}; },
    deleteItem: async ({ Key }) => { items.delete(key(Key)); return {}; },
    query: async ({ ExpressionAttributeValues: v, ConsistentRead, ExclusiveStartKey: from }) => {
      const found = [...items.values()].filter((i) => ConsistentRead && i.capacity.S === v[':capacity'].S && (!from || i.place.S > from.place.S))
        .sort((a, b) => (a.place.S < b.place.S ? -1 : 1));
      return { Items: found.slice(0, 1), ...(found.length > 1 ? { LastEvaluatedKey: { capacity: found[0].capacity, place: found[0].place } } : {}) };
    },
  };
}

module.exports = { fakeTable };
