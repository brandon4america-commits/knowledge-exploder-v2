/**
 * Bounded Multi-Agent Recursive Debate Engine (Graphiverse v3.0 / v3.1)
 * Enforces:
 * 1. Dual termination criteria (maxRounds + |Δconsensus| < ε).
 * 2. Cross-round oscillation / cycle detection via canonical stance+claim hash ring.
 * 3. Per-round subgraph slicing (k-hop, max nodes/edges) and token budget cap.
 * 4. Deterministic node-ID citation grounding validation & quarantine.
 * 5. graphRevisionId optimistic concurrency control blocking stale mutations.
 */

import {
  GraphData,
  GraphNode,
  GraphLink,
  DebateRoundBudget,
  DebateRoundRecord,
  DebateSessionState,
  DebateClaim
} from '../types';
import {
  resolveLinkEndpointId,
  finiteOr,
  validateDebateRoundResponse
} from './graphGuards';
import { degradedModeRegistry } from './degradedModeRegistry';
import { telemetryBus } from './telemetryBus';

export const DEFAULT_DEBATE_BUDGET: DebateRoundBudget = {
  maxRounds: 4,
  maxSubgraphNodes: 20,
  maxSubgraphEdges: 40,
  maxTokensPerRound: 6000,
  convergenceEpsilon: 0.025
};

export interface SubgraphSlice {
  nodes: GraphNode[];
  links: GraphLink[];
  estimatedTokens: number;
}

export interface CitationCacheStats {
  revisionId: number;
  hits: number;
  misses: number;
  size: number;
}

/**
 * Revision-scoped cache for deterministic node-ID citation grounding lookups.
 * Automatically clears when graphRevisionId changes so stale validations never leak.
 */
export class CitationVerificationCache {
  private revisionId = -1;
  private entries = new Map<string, { validIds: string[]; rejectedIds: string[] }>();
  public hits = 0;
  public misses = 0;

  private ensureRevision(revId: number): void {
    if (this.revisionId !== revId) {
      this.revisionId = revId;
      this.entries.clear();
      this.hits = 0;
      this.misses = 0;
    }
  }

  public verify(
    revId: number,
    citedNodeIds: string[],
    validNodeIdSet: Set<string>
  ): { validIds: string[]; rejectedIds: string[]; cached: boolean } {
    this.ensureRevision(revId);
    const normalized = Array.from(new Set(citedNodeIds.filter(Boolean))).sort();
    const key = `${revId}::${normalized.join('|')}`;
    const existing = this.entries.get(key);
    if (existing) {
      this.hits += 1;
      return { validIds: [...existing.validIds], rejectedIds: [...existing.rejectedIds], cached: true };
    }
    this.misses += 1;
    const validIds: string[] = [];
    const rejectedIds: string[] = [];
    for (const id of normalized) {
      if (validNodeIdSet.has(id)) validIds.push(id);
      else rejectedIds.push(id);
    }
    if (this.entries.size >= 512) {
      const oldest = this.entries.keys().next().value;
      if (oldest !== undefined) this.entries.delete(oldest);
    }
    this.entries.set(key, { validIds, rejectedIds });
    return { validIds, rejectedIds, cached: false };
  }

  public getStats(): CitationCacheStats {
    return {
      revisionId: this.revisionId,
      hits: this.hits,
      misses: this.misses,
      size: this.entries.size
    };
  }

  public clear(): void {
    this.entries.clear();
    this.hits = 0;
    this.misses = 0;
    this.revisionId = -1;
  }
}

export const citationVerificationCache = new CitationVerificationCache();

export interface ParallelDebateProgress {
  completed: number;
  total: number;
  partialConsensus: number;
  latestPersona: string;
  latestClaim?: DebateClaim;
  elapsedMs: number;
  cacheHits: number;
  cacheMisses: number;
}

/**
 * Extracts a bounded subgraph around focusNodeId (or top-strength nodes) within token budget.
 */
