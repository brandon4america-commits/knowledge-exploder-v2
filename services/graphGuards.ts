import {
  GraphNode,
  GraphLink,
  GeminiGraphResponse,
  CitationValidationResult,
  DebateClaim,
  DebateStance,
  EpistemicStatus
} from '../types';

export const NUMERICAL_EPSILON = 1e-6;
export const MIN_CONDUCTIVITY = 1e-4;
export const MAX_COORDINATE = 1e5;
export const MAX_VELOCITY = 32;

export function finiteOr(value: unknown, fallback: number): number {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  return fallback;
}

export function clamp(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.max(min, Math.min(max, value));
}

export function safeDiv(numerator: number, denominator: number, fallback = 0): number {
  if (!Number.isFinite(numerator) || !Number.isFinite(denominator)) return fallback;
  if (Math.abs(denominator) < NUMERICAL_EPSILON) return fallback;
  const result = numerator / denominator;
  return Number.isFinite(result) ? result : fallback;
}

export function resolveLinkEndpointId(endpoint: string | GraphNode | undefined | null): string {
  if (!endpoint) return '';
  if (typeof endpoint === 'string') return endpoint;
  return typeof endpoint.id === 'string' ? endpoint.id : '';
}

export interface SanitizationReport {
  nodes: GraphNode[];
  links: GraphLink[];
  duplicateNodesRemoved: number;
  danglingEdgesDropped: number;
  selfLoopsRemoved: number;
  parallelEdgesMerged: number;
  nonFiniteClamped: number;
}

/**
 * Normalizes any graph topology before physics, homology, pathfinding, or counterfactual
 * propagation so disconnected components, isolated nodes, self-loops, parallel edges,
 * and zero/NaN conductivities never cause crashes or phantom invariants.
 */
export function sanitizeGraphTopology(
  rawNodes: GraphNode[],
  rawLinks: GraphLink[],
  directed = false
): SanitizationReport {
  const seenNodeIds = new Set<string>();
  const nodes: GraphNode[] = [];
  let duplicateNodesRemoved = 0;
  let nonFiniteClamped = 0;

  for (const n of rawNodes || []) {
    if (!n || typeof n.id !== 'string' || n.id.trim().length === 0) {
      duplicateNodesRemoved++;
      continue;
    }
    if (seenNodeIds.has(n.id)) {
      duplicateNodesRemoved++;
      continue;
    }
    seenNodeIds.add(n.id);

    const strength = clamp(finiteOr(n.strength, 0.75), 0.05, 1.0);
    const confidence =
      n.confidence !== undefined
        ? clamp(finiteOr(n.confidence, strength), 0.0, 1.0)
        : undefined;

    if (
      (n.x !== undefined && !Number.isFinite(n.x)) ||
      (n.y !== undefined && !Number.isFinite(n.y)) ||
      (n.strength !== undefined && !Number.isFinite(n.strength))
    ) {
      nonFiniteClamped++;
    }

    const sanitizedNode: GraphNode = {
      ...n,
      label: typeof n.label === 'string' && n.label.trim().length > 0 ? n.label : n.id,
      group: Number.isFinite(n.group) ? Math.floor(n.group) : 0,
      depth: Number.isFinite(n.depth) ? Math.max(0, Math.floor(n.depth)) : 0,
      strength,
      confidence,
      x: n.x !== undefined ? clamp(finiteOr(n.x, 0), -MAX_COORDINATE, MAX_COORDINATE) : undefined,
      y: n.y !== undefined ? clamp(finiteOr(n.y, 0), -MAX_COORDINATE, MAX_COORDINATE) : undefined,
      vx: n.vx !== undefined ? clamp(finiteOr(n.vx, 0), -MAX_VELOCITY, MAX_VELOCITY) : undefined,
      vy: n.vy !== undefined ? clamp(finiteOr(n.vy, 0), -MAX_VELOCITY, MAX_VELOCITY) : undefined
    };
    nodes.push(sanitizedNode);
  }

  let danglingEdgesDropped = 0;
  let selfLoopsRemoved = 0;
  let parallelEdgesMerged = 0;

  const mergedLinkMap = new Map<string, GraphLink>();

  for (const l of rawLinks || []) {
    if (!l) {
      danglingEdgesDropped++;
      continue;
    }
    const sourceId = resolveLinkEndpointId(l.source);
    const targetId = resolveLinkEndpointId(l.target);

    if (!sourceId || !targetId || !seenNodeIds.has(sourceId) || !seenNodeIds.has(targetId)) {
      danglingEdgesDropped++;
      continue;
    }

    if (sourceId === targetId) {
      selfLoopsRemoved++;
      continue;
    }

    const rawCond = l.conductivity;
    const rawStr = l.strength;
    if (
      (rawCond !== undefined && (!Number.isFinite(rawCond) || rawCond <= 0)) ||
      (rawStr !== undefined && (!Number.isFinite(rawStr) || rawStr <= 0))
    ) {
      nonFiniteClamped++;
    }

    const strength = clamp(finiteOr(rawStr, 0.6), MIN_CONDUCTIVITY, 1.0);
    const conductivity = clamp(finiteOr(rawCond, strength), MIN_CONDUCTIVITY, 1.0);

    const key = directed
      ? `${sourceId}-->${targetId}`
      : sourceId < targetId
      ? `${sourceId}__${targetId}`
      : `${targetId}__${sourceId}`;

    const existing = mergedLinkMap.get(key);
    if (existing) {
      parallelEdgesMerged++;
      const mergedStrength = clamp(
        Math.max(finiteOr(existing.strength, MIN_CONDUCTIVITY), strength),
        MIN_CONDUCTIVITY,
        1.0
      );
      const mergedConductivity = clamp(
        ((finiteOr(existing.conductivity, MIN_CONDUCTIVITY) + conductivity) * 0.5) * 1.15,
        MIN_CONDUCTIVITY,
        1.0
      );
      existing.strength = mergedStrength;
      existing.conductivity = mergedConductivity;
      if (!existing.relationship && l.relationship) {
        existing.relationship = l.relationship;
      }
      continue;
    }

    mergedLinkMap.set(key, {
      ...l,
      source: sourceId,
      target: targetId,
      strength,
      conductivity,
      relationship:
        typeof l.relationship === 'string' && l.relationship.trim().length > 0
          ? l.relationship
          : 'Connects'
    });
  }

  return {
    nodes,
    links: Array.from(mergedLinkMap.values()),
    duplicateNodesRemoved,
    danglingEdgesDropped,
    selfLoopsRemoved,
    parallelEdgesMerged,
    nonFiniteClamped
  };
}

