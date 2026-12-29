/**
 * Cycle-Safe Fixed-Point do(X) Counterfactual Sandbox Engine (Graphiverse v3.0 / v3.1)
 * - Explicit do(X) parent-edge clamping (Pearl structural mutilation) for cyclic graphs.
 * - Damped fixed-point iteration with convergence tolerance δ & maxIterations cap.
 * - Non-destructive sandbox/rollback preserving the canonical baseline snapshot.
 * - Mandatory HYPOTHETICAL tagging on AI-suggested second-order hypothesis nodes.
 */

import {
  GraphData,
  GraphNode,
  GraphLink,
  CausalIntervention,
  CounterfactualPropagationMetrics,
  CounterfactualSandboxState
} from '../types';
import {
  sanitizeGraphTopology,
  clamp,
  finiteOr,
  MIN_CONDUCTIVITY,
  resolveLinkEndpointId,
  CounterfactualHypothesisSuggestion
} from './graphGuards';
import { telemetryBus, ClampedEdgeEntry } from './telemetryBus';

export interface PropagationOptions {
  damping?: number;        // α in (0, 1]
  tolerance?: number;      // δ convergence threshold
  maxIterations?: number;
}

const INHIBITING_PREDICATES = new Set(['contradicts', 'inhibits', 'blocks', 'replaces', 'opposes']);

function isInhibitingPredicate(rel?: string): boolean {
  if (!rel) return false;
  return INHIBITING_PREDICATES.has(rel.toLowerCase());
}

/**
 * Executes non-destructive do(X) interventions inside an isolated sandbox copy
 * with cycle-safe damped fixed-point propagation.
 */
