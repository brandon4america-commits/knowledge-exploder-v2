import test from 'node:test';
import assert from 'node:assert/strict';
import {
  ProvenanceLedger,
  verifyLedgerChain,
  computePredicateDelta,
  fnv1aHex64,
  canonicalize
} from '../services/provenanceLedger.ts';
import { sanitizeGraphTopology } from '../services/graphGuards.ts';
import { PHYSICS_STRIDE, stepBarnesHutPhysics } from '../services/barnesHutSolver.ts';
import { homologyAuditor } from '../services/homologyEngine.ts';
import { findEpistemicShortestPath } from '../services/causalTraceEngine.ts';
import {
  runCounterfactualSandbox,
  attachHypotheticalSuggestions
} from '../services/counterfactualEngine.ts';
import {
  createDebateSession,
  applyDebateRoundResult
} from '../services/boundedDebateEngine.ts';
import { SpatialQuadtree, cullCollidingLabels } from '../services/spatialIndex.ts';
import type { GraphData, GraphNode, GraphLink } from '../types.ts';

function makeNode(id: string, label: string, strength = 0.8, extra: Partial<GraphNode> = {}): GraphNode {
  return { id, label, group: 1, description: `Desc ${label}`, depth: 0, strength, ...extra };
}

function makeGraph(): GraphData {
  return {
    nodes: [
      makeNode('n1', 'Alpha', 0.9),
      makeNode('n2', 'Beta', 0.7),
      makeNode('n3', 'Gamma', 0.6)
    ],
    links: [
      { source: 'n1', target: 'n2', relationship: 'Enables', strength: 0.8, conductivity: 0.8 },
      { source: 'n2', target: 'n3', relationship: 'Influences', strength: 0.7, conductivity: 0.7 },
      { source: 'n3', target: 'n1', relationship: 'Feedback', strength: 0.6, conductivity: 0.6 }
    ]
  };
}

test('ProvenanceLedger maintains hash continuity and detects tampering', async () => {
  const ledger = new ProvenanceLedger();
  const g1 = makeGraph();
  const g2: GraphData = {
    nodes: [...g1.nodes, makeNode('n4', 'Delta', 0.85)],
    links: [...g1.links, { source: 'n1', target: 'n4', relationship: 'Enables', strength: 0.75 }]
  };

  await ledger.appendRevision({
    graphRevisionId: 1,
    mutationKind: 'INIT_BASELINE',
    summary: 'Seed baseline',
    actor: 'test',
    citedNodeIds: ['n1'],
    predicateDeltas: computePredicateDelta({ nodes: [], links: [] }, g1),
    snapshot: g1,
    forceAlgorithm: 'FNV1A-64',
    timestamp: 1000
  });
  await ledger.appendRevision({
    graphRevisionId: 2,
    mutationKind: 'SYNTHESIS',
    summary: 'Add Delta',
    actor: 'test',
    citedNodeIds: ['n1', 'n4'],
    predicateDeltas: computePredicateDelta(g1, g2),
    snapshot: g2,
    forceAlgorithm: 'FNV1A-64',
    timestamp: 2000
  });

  const okCheck = await ledger.verifyIntegrity();
  assert.equal(okCheck.valid, true);
  assert.equal(okCheck.checkedCount, 2);

  // Tamper with revision #2 summary and verify chain catches it
  const tampered = ledger.getEntries().map(e =>
    e.graphRevisionId === 2 ? { ...e, summary: 'FORGED SUMMARY' } : { ...e }
  );
  const badCheck = await verifyLedgerChain(tampered);
  assert.equal(badCheck.valid, false);
  assert.equal(badCheck.brokenAtRevisionId, 2);
});

test('Replay bundle export/import is deterministic and rejects corrupted payloads', async () => {
  const ledgerA = new ProvenanceLedger();
  const g1 = makeGraph();

  await ledgerA.appendRevision({
    graphRevisionId: 1,
    mutationKind: 'INIT_BASELINE',
    summary: 'Baseline',
    actor: 'test',
    citedNodeIds: ['n1'],
    predicateDeltas: computePredicateDelta({ nodes: [], links: [] }, g1),
    snapshot: g1,
    timestamp: 123456
  });

  const bundle = ledgerA.exportReplayBundle('Determinism Test', g1);
  assert.equal(canonicalize({ b: 1, a: 2 }), canonicalize({ a: 2, b: 1 }));
  assert.equal(fnv1aHex64('graphiverse'), fnv1aHex64('graphiverse'));

  const ledgerB = new ProvenanceLedger();
  const importOk = await ledgerB.importReplayBundle(bundle);
  assert.equal(importOk.ok, true);
  assert.equal(ledgerB.getLatestHash(), ledgerA.getLatestHash());

  // Wrong version rejected
  const wrongVer = await ledgerB.importReplayBundle({ ...bundle, bundleVersion: '2.0' });
  assert.equal(wrongVer.ok, false);

  // Mismatched expectedFinalHash rejected
  const wrongHash = await ledgerB.importReplayBundle({
    ...bundle,
    expectedFinalHash: 'deadbeef'.repeat(8)
  });
  assert.equal(wrongHash.ok, false);

  // Malformed entry rejected
  const badEntry = await ledgerB.importReplayBundle({
    ...bundle,
    ledgerEntries: [{ broken: true }]
  });
  assert.equal(badEntry.ok, false);
});