// ============================================================================
// RUNTIME SCHEMA VALIDATORS
// ============================================================================

export interface SchemaValidationResult<T> {
  ok: boolean;
  data?: T;
  errors: string[];
}

export function validateGeminiGraphResponse(payload: unknown): SchemaValidationResult<GeminiGraphResponse> {
  const errors: string[] = [];
  if (!payload || typeof payload !== 'object') {
    return { ok: false, errors: ['Payload is not an object'] };
  }
  const obj = payload as Record<string, unknown>;
  if (!Array.isArray(obj.nodes)) {
    errors.push('Missing or invalid nodes array');
  }
  if (!Array.isArray(obj.links)) {
    errors.push('Missing or invalid links array');
  }
  if (errors.length > 0) return { ok: false, errors };

  const validNodes: GeminiGraphResponse['nodes'] = [];
  const nodeIds = new Set<string>();

  for (let i = 0; i < (obj.nodes as unknown[]).length; i++) {
    const raw = (obj.nodes as unknown[])[i];
    if (!raw || typeof raw !== 'object') {
      errors.push(`nodes[${i}] is not an object`);
      continue;
    }
    const n = raw as Record<string, unknown>;
    if (typeof n.id !== 'string' || !n.id.trim()) {
      errors.push(`nodes[${i}].id invalid`);
      continue;
    }
    if (typeof n.label !== 'string' || !n.label.trim()) {
      errors.push(`nodes[${i}].label invalid`);
      continue;
    }
    nodeIds.add(n.id);
    validNodes.push({
      id: n.id.trim(),
      label: n.label.trim(),
      group: Number.isFinite(n.group as number) ? Math.abs(Math.floor(n.group as number)) % 6 : 0,
      description: typeof n.description === 'string' ? n.description : '',
      strength: clamp(finiteOr(n.strength, 0.75), 0.05, 1.0),
      isGhost: Boolean(n.isGhost),
      aiImagePrompt: typeof n.aiImagePrompt === 'string' ? n.aiImagePrompt : undefined
    });
  }

  const validLinks: GeminiGraphResponse['links'] = [];
  for (let i = 0; i < (obj.links as unknown[]).length; i++) {
    const raw = (obj.links as unknown[])[i];
    if (!raw || typeof raw !== 'object') continue;
    const l = raw as Record<string, unknown>;
    if (typeof l.source !== 'string' || typeof l.target !== 'string') continue;
    if (l.source === l.target) continue;
    validLinks.push({
      source: l.source,
      target: l.target,
      relationship: typeof l.relationship === 'string' && l.relationship.trim() ? l.relationship : 'Influences',
      strength: clamp(finiteOr(l.strength, 0.7), MIN_CONDUCTIVITY, 1.0)
    });
  }

  if (validNodes.length === 0) {
    return { ok: false, errors: [...errors, 'No valid nodes survived schema validation'] };
  }

  return {
    ok: true,
    data: {
      nodes: validNodes,
      links: validLinks,
      briefing: typeof obj.briefing === 'string' ? obj.briefing : undefined,
      milestones: Array.isArray(obj.milestones)
        ? obj.milestones.filter((m): m is string => typeof m === 'string')
        : undefined
    },
    errors
  };
}