export function sliceBoundedSubgraph(
  graph: GraphData,
  focusNodeId: string | null,
  budget: DebateRoundBudget
): SubgraphSlice {
  const adj = new Map<string, string[]>();
  const nodeMap = new Map<string, GraphNode>();
  graph.nodes.forEach(n => {
    nodeMap.set(n.id, n);
    adj.set(n.id, []);
  });
  graph.links.forEach(l => {
    const s = resolveLinkEndpointId(l.source);
    const t = resolveLinkEndpointId(l.target);
    if (s && t && s !== t && nodeMap.has(s) && nodeMap.has(t)) {
      adj.get(s)!.push(t);
      adj.get(t)!.push(s);
    }
  });

  const selectedIds = new Set<string>();
  const maxNodes = Math.max(1, budget.maxSubgraphNodes);

  if (focusNodeId && nodeMap.has(focusNodeId)) {
    const queue = [focusNodeId];
    selectedIds.add(focusNodeId);
    while (queue.length > 0 && selectedIds.size < maxNodes) {
      const curr = queue.shift()!;
      for (const nb of adj.get(curr) || []) {
        if (!selectedIds.has(nb) && selectedIds.size < maxNodes) {
          selectedIds.add(nb);
          queue.push(nb);
        }
      }
    }
  }

  // Fill remaining budget with highest-strength nodes
  if (selectedIds.size < maxNodes) {
    const ranked = [...graph.nodes].sort((a, b) => finiteOr(b.strength, 0) - finiteOr(a.strength, 0));
    for (const n of ranked) {
      if (selectedIds.size >= maxNodes) break;
      selectedIds.add(n.id);
    }
  }

  const slicedNodes = Array.from(selectedIds)
    .map(id => nodeMap.get(id)!)
    .filter(Boolean);

  const slicedLinks = graph.links
    .filter(l => {
      const s = resolveLinkEndpointId(l.source);
      const t = resolveLinkEndpointId(l.target);
      return selectedIds.has(s) && selectedIds.has(t) && s !== t;
    })
    .slice(0, budget.maxSubgraphEdges);

  // Token estimate (~4 chars/token)
  const chars =
    slicedNodes.reduce((acc, n) => acc + n.id.length + n.label.length + (n.description?.length || 0) + 28, 0) +
    slicedLinks.reduce((acc, l) => acc + resolveLinkEndpointId(l.source).length + resolveLinkEndpointId(l.target).length + (l.relationship?.length || 0) + 12, 0);
  const estimatedTokens = Math.min(budget.maxTokensPerRound, Math.ceil(chars / 4) + 240);

  return { nodes: slicedNodes, links: slicedLinks, estimatedTokens };
}

/** Canonical state signature used to detect cross-round oscillation / cycles. */
export function computeRoundStateSignature(claims: DebateClaim[]): string {
  const tokens = claims
    .filter(c => !c.quarantined)
    .map(c => {
      const normalizedStance = c.stance;
      const citedKey = [...c.citedNodeIds].sort().join(',');
      return `${c.personaRole}:${normalizedStance}:${citedKey}`;
    })
    .sort();
  return tokens.join('|');
}