test('Topological and numerical guards sanitize degenerate graphs without NaN', () => {
  const dirtyNodes: GraphNode[] = [
    makeNode('a', 'A', Number.NaN, { x: Number.POSITIVE_INFINITY, y: 10 }),
    makeNode('a', 'A dup', 0.5),
    makeNode('b', 'B', 0),
    makeNode('iso', 'Isolated', 0.5)
  ];
  const dirtyLinks: GraphLink[] = [
    { source: 'a', target: 'a', relationship: 'Self', strength: 0.9, conductivity: 0.9 },
    { source: 'a', target: 'ghost', relationship: 'Dangling', strength: 0.9 },
    { source: 'a', target: 'b', relationship: 'E1', strength: 0, conductivity: Number.NaN },
    { source: 'a', target: 'b', relationship: 'E2', strength: 0.6, conductivity: 0.6 }
  ];

  const clean = sanitizeGraphTopology(dirtyNodes, dirtyLinks, false);
  assert.equal(clean.nodes.length, 3);
  assert.equal(clean.selfLoopsRemoved, 1);
  assert.equal(clean.danglingEdgesDropped, 1);
  assert.equal(clean.parallelEdgesMerged, 1);
  assert.ok(clean.nonFiniteClamped >= 1);

  // Physics step handles NaN/zero-mass/isolated nodes cleanly
  const positions = new Float32Array(clean.nodes.length * PHYSICS_STRIDE);
  positions[0] = Number.NaN;
  positions[6] = 0; // zero mass
  const stepRes = stepBarnesHutPhysics({
    positions,
    nodeCount: clean.nodes.length,
    linkIndices: new Int32Array([0, 1]),
    linkParams: new Float32Array([120, 0.5]),
    linkCount: 1,
    width: 800,
    height: 600
  });
  assert.equal(stepRes.finiteGuardPassed, false);
  assert.ok(stepRes.sanitizedCount >= 1);
  for (let i = 0; i < positions.length; i++) {
    const isPinnedSlot = i % PHYSICS_STRIDE === 4 || i % PHYSICS_STRIDE === 5;
    if (!isPinnedSlot) assert.ok(Number.isFinite(positions[i]), `Slot ${i} must be finite`);
  }
  // Subsequent clean tick passes finite guard without sanitization
  const cleanTick = stepBarnesHutPhysics({
    positions,
    nodeCount: clean.nodes.length,
    linkIndices: new Int32Array([0, 1]),
    linkParams: new Float32Array([120, 0.5]),
    linkCount: 1,
    width: 800,
    height: 600
  });
  assert.equal(cleanTick.finiteGuardPassed, true);

  // Disconnected shortest path returns null (no fabricated bridge)
  const missingPath = findEpistemicShortestPath(clean.nodes, clean.links, 'a', 'iso');
  assert.equal(missingPath, null);
});

test('HomologyAuditor computes exact Betti numbers for solid tetrahedron K4 (no phantom beta2)', () => {
  const nodes = ['v0', 'v1', 'v2', 'v3'].map(id => makeNode(id, id));
  const links: GraphLink[] = [];
  for (let i = 0; i < 4; i++) {
    for (let j = i + 1; j < 4; j++) {
      links.push({ source: nodes[i].id, target: nodes[j].id, relationship: 'Links', strength: 1 });
    }
  }
  const sig = homologyAuditor.audit(nodes, links);
  assert.equal(sig.beta0Components, 1);
  assert.equal(sig.beta1Cycles, 0);
  assert.equal(sig.beta2Voids, 0);
  assert.equal(sig.eulerCharacteristic, 1);
  assert.equal(sig.simplexCounts.s3, 1);
});