/**
 * Deterministically validates cited node IDs against the exact active graph snapshot.
 * Hallucinated, empty, or stale IDs are rejected and recorded.
 */
export function validateCitations(
  citedIds: unknown,
  validNodeIdSet: Set<string>
): CitationValidationResult {
  if (!Array.isArray(citedIds)) {
    return { validIds: [], rejectedIds: [], groundRatio: 1 };
  }
  const seenValid = new Set<string>();
  const seenRejected = new Set<string>();

  for (const item of citedIds) {
    if (typeof item !== 'string' || !item.trim()) {
      seenRejected.add(String(item ?? ''));
      continue;
    }
    const id = item.trim();
    if (validNodeIdSet.has(id)) {
      seenValid.add(id);
    } else {
      seenRejected.add(id);
    }
  }

  const validIds = Array.from(seenValid);
  const rejectedIds = Array.from(seenRejected);
  const total = validIds.length + rejectedIds.length;
  return {
    validIds,
    rejectedIds,
    groundRatio: total === 0 ? 0 : validIds.length / total
  };
}

const VALID_STANCES = new Set<DebateStance>(['PROPOSE', 'CHALLENGE', 'EVIDENCE', 'SYNTHESIZE']);
const VALID_ROLES = new Set<DebateClaim['personaRole']>([
  'RESEARCHER',
  'BUILDER',
  'SKEPTIC',
  'ARBITER'
]);
const VALID_EPISTEMIC = new Set<EpistemicStatus>([
  'OBSERVED',
  'INFERRED',
  'HYPOTHETICAL',
  'CONTESTED'
]);

export interface ValidatedDebateRoundPayload {
  claims: DebateClaim[];
  roundSummary: string;
  proposedConsensus: number;
  totalRejectedCitations: number;
}

