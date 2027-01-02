'use strict';

// Readers belong to a snapshot, independent of the current publication and
// the broker's attempt state. A sweeper can retire it only by conditionally
// setting retiring while readers is absent, after checking it is unpublished.
function readerChange(TableName, snapshot, runner, add) {
  return {
    TableName, Key: { pk: 'readers/' + snapshot },
    ConditionExpression: add ? 'attribute_not_exists(retiring)' : 'attribute_exists(readers)',
    UpdateExpression: (add ? 'ADD' : 'DELETE') + ' readers :reader',
    ExpressionAttributeValues: { ':reader': new Set([runner]) },
  };
}

async function releaseReader(catalog, table, snapshot, runner, retry = (operation) => operation()) {
  try {
    await retry((ms) => catalog.update(readerChange(table, snapshot, runner, false), ms));
  } catch (err) {
    // A repeated release, including the SDK retrying after a lost response.
    if (err.name !== 'ConditionalCheckFailedException') throw new Error('Could not release the volume reader.');
  }
}

module.exports = { readerChange, releaseReader };
