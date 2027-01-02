'use strict';

const LIMIT = 100;

// One set of destinations per repository. Each destination also has a set
// of unresolved claims on this item. Two first writers share a place, and
// neither one's failure can give it away while the other is still saving.
function reserve(TableName, row, claim) {
  return { Update: {
    TableName, Key: { pk: 'quota/' + row.repository_id },
    UpdateExpression: 'ADD histories :slot, #writers :writer',
    ConditionExpression: 'attribute_not_exists(histories) OR size(histories) < :limit OR contains(histories, :destination)',
    ExpressionAttributeNames: { '#writers': row.destination },
    ExpressionAttributeValues: {
      ':slot': new Set([row.destination]), ':writer': new Set([claim]), ':limit': LIMIT, ':destination': row.destination,
    },
  } };
}

function settle(TableName, row) {
  return { Update: {
    TableName, Key: { pk: 'quota/' + row.repository_id },
    UpdateExpression: 'DELETE #writers :writer',
    ConditionExpression: 'contains(#writers, :claim)',
    ExpressionAttributeNames: { '#writers': row.destination },
    ExpressionAttributeValues: { ':writer': new Set([row.claim]), ':claim': row.claim },
  } };
}

// This can be repeated by the sweeper after a crash. A new publication
// or reservation in between must keep the slot.
async function releaseSlot(catalog, TableName, destination) {
  try {
    await catalog.transactWrite({ TransactItems: [
      { ConditionCheck: {
        TableName, Key: { pk: destination }, ConditionExpression: 'attribute_not_exists(#snapshot)',
        ExpressionAttributeNames: { '#snapshot': 'snapshot' },
      } },
      { Update: {
        TableName, Key: { pk: 'quota/' + destination.split('/')[1] },
        UpdateExpression: 'DELETE histories :slot',
        ConditionExpression: 'attribute_not_exists(#writers) AND contains(histories, :destination)',
        ExpressionAttributeNames: { '#writers': destination },
        ExpressionAttributeValues: { ':slot': new Set([destination]), ':destination': destination },
      } },
    ] });
  } catch (e) {
    if (e.name !== 'TransactionCanceledException') throw e;
  }
}

module.exports = { LIMIT, reserve, settle, releaseSlot };
