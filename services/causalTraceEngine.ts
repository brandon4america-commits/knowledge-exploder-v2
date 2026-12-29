/**
 * Knowledge Exploder - Epistemic Shortest-Path & Causal Trace Engine (v3.0)
 * Uses a Binary Min-Heap Dijkstra O((V + E) log V) with enforced maxHops limit,
 * safe conductivity/NaN guards, self-loop/parallel-edge sanitization, and photon trails.
 */

import { GraphNode, GraphLink, CausalPathStep, CausalPathTrace } from '../types';
import { sanitizeGraphTopology, finiteOr, safeDiv, MIN_CONDUCTIVITY } from './graphGuards';

export type EpistemicPredicate = 'IsA' | 'Enables' | 'DependsOn' | 'Implements' | 'Secures' | string;

export interface PredicateStyle {
  predicate: string;
  color: string;
  glowColor: string;
  weight: number; // Lower weight = higher conductivity in Dijkstra
  symbol: string;
  resonanceFactor: number;
}

export const EPISTEMIC_PREDICATES: Record<string, PredicateStyle> = {
  IsA: { predicate: 'IsA', color: '#00f0ff', glowColor: 'rgba(0, 240, 255, 0.85)', weight: 1.0, symbol: '≡', resonanceFactor: 1.2 },
  Enables: { predicate: 'Enables', color: '#10b981', glowColor: 'rgba(16, 185, 129, 0.85)', weight: 1.1, symbol: '⚡', resonanceFactor: 1.35 },
  DependsOn: { predicate: 'DependsOn', color: '#f59e0b', glowColor: 'rgba(245, 158, 11, 0.85)', weight: 1.2, symbol: '⤑', resonanceFactor: 1.1 },
  Implements: { predicate: 'Implements', color: '#a855f7', glowColor: 'rgba(168, 85, 247, 0.85)', weight: 1.15, symbol: '⚙', resonanceFactor: 1.3 },
  Secures: { predicate: 'Secures', color: '#eab308', glowColor: 'rgba(234, 179, 8, 0.85)', weight: 1.25, symbol: '🛡', resonanceFactor: 1.25 },
  PartOf: { predicate: 'PartOf', color: '#06b6d4', glowColor: 'rgba(6, 182, 212, 0.8)', weight: 1.3, symbol: '⊂', resonanceFactor: 1.05 },
  Uses: { predicate: 'Uses', color: '#3b82f6', glowColor: 'rgba(59, 130, 246, 0.8)', weight: 1.3, symbol: '→', resonanceFactor: 1.0 },
  Influences: { predicate: 'Influences', color: '#ec4899', glowColor: 'rgba(236, 72, 153, 0.8)', weight: 1.4, symbol: '≋', resonanceFactor: 1.15 }
};

export const DEFAULT_PREDICATE_STYLE: PredicateStyle = {
  predicate: 'Connects',
  color: '#38bdf8',
  glowColor: 'rgba(56, 189, 248, 0.75)',
  weight: 1.5,
  symbol: '─',
  resonanceFactor: 1.0
};

export function getPredicateStyle(predicate?: string): PredicateStyle {
  if (!predicate) return DEFAULT_PREDICATE_STYLE;
  return EPISTEMIC_PREDICATES[predicate] || DEFAULT_PREDICATE_STYLE;
}

export interface PhotonParticle {
  id: string;
  x: number;
  y: number;
  radius: number;
  color: string;
  glowColor: string;
  opacity: number;
  trailLength: number;
  progress: number;
}

export interface PathfindingOptions {
  bidirectional?: boolean;
  predicateFilter?: string[];
  maxHops?: number;
}

/**
 * Compact Binary Min-Heap for O((V + E) log V) Dijkstra shortest path queries.
 */
class MinHeap<T> {
  private data: Array<{ key: number; value: T }> = [];

  public get size(): number {
    return this.data.length;
  }

  public push(key: number, value: T): void {
    this.data.push({ key, value });
    this.siftUp(this.data.length - 1);
  }

  public pop(): { key: number; value: T } | undefined {
    if (this.data.length === 0) return undefined;
    const top = this.data[0];
    const last = this.data.pop()!;
    if (this.data.length > 0) {
      this.data[0] = last;
      this.siftDown(0);
    }
    return top;
  }

  private siftUp(idx: number): void {
    let i = idx;
    while (i > 0) {
      const parent = (i - 1) >> 1;
      if (this.data[i].key >= this.data[parent].key) break;
      const tmp = this.data[i];
      this.data[i] = this.data[parent];
      this.data[parent] = tmp;
      i = parent;
    }
  }