export function validateDebateRoundResponse(
  payload: unknown,
  validNodeIdSet: Set<string>,
  roundNumber: number
): SchemaValidationResult<ValidatedDebateRoundPayload> {
  if (!payload || typeof payload !== 'object') {
    return { ok: false, errors: ['Debate round payload is not an object'] };
  }
  const obj = payload as Record<string, unknown>;
  if (!Array.isArray(obj.claims) || obj.claims.length === 0) {
    return { ok: false, errors: ['Debate round payload missing non-empty claims array'] };
  }

  const errors: string[] = [];
  const claims: DebateClaim[] = [];
  let totalRejectedCitations = 0;

  for (let i = 0; i < obj.claims.length; i++) {
    const raw = obj.claims[i];
    if (!raw || typeof raw !== 'object') {
      errors.push(`claims[${i}] is not an object`);
      continue;
    }
    const c = raw as Record<string, unknown>;
    const text = typeof c.claimText === 'string' ? c.claimText.trim() : '';
    if (!text) {
      errors.push(`claims[${i}].claimText empty`);
      continue;
    }

    const citationValidation = validateCitations(c.citedNodeIds, validNodeIdSet);
    totalRejectedCitations += citationValidation.rejectedIds.length;

    const rawRole = typeof c.personaRole === 'string' ? c.personaRole.toUpperCase() : 'RESEARCHER';
    const personaRole: DebateClaim['personaRole'] = VALID_ROLES.has(rawRole as DebateClaim['personaRole'])
      ? (rawRole as DebateClaim['personaRole'])
      : 'RESEARCHER';

    const rawStance = typeof c.stance === 'string' ? c.stance.toUpperCase() : 'PROPOSE';
    const stance: DebateStance = VALID_STANCES.has(rawStance as DebateStance)
      ? (rawStance as DebateStance)
      : 'PROPOSE';

    const rawStatus =
      typeof c.epistemicStatus === 'string' ? c.epistemicStatus.toUpperCase() : 'INFERRED';
    const epistemicStatus: EpistemicStatus = VALID_EPISTEMIC.has(rawStatus as EpistemicStatus)
      ? (rawStatus as EpistemicStatus)
      : 'INFERRED';

    const rawConf = clamp(finiteOr(c.confidence, 0.6), 0, 1);
    // Deterministically penalize/quarantine claims with zero grounded citations
    const isQuarantined =
      citationValidation.validIds.length === 0 && citationValidation.rejectedIds.length > 0;
    const groundedConfidence = isQuarantined
      ? 0
      : clamp(rawConf * (0.5 + 0.5 * citationValidation.groundRatio), 0, 1);

    claims.push({
      id:
        typeof c.id === 'string' && c.id.trim()
          ? c.id.trim()
          : `claim-r${roundNumber}-${i}-${Date.now()}`,
      round: roundNumber,
      personaName:
        typeof c.personaName === 'string' && c.personaName.trim()
          ? c.personaName.trim()
          : `${personaRole}_AGENT`,
      personaRole,
      stance,
      claimText: text,
      epistemicStatus: isQuarantined ? 'CONTESTED' : epistemicStatus,
      confidence: Number(groundedConfidence.toFixed(3)),
      confidenceDelta: clamp(finiteOr(c.confidenceDelta, 0), -0.5, 0.5),
      citedNodeIds: citationValidation.validIds,
      rejectedCitedNodeIds: citationValidation.rejectedIds,
      quarantined: isQuarantined,
      timestamp: Date.now()
    });
  }

  if (claims.length === 0) {
    return { ok: false, errors: [...errors, 'All claims failed runtime validation'] };
  }

  // Recompute consensus deterministically from non-quarantined grounded claims only
  const activeClaims = claims.filter(c => !c.quarantined);
  const rawConsensus =
    activeClaims.length > 0
      ? activeClaims.reduce((acc, c) => {
          const stanceWeight =
            c.stance === 'CHALLENGE' ? 0.35 : c.stance === 'SYNTHESIZE' ? 0.9 : 0.78;
          return acc + c.confidence * stanceWeight;
        }, 0) / activeClaims.length
      : 0;

  return {
    ok: true,
    data: {
      claims,
      roundSummary:
        typeof obj.roundSummary === 'string' && obj.roundSummary.trim()
          ? obj.roundSummary.trim()
          : `Round ${roundNumber} synthesized ${activeClaims.length} grounded claim(s).`,
      proposedConsensus: Number(clamp(rawConsensus, 0, 1).toFixed(4)),
      totalRejectedCitations
    },
    errors
  };
}

export interface CounterfactualHypothesisSuggestion {
  id: string;
  label: string;
  description: string;
  anchorNodeId: string;
  relationship: string;
  confidence: number;
  epistemicStatus: 'HYPOTHETICAL';
}

