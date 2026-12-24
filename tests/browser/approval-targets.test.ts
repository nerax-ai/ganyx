import assert from 'node:assert/strict';
import { test } from 'node:test';
import { approvalBindings, approvalTarget } from '../../apps/web/src/approval-targets';

test('approval targets use the exact Run binding revision and never project configuration or secrets', () => {
  const bindings = approvalBindings([
    { id: 'resource', revision: 1, bindingId: 'cluster', bindingRevision: 2 },
    { id: 'plugin', revision: 1, bindings: { first: { id: 'cluster', revision: 2 }, second: { id: 'other', revision: 3 } } },
  ]);
  assert.deepEqual(bindings, [{ id: 'cluster', revision: 2 }, { id: 'other', revision: 3 }]);
  const connection = { id: 'cluster', revision: 2, name: 'test-cluster', origin: 'https://cluster.example', enabled: true, configuration: { private: 'hidden' } };
  assert.deepEqual(approvalTarget(bindings[0]!, connection), { id: 'cluster', revision: 2, name: 'test-cluster', origin: 'https://cluster.example' });
  assert.throws(() => approvalTarget(bindings[0]!, { ...connection, revision: 3 }));
  assert.throws(() => approvalTarget(bindings[0]!, { ...connection, enabled: false }));
  assert.throws(() => approvalTarget(bindings[0]!, { ...connection, id: 'other' }));
});