  private siftDown(idx: number): void {
    let i = idx;
    const len = this.data.length;
    while (true) {
      const left = (i << 1) + 1;
      const right = left + 1;
      let smallest = i;
      if (left < len && this.data[left].key < this.data[smallest].key) smallest = left;
      if (right < len && this.data[right].key < this.data[smallest].key) smallest = right;
      if (smallest === i) break;
      const tmp = this.data[i];
      this.data[i] = this.data[smallest];
      this.data[smallest] = tmp;
      i = smallest;
    }
  }
}

/**
 * Computes the epistemic shortest path using Binary Min-Heap Dijkstra with enforced maxHops.
 * Returns null if disconnected or exceeding maxHops (never fabricates a fake bridge edge).
 */
export function findEpistemicShortestPath(
  rawNodes: GraphNode[],
  rawLinks: GraphLink[],
  sourceNodeId: string,
  targetNodeId: string,
  options: PathfindingOptions = {}
): CausalPathTrace | null {
  if (!sourceNodeId || !targetNodeId || sourceNodeId === targetNodeId) return null;

  const { bidirectional = true, predicateFilter, maxHops = 16 } = options;
  const safeMaxHops = Math.max(1, Math.floor(finiteOr(maxHops, 16)));
  const { nodes, links } = sanitizeGraphTopology(rawNodes, rawLinks, !bidirectional);

  const nodeMap = new Map<string, GraphNode>(nodes.map(n => [n.id, n]));
  if (!nodeMap.has(sourceNodeId) || !nodeMap.has(targetNodeId)) return null;

  const filterSet = predicateFilter && predicateFilter.length > 0 ? new Set(predicateFilter) : null;

  interface AdjacencyEdge {
    neighborId: string;
    relationship: string;
    weight: number;
  }
  const adj = new Map<string, AdjacencyEdge[]>();

  for (const l of links) {
    const s = typeof l.source === 'string' ? l.source : l.source.id;
    const t = typeof l.target === 'string' ? l.target : l.target.id;
    if (!s || !t || s === t || !nodeMap.has(s) || !nodeMap.has(t)) continue;

    const rel = l.relationship || 'IsA';
    if (filterSet && !filterSet.has(rel)) continue;

    const style = getPredicateStyle(rel);
    const tNode = nodeMap.get(t);
    const cond = Math.max(MIN_CONDUCTIVITY, finiteOr(l.conductivity ?? l.strength, 0.7));
    const denom = Math.max(0.2, finiteOr(tNode?.strength, 1.0) * cond);
    const cost = Math.max(0.01, safeDiv(style.weight, denom, 10));

    if (!adj.has(s)) adj.set(s, []);
    adj.get(s)!.push({ neighborId: t, relationship: rel, weight: cost });

    if (bidirectional) {
      if (!adj.has(t)) adj.set(t, []);
      adj.get(t)!.push({ neighborId: s, relationship: rel, weight: cost * 1.05 });
    }
  }

  // Binary Min-Heap Dijkstra with enforced hop cap
  const dist = new Map<string, number>();
  const hops = new Map<string, number>();
  const parent = new Map<string, { prevId: string; rel: string; weight: number }>();
  const visited = new Set<string>();

  const heap = new MinHeap<string>();
  heap.push(0, sourceNodeId);
  dist.set(sourceNodeId, 0);
  hops.set(sourceNodeId, 0);

  let found = false;

  while (heap.size > 0) {
    const top = heap.pop()!;
    const curr = top.value;
    const currD = top.key;

    if (visited.has(curr)) continue;
    visited.add(curr);

    if (curr === targetNodeId) {
      found = true;
      break;
    }

    const currHops = hops.get(curr) ?? 0;
    if (currHops >= safeMaxHops) continue;

    const edges = adj.get(curr);
    if (!edges) continue;

    for (const e of edges) {
      if (visited.has(e.neighborId)) continue;
      const nextD = currD + e.weight;
      if (!Number.isFinite(nextD)) continue;

      const existingD = dist.get(e.neighborId) ?? Infinity;
      if (nextD < existingD) {
        dist.set(e.neighborId, nextD);
        hops.set(e.neighborId, currHops + 1);
        parent.set(e.neighborId, { prevId: curr, rel: e.relationship, weight: e.weight });
        heap.push(nextD, e.neighborId);
      }
    }
  }

  if (!found) return null;

  const chain: Array<{ id: string; relToNext?: string }> = [];
  let curr = targetNodeId;
  let nextRel: string | undefined = undefined;
  let guard = 0;

  while (curr && guard <= safeMaxHops + 1) {
    guard++;
    chain.unshift({ id: curr, relToNext: nextRel });
    const p = parent.get(curr);
    if (!p) break;
    nextRel = p.rel;
    curr = p.prevId;
  }

  const steps: CausalPathStep[] = chain.map(item => {
    const n = nodeMap.get(item.id);
    return {
      nodeId: item.id,
      nodeLabel: n?.label || item.id,
      relationshipToNext: item.relToNext
    };
  });

  let totalResonanceAcc = 0;
  for (const st of steps) {
    const n = nodeMap.get(st.nodeId);
    const baseStrength = finiteOr(n?.strength, 0.85);
    const relStyle = getPredicateStyle(st.relationshipToNext);
    totalResonanceAcc += baseStrength * relStyle.resonanceFactor;
  }
  const avgResonance = safeDiv(totalResonanceAcc, Math.max(1, steps.length), 0);

  return {
    fromNodeId: sourceNodeId,
    toNodeId: targetNodeId,
    steps,
    totalResonance: Number((Math.min(1.0, Math.max(0, avgResonance)) * 100).toFixed(1))
  };
}

