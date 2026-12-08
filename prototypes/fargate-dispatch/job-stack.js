// Each assignment gets a CloudFormation stack with a task definition built from the evaluated services.
function jobTemplate(seed, { nonce, publicKey, services }, family) {
  const base = seed.containerDefinitions.find(c => c.name === 'executor');
  const work = seed.volumes.find(v => v.name === 'work').efsVolumeConfiguration;
  const log = {LogDriver: base.logConfiguration.logDriver, Options: base.logConfiguration.options};
  const volumeNames = new Set();
  const ports = new Set([2222]);
  const containers = services.map((service, index) => {
    if (!/^public\.ecr\.aws\/[a-z0-9_/-]+:[a-zA-Z0-9_.-]+$/.test(service.image)) throw new Error('Expected a tagged public ECR service image');
    for (const mapping of service.ports) {
      const match = /^(\d+):(\d+)$/.exec(mapping);
      if (!match || match[1] !== match[2] || +match[1] < 1 || +match[1] > 65535 || ports.has(+match[1])) {
        throw new Error('Expected distinct same-number TCP port mappings');
      }
      ports.add(+match[1]);
    }
    const mounts = service.mounts.map(m => {
      if (!/^[a-z][a-z0-9-]{0,40}$/.test(m.sourceVolumePath) || m.sourceVolumePath === 'work' ||
          !/^\/(?:[a-zA-Z0-9._-]+\/?)+$/.test(m.targetVolumePath) || m.targetVolumePath.split('/').includes('..')) {
        throw new Error('Expected a named task volume and absolute mount path');
      }
      volumeNames.add(m.sourceVolumePath);
      return {SourceVolume: m.sourceVolumePath, ContainerPath: m.targetVolumePath, ReadOnly: m.readOnly};
    });
    return {Name: 'sidecar-' + index, Image: service.image, Essential: true, MountPoints: mounts, LogConfiguration: log};
  });
  const env = base.environment.map(e => ({Name: e.name, Value: e.value}));
  containers.push({
    Name: 'executor', Image: base.image, Essential: true, EntryPoint: base.entryPoint, Command: base.command,
    Environment: [...env, {Name: 'CLIENT_KEY', Value: publicKey}, {Name: 'JOB_NONCE', Value: nonce}, {Name:'SERVICE_PORTS', Value:[...ports].filter(p=>p!==2222).join(' ')}],
    MountPoints: [{SourceVolume: 'work', ContainerPath: '/__w'}, ...Array.from(volumeNames, name => ({
      SourceVolume: name, ContainerPath: '/mnt/services/' + name,
    }))],
    DependsOn: services.map((_, i) => ({ContainerName: 'sidecar-' + i, Condition: 'START'})),
    LogConfiguration: log,
  });
  return {AWSTemplateFormatVersion:'2010-09-09', Description:'Disposable per-job Fargate task layout',
    Resources: {Definition:{Type:'AWS::ECS::TaskDefinition', Properties:{
      Tags:[{Key:'ci-runner:stack', Value:family.slice(0,-4)}], Family: family, Cpu:seed.cpu, Memory:seed.memory, RequiresCompatibilities:['FARGATE'], NetworkMode:'awsvpc',
      ExecutionRoleArn:seed.executionRoleArn, ContainerDefinitions:containers,
      Volumes:[{Name:'work', EFSVolumeConfiguration:{FilesystemId:work.fileSystemId, TransitEncryption:'ENABLED',
        AuthorizationConfig:{AccessPointId:work.authorizationConfig.accessPointId}}}, ...Array.from(volumeNames, Name=>({Name}))],
    }}}, Outputs:{Definition:{Value:{Ref:'Definition'}}}};
}