export function runCounterfactualSandbox(
  baseline: GraphData,
  baseRevisionId: number,
  interventions: CausalIntervention[],
  options: PropagationOptions = {}
): CounterfactualSandboxState {
  const alpha = clamp(finiteOr(options.damping, 0.55), 0.1, 1.0);
  const tolerance = clamp(finiteOr(options.tolerance, 0.001), 1e-6, 0.1);
  const maxIterations = Math.max(1, Math.min(200, Math.floor(finiteOr(options.maxIterations, 40))));

  const sanitized = sanitizeGraphTopology(baseline.nodes, baseline.links, true);

  // Clone nodes & links cleanly so baseline is NEVER mutated
  const nodeMap = new Map<string, GraphNode>();
  const nodes: GraphNode[] = sanitized.nodes.map(n => {
    const clone: GraphNode = {
      ...n,
      confidence: clamp(finiteOr(n.confidence, n.strength), 0, 1)
    };
    nodeMap.set(clone.id, clone);
    return clone;
  });

  let links: GraphLink[] = sanitized.links.map(l => ({ ...l }));

  // Track clamped nodes (do(X) structural mutilation) and clamped/severed parent edges
  const clampedValues = new Map<string, number>();
  const clampedEdges: ClampedEdgeEntry[] = [];
  const severedDirectedKeys = new Set<string>();

  for (const iv of interventions) {
    switch (iv.type) {
      case 'CLAMP_VALUE': {
        if (iv.targetNodeId && nodeMap.has(iv.targetNodeId)) {
          clampedValues.set(iv.targetNodeId, clamp(finiteOr(iv.value, 0.5), 0, 1));
        }
        break;
      }
      case 'SUPPRESS_NODE': {
        if (iv.targetNodeId && nodeMap.has(iv.targetNodeId)) {
          clampedValues.set(iv.targetNodeId, 0.05);
        }
        break;
      }
      case 'SHOCK_DELTA': {
        if (iv.targetNodeId && nodeMap.has(iv.targetNodeId)) {
          const cur = clamp(finiteOr(nodeMap.get(iv.targetNodeId)!.confidence, 0.75), 0, 1);
          const next = clamp(cur + clamp(finiteOr(iv.value, -0.35), -1, 1), 0, 1);
          clampedValues.set(iv.targetNodeId, next);
        }
        break;
      }
      case 'SEVER_EDGE': {
        if (iv.sourceNodeId && iv.targetEdgeTargetId) {
          severedDirectedKeys.add(`${iv.sourceNodeId}-->${iv.targetEdgeTargetId}`);
          clampedEdges.push({
            sourceId: iv.sourceNodeId,
            targetId: iv.targetEdgeTargetId,
            clampedNodeId: iv.targetEdgeTargetId,
            reason: 'Explicit SEVER_EDGE intervention'
          });
        }
        break;
      }
      case 'REVERSE_PREDICATE': {
        if (iv.sourceNodeId && iv.targetEdgeTargetId) {
          links = links.map(l => {
            const s = resolveLinkEndpointId(l.source);
            const t = resolveLinkEndpointId(l.target);
            if (s === iv.sourceNodeId && t === iv.targetEdgeTargetId) {
              return {
                ...l,
                source: t,
                target: s,
                relationship: iv.newPredicate || l.relationship || 'Influences'
              };
            }
            return l;
          });
        }
        break;
      }
    }
  }

  // Drop explicitly severed edges
  if (severedDirectedKeys.size > 0) {
    links = links.filter(l => {
      const s = resolveLinkEndpointId(l.source);
      const t = resolveLinkEndpointId(l.target);
      return !severedDirectedKeys.has(`${s}-->${t}`);
    });
  }

  // Pearl's do(X) parent-edge clamping: mask ALL incoming edges into every clamped variable X
  const incomingParents = new Map<string, Array<{ sourceId: string; weight: number; sign: number }>>();
  for (const n of nodes) incomingParents.set(n.id, []);

  for (const l of links) {
    const s = resolveLinkEndpointId(l.source);
    const t = resolveLinkEndpointId(l.target);
    if (!s || !t || s === t || !nodeMap.has(s) || !nodeMap.has(t)) continue;

    if (clampedValues.has(t)) {
      clampedEdges.push({
        sourceId: s,
        targetId: t,
        clampedNodeId: t,
        reason: `do(${t}) parent-edge clamp`
      });
      continue;
    }

    const cond = clamp(finiteOr(l.conductivity ?? l.strength, 0.65), MIN_CONDUCTIVITY, 1.0);
    const sign = isInhibitingPredicate(l.relationship) ? -1 : 1;
    incomingParents.get(t)!.push({ sourceId: s, weight: cond, sign });
  }

  // Initialize state vector s^(0)
  const baseState = new Map<string, number>();
  const state = new Map<string, number>();
  for (const n of nodes) {
    const base = clamp(finiteOr(n.confidence, n.strength), 0, 1);
    baseState.set(n.id, base);
    state.set(n.id, clampedValues.has(n.id) ? clampedValues.get(n.id)! : base);
  }

  // Damped fixed-point propagation over the mutilated causal graph
  const residualSeries: number[] = [];
  let converged = false;
  let iterations = 0;
  let maxResidual = 0;

  for (let iter = 1; iter <= maxIterations; iter++) {
    iterations = iter;
    maxResidual = 0;
    const nextState = new Map<string, number>();

    for (const n of nodes) {
      const id = n.id;
      if (clampedValues.has(id)) {
        nextState.set(id, clampedValues.get(id)!);
        continue;
      }

      const parents = incomingParents.get(id) || [];
      const cur = state.get(id)!;
      if (parents.length === 0) {
        nextState.set(id, cur);
        continue;
      }

      const ownBase = baseState.get(id)!;
      let totalWeight = 0;
      let signedDeltaSum = 0;

      for (const p of parents) {
        const pCur = state.get(p.sourceId)!;
        const pBase = baseState.get(p.sourceId)!;
        signedDeltaSum += (pCur - pBase) * p.weight * p.sign;
        totalWeight += p.weight;
      }

      const meanDelta = totalWeight > 1e-6 ? signedDeltaSum / totalWeight : 0;
      // Bounded structural equilibrium around node's own baseline
      const target = clamp(ownBase + meanDelta * 0.85, 0, 1);
      const updated = clamp((1 - alpha) * cur + alpha * target, 0, 1);
      const diff = Math.abs(updated - cur);
      if (diff > maxResidual) maxResidual = diff;
      nextState.set(id, updated);
    }

    nextState.forEach((v, k) => state.set(k, v));
    residualSeries.push(Number(maxResidual.toFixed(6)));

    if (maxResidual < tolerance) {
      converged = true;
      break;
    }
  }

  // Commit propagated confidence values back to sandbox nodes ONLY
  let affectedNodeCount = 0;
  let totalShift = 0;
  for (const n of nodes) {
    const base = baseState.get(n.id)!;
    const finalVal = clamp(state.get(n.id)!, 0, 1);
    const shift = Math.abs(finalVal - base);
    n.confidence = Number(finalVal.toFixed(4));
    if (clampedValues.has(n.id)) {
      n.epistemicStatus = 'CONTESTED';
      n.origin = 'COUNTERFACTUAL';
    }
    if (shift >= 0.01 || clampedValues.has(n.id)) {
      affectedNodeCount++;
      totalShift += shift;
    }
  }

  const meanConfidenceShift = affectedNodeCount > 0 ? totalShift / affectedNodeCount : 0;
  const terminationReason = converged ? 'CONVERGED' : 'MAX_ITERATIONS_CAP';

  const propagationMetrics: CounterfactualPropagationMetrics = {
    converged,
    terminationReason,
    iterations,
    maxIterations,
    tolerance,
    maxResidual: Number(maxResidual.toFixed(6)),
    clampedNodeIds: Array.from(clampedValues.keys()),
    affectedNodeCount,
    meanConfidenceShift: Number(meanConfidenceShift.toFixed(4)),
    sanitizationStats: {
      selfLoopsRemoved: sanitized.selfLoopsRemoved,
      parallelEdgesMerged: sanitized.parallelEdgesMerged,
      danglingEdgesDropped: sanitized.danglingEdgesDropped,
      nonFiniteClamped: sanitized.nonFiniteClamped
    }
  };

  telemetryBus.recordCounterfactualRun({
    iterations,
    maxIterations,
    lastResidual: propagationMetrics.maxResidual,
    tolerance,
    converged,
    terminationReason,
    residualSeries,
    clampedEdges
  });

  return {
    id: `sandbox-${Date.now()}`,
    baseRevisionId,
    baselineSnapshot: {
      nodes: baseline.nodes.map(n => ({ ...n })),
      links: baseline.links.map(l => ({ ...l }))
    },
    sandboxGraph: { nodes, links },
    interventions,
    propagationMetrics,
    hypotheticalNodeIds: [],
    createdAt: Date.now()
  };
}

