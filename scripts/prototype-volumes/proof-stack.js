// PROTOTYPE. One private branch, one broker, one table. Never update the live roles.
const fs = require('node:fs');
const path = require('node:path');
const ref = Ref => ({ Ref });
const arn = id => ({ 'Fn::GetAtt': [id, 'Arn'] });
function allow(Action, Resource, Condition) {
  return { Effect: 'Allow', Action, Resource, Condition };
}
const policy = (...Statement) => ({ Version: '2012-10-17', Statement });
const equals = condition => ({ StringEquals: condition });

module.exports = function proofStack(name, meta, account) {
  const owner = meta.owner;
  const branch = 'refs/heads/' + name;
  const provider = 'token.actions.githubusercontent.com';
  const oidc = 'arn:aws:iam::' + account + ':oidc-provider/' + provider;
  const trust = (Principal, Action, Condition) => policy({ Effect: 'Allow', Principal, Action, Condition });
  const role = (suffix, principal, permissions) => ({
    Type: 'AWS::IAM::Role',
    Properties: {
      RoleName: 'PowerUserPB-' + name + '-' + suffix,
      PermissionsBoundary: 'arn:aws:iam::aws:policy/PowerUserAccess',
      AssumeRolePolicyDocument: principal,
      ...permissions,
    },
  });
  const inline = (...statements) => ({ Policies: [{ PolicyName: name, PolicyDocument: policy(...statements) }] });
  const region = 'us-east-1';
  const ec2 = 'arn:aws:ec2:' + region + ':';
  const snapshots = [ec2 + ':snapshot/*', ec2 + account + ':snapshot/*'];
  const source = ['../../functions/broker.js', 'volume-broker.js']
    .map(file => fs.readFileSync(path.join(__dirname, file), 'utf8'))
    .join('\n');
  return {
    Resources: {
      Ledger: {
        Type: 'AWS::DynamoDB::Table',
        Properties: {
          TableName: name,
          BillingMode: 'PAY_PER_REQUEST',
          KeySchema: [{ AttributeName: 'pk', KeyType: 'HASH' }],
          AttributeDefinitions: [{ AttributeName: 'pk', AttributeType: 'S' }],
        },
      },
      Infrastructure: role(
        'disk',
        trust({ Service: 'ecs.amazonaws.com' }, 'sts:AssumeRole', equals({ 'aws:SourceAccount': account })),
        {
          ManagedPolicyArns: ['arn:aws:iam::aws:policy/service-role/AmazonECSInfrastructureRolePolicyForVolumes'],
        }
      ),
      BrokerRole: role(
        'broker',
        trust({ Service: 'lambda.amazonaws.com' }, 'sts:AssumeRole'),
        inline(
          allow(
            ['dynamodb:GetItem', 'dynamodb:UpdateItem'],
            'arn:aws:dynamodb:' + region + ':' + account + ':table/' + name
          ),
          allow(
            'ecs:DescribeTasks',
            'arn:aws:ecs:' + region + ':' + account + ':task/ci-runner/*',
            equals({ 'aws:ResourceTag/volume-proof': name })
          ),
          allow('ec2:DescribeVolumes', '*'),
          allow('ec2:CreateSnapshot', ec2 + account + ':volume/*', equals({ 'ec2:ResourceTag/volume-proof': name })),
          allow('ec2:CreateSnapshot', snapshots, equals({ 'aws:RequestTag/volume-proof': name })),
          allow(
            'ec2:CreateTags',
            snapshots,
            equals({ 'ec2:CreateAction': 'CreateSnapshot', 'aws:RequestTag/volume-proof': name })
          )
        )
      ),
      Broker: {
        Type: 'AWS::Lambda::Function',
        Properties: {
          FunctionName: name,
          Role: arn('BrokerRole'),
          Runtime: 'nodejs22.x',
          Timeout: 20,
          MemorySize: 512,
          Handler: 'index.handler',
          Code: { ZipFile: source },
          Environment: {
            Variables: {
              TABLE: ref('Ledger'),
              PROBE: name,
              PROBE_REF: branch,
              REPO_ID: String(meta.id),
              GITHUB_ORG_ID: String(owner.id),
            },
          },
        },
      },
      Invoker: role(
        'invoke',
        trust(
          { Federated: oidc },
          'sts:AssumeRoleWithWebIdentity',
          equals({
            [provider + ':aud']: 'sts.amazonaws.com',
            [provider + ':sub']: [meta.full_name, owner.login + '@' + owner.id + '/' + meta.name + '@' + meta.id].map(
              repo => 'repo:' + repo + ':ref:' + branch
            ),
          })
        ),
        inline(allow('lambda:InvokeFunction', 'arn:aws:lambda:' + region + ':' + account + ':function:' + name))
      ),
    },
    Outputs: { Disk: { Value: arn('Infrastructure') }, Invoke: { Value: arn('Invoker') } },
  };
};
