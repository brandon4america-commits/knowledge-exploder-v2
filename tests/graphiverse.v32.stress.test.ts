import test from 'node:test';
import assert from 'node:assert/strict';
import { sanitizeGraphTopology } from '../services/graphGuards.ts';
import { SpatialQuadtree, cullCollidingLabels, LabelBox } from '../services/spatialIndex.ts';
import { PHYSICS_STRIDE, stepBarnesHutPhysics } from '../services/barnesHutSolver.ts';
import { ProvenanceLedger, computePredicateDelta } from '../services/provenanceLedger.ts';
import { crdtBus } from '../services/crdtBus.ts';
import {
  CitationVerificationCache,
  createDebateSession,
  executeParallelBoundedDebateRound
} from '../services/boundedDebateEngine.ts';
import { resolveRendererMode } from '../services/rendererController.ts';
import type { GraphData, GraphNode, GraphLink, WhiteboardElement } from '../types.ts';

function generateDenseGraph(nodeCount: number, edgeCount: number): GraphData {
  const nodes: GraphNode[] = [];
  for (let i = 0; i < nodeCount; i++) {
    const angle = i * 2.399963229728653;
    const radius = Math.sqrt(i + 1) * 18;
    nodes.push({
      id: `n-${i}`,
      label: `Concept ${i}`,
      group: i % 6,
      description: `Stress node ${i}`,
      depth: i % 4,
      strength: 0.4 + (i % 6) * 0.1,
      x: Math.cos(angle) * radius,
      y: Math.sin(angle) * radius
    });
  }
  const links: GraphLink[] = [];
  for (let i = 0; i < edgeCount; i++) {
    const s = i % nodeCount;
    const hop = i < nodeCount ? 1 : 13;
    const t = (s + hop) % nodeCount;
    if (s !== t) {
      links.push({
        source: `n-${s}`,
        target: `n-${t}`,
        relationship: 'Influences',
        strength: 0.65,
        conductivity: 0.7
      });
    }
  }
  return { nodes, links };
}

test('High-density stress test (3,000 nodes / 6,000 edges): sanitize, Quadtree, LOD culling, Barnes-Hut finite stability', () => {
  const raw = generateDenseGraph(3000, 6000);
  const clean = sanitizeGraphTopology(raw.nodes, raw.links, false);
  assert.equal(clean.nodes.length, 3000);
  assert.ok(clean.links.length > 5000);

  // Quadtree rebuild + O(log N) lookup
  const qt = new SpatialQuadtree();
  const points = clean.nodes.map((n, index) => ({
    id: n.id,
    index,
    x: n.x || 0,
    y: n.y || 0,
    radius: 6
  }));
  const tRebuild0 = performance.now();
  qt.rebuild(points);
  const rebuildMs = performance.now() - tRebuild0;
  assert.ok(rebuildMs < 500, `Quadtree rebuild too slow: ${rebuildMs.toFixed(1)}ms`);

  const tQuery0 = performance.now();
  let hits = 0;
  for (let i = 0; i < 200; i++) {
    const p = points[i * 10];
    if (qt.findNearest(p.x + 1, p.y - 1, 20)) hits++;
  }
  const queryMs = performance.now() - tQuery0;
  assert.equal(hits, 200);
  assert.ok(queryMs < 150, `200 nearest lookups too slow: ${queryMs.toFixed(1)}ms`);

  // Label collision culling keeps crisp cap without overlap explosion
  const boxes: LabelBox[] = clean.nodes.slice(0, 600).map((n, i) => ({
    id: n.label,
    x: n.x || 0,
    y: n.y || 0,
    w: 72,
    h: 16,
    priority: n.strength + (i === 0 ? 10 : 0)
  }));
  const visible = cullCollidingLabels(boxes, 120);
  assert.ok(visible.length > 0 && visible.length <= 120);
  assert.equal(visible[0].id, 'Concept 0'); // Highest priority always wins

  // Barnes-Hut single tick on 3,000 nodes remains strictly finite
  const positions = new Float32Array(clean.nodes.length * PHYSICS_STRIDE);
  const linkIndices = new Int32Array(clean.links.length * 2);
  const linkParams = new Float32Array(clean.links.length * 2);
  const idToIdx = new Map(clean.nodes.map((n, idx) => [n.id, idx]));

  clean.nodes.forEach((n, idx) => {
    const off = idx * PHYSICS_STRIDE;
    positions[off] = n.x || 0;
    positions[off + 1] = n.y || 0;
    positions[off + 4] = NaN;
    positions[off + 5] = NaN;
    positions[off + 6] = n.strength;
  });
  clean.links.forEach((l, idx) => {
    linkIndices[idx * 2] = idToIdx.get(String(l.source)) ?? -1;
    linkIndices[idx * 2 + 1] = idToIdx.get(String(l.target)) ?? -1;
    linkParams[idx * 2] = 100;
    linkParams[idx * 2 + 1] = 0.5;
  });

  const stepRes = stepBarnesHutPhysics({
    positions,
    nodeCount: clean.nodes.length,
    linkIndices,
    linkParams,
    linkCount: clean.links.length,
    width: 1600,
    height: 1000
  });
  assert.equal(stepRes.finiteGuardPassed, true);
  assert.ok(Number.isFinite(positions[0]) && Number.isFinite(positions[1]));
});