test('Counterfactual do(X) converges on cyclic graphs, clamps parents, preserves baseline, tags HYPOTHETICAL', () => {
  const baseline = makeGraph();
  const originalAlphaConf = baseline.nodes[0].confidence;

  const sandbox = runCounterfactualSandbox(
    baseline,
    1,
    [{ id: 'iv-1', type: 'CLAMP_VALUE', targetNodeId: 'n1', value: 0.2, label: 'do(Alpha=0.2)', createdAt: 100 }],
    { damping: 0.55, tolerance: 0.001, maxIterations: 60 }
  );

  assert.equal(baseline.nodes[0].confidence, originalAlphaConf); // Non-destructive baseline
  const alphaAfter = sandbox.sandboxGraph.nodes.find(n => n.id === 'n1')!;
  assert.equal(alphaAfter.confidence, 0.2); // Clamped against cycle parent n3
  assert.ok(sandbox.propagationMetrics.iterations <= 60);
  assert.ok(
    sandbox.propagationMetrics.terminationReason === 'CONVERGED' ||
      sandbox.propagationMetrics.terminationReason === 'MAX_ITERATIONS_CAP'
  );

  const withHyp = attachHypotheticalSuggestions(sandbox, [
    {
      id: 'hyp-1',
      label: 'Emergent Drift',
      description: 'Second-order effect',
      anchorNodeId: 'n2',
      relationship: 'Predicts',
      confidence: 0.55,
      epistemicStatus: 'HYPOTHETICAL'
    }
  ]);
  const hypNode = withHyp.sandboxGraph.nodes.find(n => n.id === 'hyp-1')!;
  assert.equal(hypNode.epistemicStatus, 'HYPOTHETICAL');
  assert.equal(hypNode.isGhost, true);
});

test('Bounded debate enforces convergence, maxRounds, oscillation halt, citation rejection, and stale revision guard', () => {
  const validIds = new Set(['n1', 'n2', 'n3']);
  const meta = { subgraphNodeCount: 3, subgraphEdgeCount: 3, estimatedTokens: 400, usedFallback: true };

  // 1. Hallucinated citation rejection + convergence
  let s = createDebateSession('Test', 1, { maxRounds: 5, convergenceEpsilon: 0.025 });
  s = applyDebateRoundResult(
    s,
    1,
    validIds,
    {
      claims: [
        {
          personaName: 'R1',
          personaRole: 'RESEARCHER',
          stance: 'PROPOSE',
          claimText: 'Grounded and fake citations',
          confidence: 0.8,
          citedNodeIds: ['n1', 'hallucinated-999']
        }
      ],
      roundSummary: 'r1',
      proposedConsensus: 0.7
    },
    meta
  );
  assert.equal(s.totalRejectedCitations, 1);
  assert.deepEqual(s.rounds[0].claims[0].citedNodeIds, ['n1']);

  s = applyDebateRoundResult(
    s,
    1,
    validIds,
    {
      claims: [
        {
          personaName: 'R1',
          personaRole: 'RESEARCHER',
          stance: 'SYNTHESIZE',
          claimText: 'Converged stance',
          confidence: 0.52,
          citedNodeIds: ['n1', 'n2']
        }
      ],
      roundSummary: 'r2'
    },
    meta
  );
  // r1 consensus = 0.8 * (0.5 + 0.5 * 0.5) * 0.78 = 0.468
  // r2 consensus = 0.52 * 1.0 * 0.9 = 0.468 -> Δconsensus = 0 < ε (0.025)
  assert.equal(s.terminationReason, 'CONVERGED');

  // 2. Oscillation detection on identical stance+citation signature
  let osc = createDebateSession('Osc', 1, { maxRounds: 5, convergenceEpsilon: 0.001 });
  const repeatPayload = {
    claims: [
      {
        personaName: 'R1',
        personaRole: 'RESEARCHER',
        stance: 'CHALLENGE',
        claimText: 'Repeat',
        confidence: 0.5,
        citedNodeIds: ['n1']
      }
    ],
    roundSummary: 'rep',
    proposedConsensus: 0.5
  };
  osc = applyDebateRoundResult(osc, 1, validIds, repeatPayload, meta);
  osc = applyDebateRoundResult(osc, 1, validIds, { ...repeatPayload, proposedConsensus: 0.65 }, meta);
  assert.equal(osc.terminationReason, 'OSCILLATION_HALTED');

  // 3. Stale revision blocked
  const stale = createDebateSession('Stale', 1);
  const blocked = applyDebateRoundResult(stale, 2, validIds, repeatPayload, meta);
  assert.equal(blocked.terminationReason, 'STALE_REVISION_BLOCKED');
  assert.equal(blocked.staleRevisionDetected, true);
});

test('SpatialQuadtree nearest lookup and label collision culling are deterministic', () => {
  const qt = new SpatialQuadtree();
  qt.rebuild([
    { id: 'p1', index: 0, x: 10, y: 10, radius: 6 },
    { id: 'p2', index: 1, x: 100, y: 100, radius: 6 },
    { id: 'p3', index: 2, x: -50, y: 40, radius: 6 }
  ]);
  const hit = qt.findNearest(12, 11, 20);
  assert.equal(hit?.id, 'p1');
  assert.equal(qt.findNearest(500, 500, 10), null);

  const visible = cullCollidingLabels([
    { id: 'hi', priority: 10, x: 10, y: 10, w: 60, h: 18 },
    { id: 'lo-overlap', priority: 1, x: 15, y: 12, w: 60, h: 18 },
    { id: 'far', priority: 2, x: 200, y: 200, w: 60, h: 18 }
  ]);
  assert.deepEqual(
    visible.map(v => v.id),
    ['hi', 'far']
  );
});