export function validateCounterfactualHypothesesResponse(
  payload: unknown,
  validNodeIdSet: Set<string>
): SchemaValidationResult<CounterfactualHypothesisSuggestion[]> {
  if (!payload || typeof payload !== 'object') {
    return { ok: false, errors: ['Counterfactual hypothesis payload is not an object'] };
  }
  const obj = payload as Record<string, unknown>;
  if (!Array.isArray(obj.hypotheses)) {
    return { ok: false, errors: ['Missing hypotheses array'] };
  }

  const fallbackAnchor = Array.from(validNodeIdSet)[0] || '';
  const hypotheses: CounterfactualHypothesisSuggestion[] = [];

  for (let i = 0; i < obj.hypotheses.length; i++) {
    const raw = obj.hypotheses[i];
    if (!raw || typeof raw !== 'object') continue;
    const h = raw as Record<string, unknown>;
    const label = typeof h.label === 'string' ? h.label.trim() : '';
    if (!label) continue;

    const anchorCandidate = typeof h.anchorNodeId === 'string' ? h.anchorNodeId.trim() : '';
    const anchorNodeId = validNodeIdSet.has(anchorCandidate) ? anchorCandidate : fallbackAnchor;
    if (!anchorNodeId) continue;

    hypotheses.push({
      id:
        typeof h.id === 'string' && h.id.trim()
          ? `hyp-${h.id.trim()}`
          : `hyp-${Date.now()}-${i}`,
      label,
      description:
        typeof h.description === 'string' && h.description.trim()
          ? h.description.trim()
          : `AI-suggested second-order counterfactual hypothesis linked to ${anchorNodeId}.`,
      anchorNodeId,
      relationship:
        typeof h.relationship === 'string' && h.relationship.trim()
          ? h.relationship.trim()
          : 'CounterfactualBranch',
      confidence: clamp(finiteOr(h.confidence, 0.55), 0.05, 0.95),
      // Mandate: AI-suggested second-order hypothesis nodes ALWAYS stay HYPOTHETICAL until ratified
      epistemicStatus: 'HYPOTHETICAL'
    });
  }

  if (hypotheses.length === 0) {
    return { ok: false, errors: ['No valid hypotheses survived validation'] };
  }
  return { ok: true, data: hypotheses, errors: [] };
}

export function validateWorkerTickPayload(
  data: unknown,
  expectedNodeCount: number,
  stride = 8
): SchemaValidationResult<{ tickId: number; positionsBuffer: ArrayBuffer; finiteGuardPassed: boolean }> {
  if (!data || typeof data !== 'object') {
    return { ok: false, errors: ['Worker message is not an object'] };
  }
  const obj = data as Record<string, unknown>;
  if (!(obj.positionsBuffer instanceof ArrayBuffer)) {
    return { ok: false, errors: ['Worker positionsBuffer missing or not ArrayBuffer'] };
  }
  const expectedBytes = expectedNodeCount * stride * 4;
  if (obj.positionsBuffer.byteLength !== expectedBytes) {
    return {
      ok: false,
      errors: [`Buffer byteLength mismatch: got ${obj.positionsBuffer.byteLength}, expected ${expectedBytes}`]
    };
  }
  const view = new Float32Array(obj.positionsBuffer);
  let finiteGuardPassed = obj.finiteGuardPassed !== false;
  for (let i = 0; i < view.length; i += stride) {
    if (
      !Number.isFinite(view[i]) ||
      !Number.isFinite(view[i + 1]) ||
      !Number.isFinite(view[i + 2]) ||
      !Number.isFinite(view[i + 3])
    ) {
      view[i] = clamp(finiteOr(view[i], 0), -MAX_COORDINATE, MAX_COORDINATE);
      view[i + 1] = clamp(finiteOr(view[i + 1], 0), -MAX_COORDINATE, MAX_COORDINATE);
      view[i + 2] = 0;
      view[i + 3] = 0;
      finiteGuardPassed = false;
    }
  }
  return {
    ok: true,
    data: {
      tickId: finiteOr(obj.tickId, 0),
      positionsBuffer: obj.positionsBuffer,
      finiteGuardPassed
    },
    errors: finiteGuardPassed ? [] : ['Clamped non-finite worker coordinates']
  };
}

export function validateImportedSnapshot(payload: unknown): SchemaValidationResult<{
  nodes: GraphNode[];
  links: GraphLink[];
}> {
  if (!payload || typeof payload !== 'object') {
    return { ok: false, errors: ['Imported snapshot is not an object'] };
  }
  const obj = payload as Record<string, unknown>;
  if (!Array.isArray(obj.nodes) || !Array.isArray(obj.links)) {
    return { ok: false, errors: ['Imported snapshot missing nodes or links array'] };
  }
  const report = sanitizeGraphTopology(obj.nodes as GraphNode[], obj.links as GraphLink[]);
  return {
    ok: report.nodes.length > 0,
    data: { nodes: report.nodes, links: report.links },
    errors: report.nodes.length > 0 ? [] : ['No valid nodes in imported snapshot']
  };
}