/**
 * Finds top epistemic causal pathways originating from an active node.
 */
export function discoverSignificantCausalPaths(
  nodes: GraphNode[],
  links: GraphLink[],
  rootNodeId: string,
  limit = 4
): CausalPathTrace[] {
  if (!rootNodeId || nodes.length < 2) return [];

  const candidateTargets = nodes
    .filter(n => n.id !== rootNodeId && !n.isGhost && !n.isMacroContinent)
    .sort((a, b) => finiteOr(b.strength, 0) - finiteOr(a.strength, 0))
    .slice(0, 10);

  const traces: CausalPathTrace[] = [];

  for (const tgt of candidateTargets) {
    const trace = findEpistemicShortestPath(nodes, links, rootNodeId, tgt.id);
    if (trace && trace.steps.length > 1) {
      traces.push(trace);
    }
    if (traces.length >= limit) break;
  }

  return traces.sort((a, b) => b.totalResonance - a.totalResonance);
}

/**
 * Generates animated photon pulse particle positions along a sequence of node coordinates.
 */
export function calculatePhotonPulses(
  pathCoords: Array<{ x: number; y: number; relToNext?: string }>,
  timeSeconds: number,
  pulseCount = 3
): PhotonParticle[] {
  if (pathCoords.length < 2) return [];

  const particles: PhotonParticle[] = [];
  const segmentLengths: number[] = [];
  let totalLength = 0;

  for (let i = 0; i < pathCoords.length - 1; i++) {
    const p1 = pathCoords[i];
    const p2 = pathCoords[i + 1];
    const len = Math.hypot(finiteOr(p2.x, 0) - finiteOr(p1.x, 0), finiteOr(p2.y, 0) - finiteOr(p1.y, 0));
    segmentLengths.push(len);
    totalLength += len;
  }

  if (totalLength < 1e-6) return [];
  const speed = 0.42;

  for (let pIdx = 0; pIdx < pulseCount; pIdx++) {
    const offset = pIdx / Math.max(1, pulseCount);
    const progress = (timeSeconds * speed + offset) % 1.0;
    const targetDist = progress * totalLength;

    let accumulated = 0;
    let segIdx = 0;
    for (let i = 0; i < segmentLengths.length; i++) {
      if (accumulated + segmentLengths[i] >= targetDist) {
        segIdx = i;
        break;
      }
      accumulated += segmentLengths[i];
    }

    const segLen = Math.max(1e-6, segmentLengths[segIdx] || 1);
    const segT = (targetDist - accumulated) / segLen;
    const p1 = pathCoords[segIdx];
    const p2 = pathCoords[segIdx + 1];
    const style = getPredicateStyle(p1.relToNext);

    particles.push({
      id: `photon-${pIdx}`,
      x: p1.x + (p2.x - p1.x) * segT,
      y: p1.y + (p2.y - p1.y) * segT,
      radius: 4.5 + Math.sin(timeSeconds * 8 + pIdx) * 1.5,
      color: style.color,
      glowColor: style.glowColor,
      opacity: 0.85 + Math.sin(timeSeconds * 6 + pIdx) * 0.15,
      trailLength: 24,
      progress
    });
  }

  return particles;
}