test('ProvenanceLedger deterministic compaction & quota-aware eviction preserve full hash chain integrity', async () => {
  const ledger = new ProvenanceLedger();
  const baseGraph = generateDenseGraph(18, 24);

  for (let rev = 1; rev <= 22; rev++) {
    const nextGraph: GraphData = {
      nodes: [...baseGraph.nodes, { id: `extra-${rev}`, label: `E${rev}`, group: 2, description: 'd', depth: 1, strength: 0.7 }],
      links: baseGraph.links
    };
    await ledger.appendRevision({
      graphRevisionId: rev,
      mutationKind: rev % 4 === 0 ? 'COUNTERFACTUAL_DO' : 'SYNTHESIS',
      summary: `Revision ${rev}`,
      actor: 'stress-test',
      citedNodeIds: ['n-0'],
      predicateDeltas: computePredicateDelta(baseGraph, nextGraph),
      snapshot: nextGraph,
      forceAlgorithm: 'FNV1A-64',
      timestamp: 1000 + rev
    });
  }

  const compactRes = ledger.compactLedger(5);
  assert.ok(compactRes.evicted > 0, 'Expected intermediate checkpoints to be compacted');

  const afterCompact = await ledger.verifyIntegrity();
  assert.equal(afterCompact.valid, true);
  assert.equal(afterCompact.checkedCount, 22);

  // Enforce tight quota to trigger oldest-first checkpoint eviction
  const beforeBytes = ledger.getEstimatedBytes();
  const quotaRes = ledger.enforceStorageQuota(Math.floor(beforeBytes * 0.6));
  assert.ok(quotaRes.evicted >= 0);

  const afterQuota = await ledger.verifyIntegrity();
  assert.equal(afterQuota.valid, true, 'Hash chain must remain 100% valid after quota eviction');
  const metrics = ledger.getPersistenceMetrics();
  assert.equal(metrics.activeHashAlgorithm, 'FNV1A-64');
  assert.ok(metrics.compactedCount >= 1);
});

test('CRDT cross-session LWW merge & tombstone pruning converge cleanly', () => {
  const elA: WhiteboardElement = {
    id: 'wb-stress-1',
    title: 'Session A',
    subtitle: 'First edit',
    type: 'STICKY_NOTE',
    x: 10,
    y: 20,
    color: '#38bdf8',
    author: 'PEER_A'
  };
  crdtBus.setElement('whiteboardElements', elA, 'PEER_A');
  const exported = crdtBus.exportSerializedState();

  // Remote peer sends a higher-Lamport update for wb-stress-1
  const higherLamport = exported.lamport + 25;
  crdtBus.mergeSerializedState({
    ...exported,
    peerId: 'PEER_B',
    lamport: higherLamport,
    whiteboardElements: {
      adds: [
        {
          id: 'wb-stress-1',
          item: { ...elA, title: 'Session B Wins', author: 'PEER_B' },
          lamport: higherLamport,
          timestamp: Date.now() + 50,
          peerId: 'PEER_B'
        }
      ],
      removes: []
    }
  });

  const merged = crdtBus.getElement<WhiteboardElement>('whiteboardElements', 'wb-stress-1');
  assert.equal(merged?.title, 'Session B Wins');
  assert.ok(crdtBus.getLamport() >= higherLamport);

  // Remove 80 transient elements then prune tombstones down to maxKeepPerStore=10
  for (let i = 0; i < 80; i++) {
    const id = `wb-temp-${i}`;
    crdtBus.setElement('whiteboardElements', { ...elA, id, title: id }, 'PEER_A');
    crdtBus.removeElement('whiteboardElements', id, 'PEER_A');
  }
  const pruned = crdtBus.pruneTombstones(1000 * 60 * 60 * 24, 10);
  assert.ok(pruned >= 70, `Expected at least 70 tombstones pruned, got ${pruned}`);
  crdtBus.removeElement('whiteboardElements', 'wb-stress-1', 'TEST_CLEANUP');
});