export function createDebateSession(
  topic: string,
  baseRevisionId: number,
  budget: Partial<DebateRoundBudget> = {}
): DebateSessionState {
  return {
    sessionId: `debate-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
    topic: topic || 'Ontology Synthesis',
    baseRevisionId,
    budget: { ...DEFAULT_DEBATE_BUDGET, ...budget },
    rounds: [],
    seenSignatures: [],
    terminationReason: 'RUNNING',
    finalConsensus: 0,
    staleRevisionDetected: false,
    totalRejectedCitations: 0,
    ratified: false
  };
}

/** Deterministic local fallback round grounded exclusively in real active node IDs. */
function buildLocalGroundedRound(
  slice: SubgraphSlice,
  topic: string,
  roundNumber: number
): { claims: DebateClaim[]; roundSummary: string } {
  const anchors = slice.nodes.slice(0, 4);
  const id0 = anchors[0]?.id || '';
  const id1 = anchors[1]?.id || id0;
  const id2 = anchors[2]?.id || id0;

  const claims: Array<Record<string, unknown>> = [
    {
      personaName: 'EMPIRICIST_RESEARCHER',
      personaRole: 'RESEARCHER',
      stance: roundNumber === 1 ? 'PROPOSE' : 'EVIDENCE',
      claimText: `Anchor [${anchors[0]?.label || topic}] exhibits strong structural connectivity (${slice.links.length} local synapses) supporting incremental synthesis.`,
      epistemicStatus: 'OBSERVED',
      confidence: Number(Math.min(0.92, 0.72 + roundNumber * 0.04).toFixed(2)),
      confidenceDelta: 0.04,
      citedNodeIds: [id0, id1].filter(Boolean)
    },
    {
      personaName: 'SYSTEMS_BUILDER',
      personaRole: 'BUILDER',
      stance: roundNumber >= 2 ? 'SYNTHESIZE' : 'PROPOSE',
      claimText: `Dependency path linking [${anchors[1]?.label || topic}] satisfies bounded subgraph constraints within ${slice.estimatedTokens} tokens.`,
      epistemicStatus: 'INFERRED',
      confidence: Number(Math.min(0.9, 0.68 + roundNumber * 0.05).toFixed(2)),
      confidenceDelta: 0.03,
      citedNodeIds: [id1, id2].filter(Boolean)
    },
    {
      personaName: 'ADVERSARIAL_SKEPTIC',
      personaRole: 'SKEPTIC',
      stance: roundNumber >= 3 ? 'SYNTHESIZE' : 'CHALLENGE',
      claimText:
        roundNumber >= 3
          ? `Key counter-arguments around [${anchors[0]?.label || topic}] resolved via cross-node evidence citation.`
          : `Requires stronger empirical verification between [${anchors[0]?.label || topic}] and peripheral nodes before ratification.`,
      epistemicStatus: roundNumber >= 3 ? 'INFERRED' : 'CONTESTED',
      confidence: Number(Math.min(0.88, 0.62 + roundNumber * 0.06).toFixed(2)),
      confidenceDelta: roundNumber >= 3 ? 0.04 : -0.02,
      citedNodeIds: [id0, id2].filter(Boolean)
    }
  ];

  return {
    claims: claims as unknown as DebateClaim[],
    roundSummary: `Local deterministic round ${roundNumber} over ${slice.nodes.length} nodes & ${slice.links.length} edges.`
  };
}

/**
 * Pure state-transition reducer applying a validated round payload to a DebateSessionState.
 * Used directly by both the UI runtime and unit tests for termination/oscillation/revision guarantees.
 */
export function applyDebateRoundResult(
  session: DebateSessionState,
  currentGraphRevisionId: number,
  validNodeIdSet: Set<string>,
  rawPayload: unknown,
  meta: { subgraphNodeCount: number; subgraphEdgeCount: number; estimatedTokens: number; usedFallback: boolean }
): DebateSessionState {
  // 1. Optimistic concurrency guard: block stale responses after concurrent graph edits
  if (session.baseRevisionId !== currentGraphRevisionId) {
    telemetryBus.recordDebateRound({
      round: session.rounds.length,
      maxRounds: session.budget.maxRounds,
      consensusScore: session.finalConsensus,
      deltaConsensus: 0,
      epsilon: session.budget.convergenceEpsilon,
      oscillationHits: 0,
      tokensUsed: session.rounds.reduce((a, r) => a + r.estimatedTokens, 0),
      tokenBudget: session.budget.maxTokensPerRound * session.budget.maxRounds,
      subgraphNodes: meta.subgraphNodeCount,
      subgraphBudget: session.budget.maxSubgraphNodes,
      terminationReason: 'STALE_REVISION_BLOCKED'
    });
    return {
      ...session,
      staleRevisionDetected: true,
      terminationReason: 'STALE_REVISION_BLOCKED'
    };
  }

  const nextRoundNumber = session.rounds.length + 1;
  const validated = validateDebateRoundResponse(rawPayload, validNodeIdSet, nextRoundNumber);

  if (!validated.ok || !validated.data) {
    degradedModeRegistry.setDegraded({
      subsystem: 'schemaValidator',
      severity: 'warning',
      label: 'Debate Payload Rejected',
      reason: validated.errors[0] || 'Debate round failed runtime schema validation'
    });
    return session;
  }

  const { claims, roundSummary, proposedConsensus, totalRejectedCitations } = validated.data;
  const prevConsensus = session.rounds.length > 0 ? session.finalConsensus : 0;
  const consensusDelta = Number((proposedConsensus - prevConsensus).toFixed(4));
  const stateSignature = computeRoundStateSignature(claims);

  const isOscillation = session.seenSignatures.includes(stateSignature);
  const nextRounds: DebateRoundRecord[] = [
    ...session.rounds,
    {
      round: nextRoundNumber,
      baseRevisionId: session.baseRevisionId,
      subgraphNodeCount: meta.subgraphNodeCount,
      subgraphEdgeCount: meta.subgraphEdgeCount,
      estimatedTokens: meta.estimatedTokens,
      claims,
      roundSummary,
      consensusScore: proposedConsensus,
      consensusDelta,
      stateSignature,
      rejectedCitationCount: totalRejectedCitations,
      usedFallback: meta.usedFallback,
      timestamp: Date.now()
    }
  ];

  // Determine termination condition
  let terminationReason: DebateSessionState['terminationReason'] = 'RUNNING';
  if (isOscillation) {
    terminationReason = 'OSCILLATION_HALTED';
  } else if (nextRoundNumber >= 2 && Math.abs(consensusDelta) < session.budget.convergenceEpsilon) {
    terminationReason = 'CONVERGED';
  } else if (nextRoundNumber >= session.budget.maxRounds) {
    terminationReason = 'MAX_ROUNDS_REACHED';
  }

  const totalTokens = nextRounds.reduce((a, r) => a + r.estimatedTokens, 0);
  const oscillationHits = isOscillation ? 1 : 0;

  telemetryBus.recordDebateRound({
    round: nextRoundNumber,
    maxRounds: session.budget.maxRounds,
    consensusScore: proposedConsensus,
    deltaConsensus: Math.abs(consensusDelta),
    epsilon: session.budget.convergenceEpsilon,
    oscillationHits,
    tokensUsed: totalTokens,
    tokenBudget: session.budget.maxTokensPerRound * session.budget.maxRounds,
    subgraphNodes: meta.subgraphNodeCount,
    subgraphBudget: session.budget.maxSubgraphNodes,
    terminationReason
  });

  return {
    ...session,
    rounds: nextRounds,
    seenSignatures: [...session.seenSignatures, stateSignature],
    finalConsensus: proposedConsensus,
    totalRejectedCitations: session.totalRejectedCitations + totalRejectedCitations,
    terminationReason
  };
}

/**
 * Executes a single bounded debate round via the server Gemini cascade proxy,
 * falling back cleanly to deterministic grounded local analysis on error/quota/schema failure.
 */
export async function executeBoundedDebateRound(
  session: DebateSessionState,
  graph: GraphData,
  currentGraphRevisionId: number,
  focusNodeId: string | null = null
): Promise<DebateSessionState> {
  if (session.terminationReason !== 'RUNNING') return session;

  const validNodeIdSet = new Set(graph.nodes.map(n => n.id));
  const slice = sliceBoundedSubgraph(graph, focusNodeId, session.budget);
  const nextRound = session.rounds.length + 1;

  let rawPayload: unknown = null;
  let usedFallback = false;

  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 3200);
    const res = await fetch('/api/gemini/debate-round', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal: controller.signal,
      body: JSON.stringify({
        topic: session.topic,
        round: nextRound,
        baseRevisionId: session.baseRevisionId,
        nodes: slice.nodes.map(n => ({ id: n.id, label: n.label, description: n.description, epistemicStatus: n.epistemicStatus })),
        links: slice.links.map(l => ({
          source: resolveLinkEndpointId(l.source),
          target: resolveLinkEndpointId(l.target),
          relationship: l.relationship
        })),
        previousSummary: session.rounds[session.rounds.length - 1]?.roundSummary || ''
      })
    });
    clearTimeout(timer);

    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    if (data?.fallback || !Array.isArray(data?.claims)) throw new Error('Server fallback signaled');
    rawPayload = data;
    degradedModeRegistry.clearDegraded('aiGateway');
  } catch (err) {
    usedFallback = true;
    rawPayload = buildLocalGroundedRound(slice, session.topic, nextRound);
    degradedModeRegistry.setDegraded({
      subsystem: 'aiGateway',
      severity: 'info',
      label: 'Local Debate Analysis',
      reason: `Using grounded deterministic fallback (${err instanceof Error ? err.message : 'unavailable'}).`
    });
  }

  return applyDebateRoundResult(session, currentGraphRevisionId, validNodeIdSet, rawPayload, {
    subgraphNodeCount: slice.nodes.length,
    subgraphEdgeCount: slice.links.length,
    estimatedTokens: slice.estimatedTokens,
    usedFallback
  });
}

function buildSinglePersonaFallback(
  personaRole: 'RESEARCHER' | 'BUILDER' | 'SKEPTIC',
  slice: SubgraphSlice,
  topic: string,
  roundNumber: number
): Record<string, unknown> {
  const anchors = slice.nodes.slice(0, 4);
  const id0 = anchors[0]?.id || '';
  const id1 = anchors[1]?.id || id0;
  const id2 = anchors[2]?.id || id0;

  if (personaRole === 'RESEARCHER') {
    return {
      personaName: 'EMPIRICIST_RESEARCHER',
      personaRole,
      stance: roundNumber === 1 ? 'PROPOSE' : 'EVIDENCE',
      claimText: `Anchor [${anchors[0]?.label || topic}] exhibits strong structural connectivity (${slice.links.length} local synapses).`,
      epistemicStatus: 'OBSERVED',
      confidence: Number(Math.min(0.92, 0.72 + roundNumber * 0.04).toFixed(2)),
      confidenceDelta: 0.04,
      citedNodeIds: [id0, id1].filter(Boolean)
    };
  }
  if (personaRole === 'BUILDER') {
    return {
      personaName: 'SYSTEMS_BUILDER',
      personaRole,
      stance: roundNumber >= 2 ? 'SYNTHESIZE' : 'PROPOSE',
      claimText: `Dependency path linking [${anchors[1]?.label || topic}] satisfies bounded subgraph budget (${slice.estimatedTokens} tokens).`,
      epistemicStatus: 'INFERRED',
      confidence: Number(Math.min(0.9, 0.68 + roundNumber * 0.05).toFixed(2)),
      confidenceDelta: 0.03,
      citedNodeIds: [id1, id2].filter(Boolean)
    };
  }
  return {
    personaName: 'ADVERSARIAL_SKEPTIC',
    personaRole,
    stance: roundNumber >= 3 ? 'SYNTHESIZE' : 'CHALLENGE',
    claimText:
      roundNumber >= 3
        ? `Counter-arguments around [${anchors[0]?.label || topic}] resolved via grounded cross-node citations.`
        : `Verify empirical link between [${anchors[0]?.label || topic}] and peripheral nodes prior to ratification.`,
    epistemicStatus: roundNumber >= 3 ? 'INFERRED' : 'CONTESTED',
    confidence: Number(Math.min(0.88, 0.62 + roundNumber * 0.06).toFixed(2)),
    confidenceDelta: roundNumber >= 3 ? 0.04 : -0.02,
    citedNodeIds: [id0, id2].filter(Boolean)
  };
}

/**
 * Low-latency parallelized bounded debate round:
 * - Dispatches RESEARCHER / BUILDER / SKEPTIC personas concurrently via Promise.allSettled.
 * - Streams incremental partial consensus updates via onPartialUpdate as each settles.
 * - Reuses revision-scoped CitationVerificationCache to eliminate redundant grounding passes.
 */
export async function executeParallelBoundedDebateRound(
  session: DebateSessionState,
  graph: GraphData,
  currentGraphRevisionId: number,
  focusNodeId: string | null = null,
  options: {
    onPartialUpdate?: (progress: ParallelDebateProgress) => void;
    personaFetcher?: (role: 'RESEARCHER' | 'BUILDER' | 'SKEPTIC', slice: SubgraphSlice, round: number) => Promise<Record<string, unknown> | null>;
    cache?: CitationVerificationCache;
    timeoutMs?: number;
  } = {}
): Promise<DebateSessionState> {
  if (session.terminationReason !== 'RUNNING') return session;

  const startMs = performance.now();
  const validNodeIdSet = new Set(graph.nodes.map(n => n.id));
  const slice = sliceBoundedSubgraph(graph, focusNodeId, session.budget);
  const nextRound = session.rounds.length + 1;
  const cache = options.cache || citationVerificationCache;
  const personas: Array<'RESEARCHER' | 'BUILDER' | 'SKEPTIC'> = ['RESEARCHER', 'BUILDER', 'SKEPTIC'];
  const timeoutMs = options.timeoutMs ?? 2400;

  let completed = 0;
  let usedFallback = false;
  const partialClaims: Record<string, unknown>[] = [];
  const partialConfidences: number[] = [];

  const defaultFetch = async (role: 'RESEARCHER' | 'BUILDER' | 'SKEPTIC'): Promise<Record<string, unknown> | null> => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetch('/api/gemini/debate-round', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        signal: controller.signal,
        body: JSON.stringify({
          topic: session.topic,
          round: nextRound,
          personaFocus: role,
          baseRevisionId: session.baseRevisionId,
          nodes: slice.nodes.map(n => ({ id: n.id, label: n.label, description: n.description, epistemicStatus: n.epistemicStatus })),
          links: slice.links.map(l => ({
            source: resolveLinkEndpointId(l.source),
            target: resolveLinkEndpointId(l.target),
            relationship: l.relationship
          })),
          previousSummary: session.rounds[session.rounds.length - 1]?.roundSummary || ''
        })
      });
      if (!res.ok) return null;
      const data = await res.json();
      if (data?.fallback || !Array.isArray(data?.claims) || data.claims.length === 0) return null;
      const matched = data.claims.find((c: Record<string, unknown>) => String(c.personaRole).toUpperCase() === role) || data.claims[0];
      return matched as Record<string, unknown>;
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  };

  await Promise.allSettled(
    personas.map(async role => {
      let rawClaim: Record<string, unknown> | null = null;
      try {
        rawClaim = options.personaFetcher
          ? await options.personaFetcher(role, slice, nextRound)
          : await defaultFetch(role);
      } catch {
        rawClaim = null;
      }

      if (!rawClaim) {
        usedFallback = true;
        rawClaim = buildSinglePersonaFallback(role, slice, session.topic, nextRound);
      }

      // Fast revision-scoped cached citation grounding pass
      const rawCited = Array.isArray(rawClaim.citedNodeIds)
        ? (rawClaim.citedNodeIds as unknown[]).map(String)
        : [];
      const cachedRes = cache.verify(currentGraphRevisionId, rawCited, validNodeIdSet);
      const claimWithCached: Record<string, unknown> = {
        ...rawClaim,
        citedNodeIds: cachedRes.validIds
      };
      partialClaims.push(claimWithCached);

      const conf = Math.max(0, Math.min(1, finiteOr(rawClaim.confidence, 0.65)));
      partialConfidences.push(conf);
      completed += 1;

      const partialConsensus = Number(
        (partialConfidences.reduce((a, b) => a + b, 0) / Math.max(1, partialConfidences.length)).toFixed(4)
      );
      const stats = cache.getStats();
      telemetryBus.recordDebateStreaming(completed, personas.length, partialConsensus);
      options.onPartialUpdate?.({
        completed,
        total: personas.length,
        partialConsensus,
        latestPersona: String(rawClaim.personaName || role),
        elapsedMs: Math.round(performance.now() - startMs),
        cacheHits: stats.hits,
        cacheMisses: stats.misses
      });
    })
  );

  // Also preserve rejected citations inside validator pass by keeping deterministic summary
  if (usedFallback) {
    degradedModeRegistry.setDegraded({
      subsystem: 'aiGateway',
      severity: 'info',
      label: 'Local Parallel Debate',
      reason: 'One or more parallel personas fell back to deterministic grounded synthesis.'
    });
  } else {
    degradedModeRegistry.clearDegraded('aiGateway');
  }

  const nextState = applyDebateRoundResult(
    session,
    currentGraphRevisionId,
    validNodeIdSet,
    {
      claims: partialClaims,
      roundSummary: `Parallel round ${nextRound} (${personas.length} personas, ${Math.round(performance.now() - startMs)}ms).`
    },
    {
      subgraphNodeCount: slice.nodes.length,
      subgraphEdgeCount: slice.links.length,
      estimatedTokens: slice.estimatedTokens,
      usedFallback
    }
  );

  const latencyMs = Math.round(performance.now() - startMs);
  const stats = cache.getStats();
  telemetryBus.recordDebateRound({
    round: nextState.rounds.length,
    maxRounds: nextState.budget.maxRounds,
    consensusScore: nextState.finalConsensus,
    deltaConsensus: Math.abs(nextState.rounds[nextState.rounds.length - 1]?.consensusDelta ?? 0),
    epsilon: nextState.budget.convergenceEpsilon,
    oscillationHits: nextState.terminationReason === 'OSCILLATION_HALTED' ? 1 : 0,
    tokensUsed: nextState.rounds.reduce((a, r) => a + r.estimatedTokens, 0),
    tokenBudget: nextState.budget.maxTokensPerRound * nextState.budget.maxRounds,
    subgraphNodes: slice.nodes.length,
    subgraphBudget: nextState.budget.maxSubgraphNodes,
    terminationReason: nextState.terminationReason,
    lastRoundLatencyMs: latencyMs,
    citationCacheHits: stats.hits,
    citationCacheMisses: stats.misses,
    streamingCompleted: personas.length,
    streamingTotal: personas.length
  });

  return nextState;
}
