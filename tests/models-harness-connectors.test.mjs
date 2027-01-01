import test from 'node:test';
import assert from 'node:assert/strict';
import {
  connectorProblemRoute,
  partitionSpaceConnectors,
  worstConnectorTone,
} from '../web/lib/harness-connectors.ts';

test('partitionSpaceConnectors separates harness connectors on private space without touching other spaces', () => {
  const harnessIds = new Set(['antigravity', 'claude']);

  // Harness-only private space leaves zero scene connectors
  const harnessOnly = partitionSpaceConnectors(
    { kind: 'private', connectors: ['antigravity', 'claude'] },
    harnessIds,
  );
  assert.deepEqual(harnessOnly.harnessConnectors, ['antigravity', 'claude']);
  assert.deepEqual(harnessOnly.sceneConnectors, []);

  // Channel connectors (feishu, qq, weixin) must never be misclassified as harness connectors
  const privWithChannel = partitionSpaceConnectors(
    { kind: 'private', connectors: ['antigravity', 'feishu', 'qq', 'weixin', 'custom-ext'] },
    harnessIds,
  );
  assert.deepEqual(privWithChannel.harnessConnectors, ['antigravity']);
  assert.deepEqual(privWithChannel.sceneConnectors, ['feishu', 'qq', 'weixin', 'custom-ext']);

  const company = partitionSpaceConnectors(
    { kind: 'company', connectors: ['feishu', 'claude'] },
    harnessIds,
  );
  assert.deepEqual(company.harnessConnectors, []);
  assert.deepEqual(company.sceneConnectors, ['feishu', 'claude']);
});

test('worstConnectorTone excludes harness connectors when requested so unused secondary harnesses do not tint private space', () => {
  const harnessIds = new Set(['antigravity', 'claude']);
  const connectors = ['antigravity', 'claude'];
  const tones = { antigravity: 'ok', claude: 'bad' };

  assert.equal(worstConnectorTone(connectors, c => tones[c] || 'muted'), 'bad');
  assert.equal(worstConnectorTone(connectors, c => tones[c] || 'muted', harnessIds), 'muted');
});

test('connectorProblemRoute routes private harness alerts to settings/models and scene alerts to scene/<id>', () => {
  const harnessIds = new Set(['antigravity', 'claude']);
  assert.equal(
    connectorProblemRoute({ id: 'private', kind: 'private' }, 'claude', harnessIds),
    'settings/models',
  );
  assert.equal(
    connectorProblemRoute({ id: 'private', kind: 'private' }, 'custom-ext', harnessIds),
    'scene/private',
  );
  assert.equal(
    connectorProblemRoute({ id: 'iflink', kind: 'company' }, 'feishu', harnessIds),
    'scene/iflink',
  );
});
