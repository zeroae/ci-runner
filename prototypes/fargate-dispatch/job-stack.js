// Each assignment gets a CloudFormation stack with a task definition built from the evaluated services.
function jobTemplate(seed, { nonce, listener, slot, certificate, services }, family) {
  const base = seed.containerDefinitions.find(c => c.name === 'executor');
  const log = {LogDriver: base.logConfiguration.logDriver, Options: base.logConfiguration.options};
  const volumeNames = new Set();
  const ports = new Set();
  const containers = services.map((service, index) => {
    if (!/^public\.ecr\.aws\/[a-z0-9_/-]+:[a-zA-Z0-9_.-]+$/.test(service.image)) throw new Error('Expected a tagged public ECR service image');
    for (const mapping of service.ports) {
      const match = /^(\d+):(\d+)$/.exec(mapping);
      if (!match || match[1] !== match[2] || +match[1] < 1 || +match[1] > 65535 || ports.has(+match[1])) {
        throw new Error('Expected distinct same-number TCP port mappings');
      }
      ports.add(+match[1]);
    }
    const mounts = service.volumes.map(volume => {
      const [source, target, mode = 'rw', ...rest] = volume.split(':');
      if (!/^[a-z][a-z0-9-]{0,40}$/.test(source) || !target?.startsWith('/') ||
          target.split('/').slice(1).some(part => !/^[a-zA-Z0-9_.-]+$/.test(part) || part === '..') ||
          !['ro', 'rw'].includes(mode) || rest.length) {
        throw new Error('Expected a named task volume and absolute mount path');
      }
      volumeNames.add(source);
      return {SourceVolume: source, ContainerPath: target, ReadOnly: mode === 'ro'};
    });
    return {Name: 'sidecar-' + index, Image: service.image, Essential: true, MountPoints: mounts, LogConfiguration: log};
  });
  const env = base.environment.map(e => ({Name: e.name, Value: e.value}));
  containers.push({
    Name: 'executor', Image: base.image, Essential: true, EntryPoint: base.entryPoint, Command: base.command,
    Environment: [
      ...env,
      {Name: 'RUNNER_LABEL', Value: family.slice(0, -4) + '-' + slot},
      {Name: 'DISPATCH_PORT', Value: String(9442 + slot)},
      {Name: 'DISPATCH_ADDRESS', Value: listener},
      {Name: 'DISPATCH_CERT', Value: certificate},
      {Name: 'SERVICE_LAYOUT', Value: JSON.stringify(services)},
    ],
    Secrets: [{Name: 'WORKER_BOOTSTRAP', ValueFrom: {Ref: 'Bootstrap'}}],
    MountPoints: Array.from(volumeNames, name => ({
      SourceVolume: name, ContainerPath: '/mnt/services/' + name,
    })),
    DependsOn: services.map((_, i) => ({ContainerName: 'sidecar-' + i, Condition: 'START'})),
    LogConfiguration: log,
  });
  return {
    AWSTemplateFormatVersion: '2010-09-09',
    Description: 'Disposable per-job Fargate worker and sidecars',
    Resources: {
      Bootstrap: {
        Type: 'AWS::SecretsManager::Secret',
        Properties: {
          Name: family + '-' + nonce,
          GenerateSecretString: {ExcludePunctuation: true, PasswordLength: 48},
        },
      },
      Definition: {
        Type: 'AWS::ECS::TaskDefinition',
        Properties: {
          Tags: [{Key: 'ci-runner:stack', Value: family.slice(0, -4)}],
          Family: family, Cpu: seed.cpu, Memory: seed.memory,
          RequiresCompatibilities: ['FARGATE'], NetworkMode: 'awsvpc',
          ExecutionRoleArn: seed.executionRoleArn, ContainerDefinitions: containers,
          Volumes: Array.from(volumeNames, Name => ({Name})),
        },
      },
    },
    Outputs: {Definition: {Value: {Ref: 'Definition'}}, Bootstrap: {Value: {Ref: 'Bootstrap'}}},
  };
}