test('Parallel bounded debate streams partial consensus and reuses revision-scoped citation cache', async () => {
  const graph = generateDenseGraph(10, 18);
  const cache = new CitationVerificationCache();
  const validSet = new Set(graph.nodes.map(n => n.id));

  // Verify cache hit + invalidation on revision bump
  const first = cache.verify(1, ['n-0', 'n-1', 'fake-x'], validSet);
  assert.equal(first.cached, false);
  assert.deepEqual(first.validIds, ['n-0', 'n-1']);
  assert.deepEqual(first.rejectedIds, ['fake-x']);

  const second = cache.verify(1, ['n-1', 'n-0', 'fake-x'], validSet);
  assert.equal(second.cached, true);
  assert.equal(cache.getStats().hits, 1);

  const afterBump = cache.verify(2, ['n-0', 'n-1'], validSet);
  assert.equal(afterBump.cached, false);
  assert.equal(cache.getStats().revisionId, 2);

  // Parallel persona execution with streaming callbacks
  const session = createDebateSession('Stress Debate', 2, { maxRounds: 4, convergenceEpsilon: 0.02 });
  const streamCounts: number[] = [];
  const next = await executeParallelBoundedDebateRound(session, graph, 2, 'n-0', {
    cache,
    personaFetcher: async role => {
      await new Promise(r => setTimeout(r, role === 'RESEARCHER' ? 5 : role === 'BUILDER' ? 12 : 8));
      return {
        personaName: `${role}_FAST`,
        personaRole: role,
        stance: role === 'SKEPTIC' ? 'CHALLENGE' : 'SYNTHESIZE',
        claimText: `Parallel claim from ${role}`,
        confidence: 0.82,
        citedNodeIds: ['n-0', 'n-1']
      };
    },
    onPartialUpdate: p => {
      streamCounts.push(p.completed);
    }
  });

  assert.deepEqual(streamCounts, [1, 2, 3]);
  assert.equal(next.rounds.length, 1);
  assert.equal(next.rounds[0].claims.length, 3);
  assert.ok(cache.getStats().hits >= 2, 'Expected parallel personas sharing citations to hit cache');
});

test('Adaptive renderer hysteresis switching prevents boundary oscillation and honors manual overrides', () => {
  // Below promote threshold stays SVG
  assert.equal(resolveRendererMode(120, 200, 'SVG', 'AUTO').backend, 'SVG');

  // At/above 250 nodes promotes to Canvas 2D
  const promoteNodes = resolveRendererMode(250, 100, 'SVG', 'AUTO');
  assert.equal(promoteNodes.backend, 'CANVAS_2D');
  assert.equal(promoteNodes.switched, true);

  // At/above 600 edges promotes to Canvas 2D even with few nodes
  assert.equal(resolveRendererMode(100, 600, 'SVG', 'AUTO').backend, 'CANVAS_2D');

  // Inside hysteresis deadband (220N / 520E) holds Canvas 2D instead of flickering
  const hold = resolveRendererMode(220, 520, 'CANVAS_2D', 'AUTO');
  assert.equal(hold.backend, 'CANVAS_2D');
  assert.equal(hold.switched, false);

  // Only below BOTH 200N and 480E demotes back to SVG
  const demote = resolveRendererMode(180, 400, 'CANVAS_2D', 'AUTO');
  assert.equal(demote.backend, 'SVG');
  assert.equal(demote.switched, true);

  // Manual overrides always win
  assert.equal(resolveRendererMode(4000, 8000, 'CANVAS_2D', 'SVG').backend, 'SVG');
  assert.equal(resolveRendererMode(10, 12, 'SVG', 'CANVAS_2D').backend, 'CANVAS_2D');
});
