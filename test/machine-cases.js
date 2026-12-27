'use strict';
// Tasks that ECS stopped as SpotInterruption, and whether each ever had a machine: with
// one it was a reclaim, without one there was no Spot capacity for it. The launcher and
// the notifier each tell this for themselves, and must agree.
// Not a test file itself (`make test` runs *.test.js).
const stopped = (more) => ({ desiredStatus: 'STOPPED', lastStatus: 'STOPPED', stopCode: 'SpotInterruption', stoppedReason: 'Your Spot Task was interrupted.', containers: [{ name: 'runner', lastStatus: 'STOPPED' }, { name: 'cache', lastStatus: 'STOPPED' }], ...more });
const because = (reason) => stopped({ containers: [{ name: 'runner', lastStatus: 'STOPPED' }, { name: 'cache', lastStatus: 'STOPPED', reason }] });

module.exports = [
  ['no sign of a machine', stopped(), false],
  ['no containers', stopped({ containers: undefined }), false],
  ['a container\'s reason that there was no capacity', because('Capacity is unavailable at this time.'), false],
  ['a container\'s reason that it was interrupted', because('Your Spot Task was interrupted.'), false],
  ['a container\'s reason that nobody knows', because('Something else'), false],
  ['images that were pulled', stopped({ pullStartedAt: new Date('2026-12-24T12:00:00Z') }), true],
  ['a network interface on its machine', stopped({ attachments: [{ type: 'ElasticNetworkInterface', status: 'ATTACHED' }] }), true],
  ['a network interface that never got to one', stopped({ attachments: [{ type: 'ElasticNetworkInterface', status: 'DELETED' }] }), false],
  ['something else attached to it', stopped({ attachments: [{ type: 'AmazonElasticBlockStorage', status: 'ATTACHED' }] }), false],
  ['a container that ended', stopped({ containers: [{ name: 'runner', lastStatus: 'STOPPED', exitCode: 143 }] }), true],
  ['an image that could not be pulled', because('CannotPullContainerError: not found'), true],
  ['a container that could not be created', because('CannotCreateContainerError: no such volume'), true],
  ['a container that could not be started', because('CannotStartContainerError: permission denied'), true],
];
