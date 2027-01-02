// PROTOTYPE. Appended to functions/broker.js in a disposable Lambda.
// The launcher alone binds a signed job identity to a task, disk and destination.
const { DynamoDB } = require('@aws-sdk/client-dynamodb');
const { DynamoDBDocument } = require('@aws-sdk/lib-dynamodb');
const { EC2 } = require('@aws-sdk/client-ec2');
const { ECS } = require('@aws-sdk/client-ecs');
const db = DynamoDBDocument.from(new DynamoDB({}));
const ec2 = new EC2({ maxAttempts: 1 }); // CreateSnapshot has no client token.
const ecs = new ECS({});
const { TABLE, PROBE, PROBE_REF, REPO_ID } = process.env;
const verifyVolume = createHandler({ fetch, now: Date.now, env: process.env, log: () => {}, volumeProbe: true });
module.exports.handler = async ({ token }) => {
  let stage = 'verify';
  try {
    const { claims: c } = await verifyVolume(token);
    if (
      !c ||
      c.ref !== PROBE_REF ||
      c.event_name !== 'push' ||
      String(c.repository_id) !== REPO_ID ||
      !/^\d+$/.test(c.check_run_id)
    )
      return { error: 'identity' };
    const pk = [c.repository_id, c.run_id, c.run_attempt, c.check_run_id].join('/');
    const row = { TableName: TABLE, Key: { pk } };
    const read = async () => (await db.get({ ...row, ConsistentRead: true })).Item;
    const launch = await read();
    if (!launch?.save || launch.commit !== c.sha) return { error: 'no launch' };
    if (launch.snapshot) {
      await db.update({
        ...row,
        UpdateExpression: 'SET replayed = :t',
        ExpressionAttributeValues: { ':t': Date.now() },
      });
      return { receipt: launch.started, duplicate: true };
    }
    stage = 'binding';
    const { tasks } = await ecs.describeTasks({ cluster: launch.cluster, tasks: [launch.task] });
    if (tasks[0]?.lastStatus !== 'RUNNING' || tasks[0].startedBy !== launch.family) return { error: 'task' };
    const disks = (
      await ec2.describeVolumes({
        Filters: [
          { Name: 'tag:volume-proof', Values: [PROBE] },
          { Name: 'tag:proof-job', Values: [launch.family] },
          { Name: 'status', Values: ['in-use'] },
        ],
      })
    ).Volumes;
    if (disks.length !== 1) return { error: 'binding' };
    const disk = disks[0].VolumeId;
    const details = tasks[0].attachments.flatMap(a => a.details || []);
    if (!details.some(d => d.name === 'volumeId' && d.value === disk)) return { error: 'attachment' };
    stage = 'claim';
    const started = Date.now();
    await db.update({
      ...row,
      UpdateExpression: 'SET started = :t, disk = :v',
      ConditionExpression: 'attribute_not_exists(started) AND #save = :yes AND #task = :task',
      ExpressionAttributeNames: { '#save': 'save', '#task': 'task' },
      ExpressionAttributeValues: { ':t': started, ':v': disk, ':yes': true, ':task': launch.task },
    });
    stage = 'snapshot';
    const { SnapshotId } = await ec2.createSnapshot({
      VolumeId: disk,
      Description: PROBE,
      TagSpecifications: [
        {
          ResourceType: 'snapshot',
          Tags: [
            { Key: 'volume-proof', Value: PROBE },
            { Key: 'proof-job', Value: launch.family },
          ],
        },
      ],
    });
    stage = 'pending';
    await db.update({
      ...row,
      UpdateExpression: 'SET #snap = :id, accepted = :t',
      ConditionExpression: 'started = :s AND attribute_not_exists(#snap)',
      ExpressionAttributeNames: { '#snap': 'snapshot' },
      ExpressionAttributeValues: { ':id': SnapshotId, ':t': Date.now(), ':s': started },
    });
    return { receipt: started, duplicate: false };
  } catch (error) {
    // Do not log the request, credentials, claims or SDK errors.
    return { error: stage + '-' + error.name };
  }
};