/**
 * Attaches AI-suggested second-order hypothesis nodes to a sandbox graph,
 * enforcing mandatory HYPOTHETICAL epistemic status until explicitly ratified.
 */
export function attachHypotheticalSuggestions(
  sandbox: CounterfactualSandboxState,
  suggestions: CounterfactualHypothesisSuggestion[]
): CounterfactualSandboxState {
  const existingIds = new Set(sandbox.sandboxGraph.nodes.map(n => n.id));
  const newNodes: GraphNode[] = [];
  const newLinks: GraphLink[] = [];
  const hypotheticalIds = [...sandbox.hypotheticalNodeIds];

  for (const s of suggestions) {
    if (existingIds.has(s.id) || !existingIds.has(s.anchorNodeId)) continue;
    existingIds.add(s.id);
    const anchor = sandbox.sandboxGraph.nodes.find(n => n.id === s.anchorNodeId);
    newNodes.push({
      id: s.id,
      label: s.label,
      group: 5,
      description: s.description,
      depth: (anchor?.depth ?? 0) + 1,
      strength: s.confidence,
      confidence: s.confidence,
      isGhost: true,
      epistemicStatus: 'HYPOTHETICAL',
      origin: 'COUNTERFACTUAL',
      evidenceRefs: [s.anchorNodeId],
      x: finiteOr(anchor?.x, 0) + 95,
      y: finiteOr(anchor?.y, 0) + (newNodes.length - 0.5) * 80
    });
    newLinks.push({
      source: s.anchorNodeId,
      target: s.id,
      relationship: s.relationship,
      strength: s.confidence,
      conductivity: clamp(s.confidence, MIN_CONDUCTIVITY, 1)
    });
    hypotheticalIds.push(s.id);
  }

  return {
    ...sandbox,
    sandboxGraph: {
      nodes: [...sandbox.sandboxGraph.nodes, ...newNodes],
      links: [...sandbox.sandboxGraph.links, ...newLinks]
    },
    hypotheticalNodeIds: hypotheticalIds
  };
}

/** Ratifies a HYPOTHETICAL node into OBSERVED/INFERRED canonical status. */
export function ratifyHypotheticalNode(graph: GraphData, nodeId: string): GraphData {
  return {
    nodes: graph.nodes.map(n =>
      n.id === nodeId
        ? { ...n, epistemicStatus: 'INFERRED', isGhost: false }
        : n
    ),
    links: graph.links.map(l => ({ ...l }))
  };
}
