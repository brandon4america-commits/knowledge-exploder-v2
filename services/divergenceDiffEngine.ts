import {
  GraphData,
  GraphNode,
  GraphLink,
  TopologicalDivergenceDiff,
  NodeDivergenceItem,
  LinkDivergenceItem
} from '../types';
import { resolveLinkEndpointId, finiteOr, clamp } from './graphGuards';
import { DIFF_NODE_COLORS, DIFF_LINK_COLORS } from './rendererParityTokens';

function makeDirectedKey(sourceId: string, targetId: string): string {
  return `${sourceId}-->${targetId}`;
}

/**
 * Computes directed, predicate-aware, and confidence-aware topological divergence
 * between canonical baseline and counterfactual/revision snapshots.
 */
export function computeTopologicalDiff(
  canonical: GraphData,
  forked: GraphData,
  clampedNodeIds: string[] = []
): TopologicalDivergenceDiff {
  const canonicalNodeMap = new Map<string, GraphNode>();
  const forkedNodeMap = new Map<string, GraphNode>();
  const clampedSet = new Set(clampedNodeIds);

  canonical.nodes.forEach(n => canonicalNodeMap.set(n.id, n));
  forked.nodes.forEach(n => forkedNodeMap.set(n.id, n));

  const canonicalDegreeMap = new Map<string, number>();
  canonical.links.forEach(l => {
    const s = resolveLinkEndpointId(l.source);
    const t = resolveLinkEndpointId(l.target);
    if (s && t && s !== t) {
      canonicalDegreeMap.set(s, (canonicalDegreeMap.get(s) || 0) + 1);
      canonicalDegreeMap.set(t, (canonicalDegreeMap.get(t) || 0) + 1);
    }
  });

  const forkedDegreeMap = new Map<string, number>();
  forked.links.forEach(l => {
    const s = resolveLinkEndpointId(l.source);
    const t = resolveLinkEndpointId(l.target);
    if (s && t && s !== t) {
      forkedDegreeMap.set(s, (forkedDegreeMap.get(s) || 0) + 1);
      forkedDegreeMap.set(t, (forkedDegreeMap.get(t) || 0) + 1);
    }
  });

  const nodeDivergenceMap = new Map<string, NodeDivergenceItem>();
  let addedNodeCount = 0;
  let removedNodeCount = 0;
  let mutatedNodeCount = 0;

  let maxNodeHeat = 0;
  let epicenterNodeId: string | null = null;
  let epicenterNodeLabel: string | null = null;

  const trackEpicenter = (id: string, label: string, heat: number) => {
    if (heat > maxNodeHeat) {
      maxNodeHeat = heat;
      epicenterNodeId = id;
      epicenterNodeLabel = label;
    }
  };

  canonical.nodes.forEach(cNode => {
    const fNode = forkedNodeMap.get(cNode.id);
    if (!fNode) {
      removedNodeCount++;
      const heat = 0.92;
      trackEpicenter(cNode.id, cNode.label, heat);
      nodeDivergenceMap.set(cNode.id, {
        nodeId: cNode.id,
        label: cNode.label,
        status: 'REMOVED_IN_FORK',
        heatScore: heat,
        color: DIFF_NODE_COLORS.REMOVED_IN_FORK,
        notes: 'Pruned / severed in counterfactual branch',
        degreeDelta: -(canonicalDegreeMap.get(cNode.id) || 0)
      });
      return;
    }

    const cDeg = canonicalDegreeMap.get(cNode.id) || 0;
    const fDeg = forkedDegreeMap.get(fNode.id) || 0;
    const degDiff = fDeg - cDeg;

    const cConf = clamp(finiteOr(cNode.confidence, cNode.strength), 0, 1);
    const fConf = clamp(finiteOr(fNode.confidence, fNode.strength), 0, 1);
    const confDiff = fConf - cConf;

    if (clampedSet.has(cNode.id)) {
      mutatedNodeCount++;
      const heat = 1.0;
      trackEpicenter(cNode.id, cNode.label, heat);
      nodeDivergenceMap.set(cNode.id, {
        nodeId: cNode.id,
        label: cNode.label,
        status: 'CLAMPED_INTERVENTION',
        heatScore: heat,
        color: DIFF_NODE_COLORS.CLAMPED_INTERVENTION,
        notes: `do(X) clamped intervention (Δconf ${confDiff >= 0 ? '+' : ''}${confDiff.toFixed(2)})`,
        degreeDelta: degDiff,
        confidenceDelta: Number(confDiff.toFixed(3))
      });
    } else if (degDiff !== 0) {
      mutatedNodeCount++;
      const heat = Math.min(1.0, 0.45 + Math.abs(degDiff) * 0.15 + Math.abs(confDiff) * 0.3);
      trackEpicenter(cNode.id, cNode.label, heat);
      nodeDivergenceMap.set(cNode.id, {
        nodeId: cNode.id,
        label: cNode.label,
        status: 'MUTATED',
        heatScore: heat,
        color: DIFF_NODE_COLORS.MUTATED,
        notes: `Degree shifted by ${degDiff > 0 ? '+' : ''}${degDiff}`,
        degreeDelta: degDiff,
        confidenceDelta: Number(confDiff.toFixed(3))
      });
    } else if (Math.abs(confDiff) >= 0.025) {
      mutatedNodeCount++;
      const heat = Math.min(0.95, 0.25 + Math.abs(confDiff) * 0.9);
      trackEpicenter(cNode.id, cNode.label, heat);
      nodeDivergenceMap.set(cNode.id, {
        nodeId: cNode.id,
        label: cNode.label,
        status: 'CONFIDENCE_DRIFT',
        heatScore: heat,
        color: DIFF_NODE_COLORS.CONFIDENCE_DRIFT,
        notes: `Confidence drifted ${confDiff >= 0 ? '+' : ''}${(confDiff * 100).toFixed(1)}%`,
        degreeDelta: 0,
        confidenceDelta: Number(confDiff.toFixed(3))
      });
    } else {
      nodeDivergenceMap.set(cNode.id, {
        nodeId: cNode.id,
        label: cNode.label,
        status: 'UNCHANGED',
        heatScore: 0.05,
        color: DIFF_NODE_COLORS.UNCHANGED,
        degreeDelta: 0,
        confidenceDelta: 0
      });
    }
  });

  forked.nodes.forEach(fNode => {
    if (!canonicalNodeMap.has(fNode.id)) {
      addedNodeCount++;
      const heat = 1.0;
      trackEpicenter(fNode.id, fNode.label, heat);
      nodeDivergenceMap.set(fNode.id, {
        nodeId: fNode.id,
        label: fNode.label,
        status: 'ADDED_IN_FORK',
        heatScore: heat,
        color: DIFF_NODE_COLORS.ADDED_IN_FORK,
        notes:
          fNode.epistemicStatus === 'HYPOTHETICAL'
            ? 'HYPOTHETICAL second-order node (unratified)'
            : 'Newly added node in counterfactual branch',
        degreeDelta: forkedDegreeMap.get(fNode.id) || 0,
        isHypothetical: fNode.epistemicStatus === 'HYPOTHETICAL'
      });
    }
  });

  // Directed edge maps (distinguishing causal reversals & predicate mutations)
  const canonicalLinkMap = new Map<string, GraphLink>();
  canonical.links.forEach(l => {
    const s = resolveLinkEndpointId(l.source);
    const t = resolveLinkEndpointId(l.target);
    if (s && t && s !== t) canonicalLinkMap.set(makeDirectedKey(s, t), l);
  });

  const forkedLinkMap = new Map<string, GraphLink>();
  forked.links.forEach(l => {
    const s = resolveLinkEndpointId(l.source);
    const t = resolveLinkEndpointId(l.target);
    if (s && t && s !== t) forkedLinkMap.set(makeDirectedKey(s, t), l);
  });

  const linkDivergenceMap = new Map<string, LinkDivergenceItem>();
  let addedLinkCount = 0;
  let removedLinkCount = 0;
  let reversedLinkCount = 0;
  let predicateMutatedCount = 0;
  let sumConductanceDelta = 0;
  let conductanceComparisons = 0;

  canonicalLinkMap.forEach((cLink, dKey) => {
    const s = resolveLinkEndpointId(cLink.source);
    const t = resolveLinkEndpointId(cLink.target);
    const revKey = makeDirectedKey(t, s);
    const fLink = forkedLinkMap.get(dKey);
    const revLink = !fLink ? forkedLinkMap.get(revKey) : undefined;

    if (revLink) {
      reversedLinkCount++;
      linkDivergenceMap.set(revKey, {
        linkKey: revKey,
        sourceId: t,
        targetId: s,
        relationship: revLink.relationship || 'Synapse',
        previousRelationship: cLink.relationship || 'Synapse',
        status: 'REVERSED_SYNAPSE',
        heatScore: 0.92,
        conductivityDelta: 0,
        color: DIFF_LINK_COLORS.REVERSED_SYNAPSE
      });
      return;
    }

    if (!fLink) {
      removedLinkCount++;
      const isClampedSevered = clampedSet.has(t);
      linkDivergenceMap.set(dKey, {
        linkKey: dKey,
        sourceId: s,
        targetId: t,
        relationship: cLink.relationship || 'Synapse',
        status: isClampedSevered ? 'CLAMPED_SEVERED' : 'REMOVED_SYNAPSE',
        heatScore: 0.85,
        conductivityDelta: -finiteOr(cLink.conductivity, 0.6),
        color: isClampedSevered ? DIFF_LINK_COLORS.CLAMPED_SEVERED : DIFF_LINK_COLORS.REMOVED_SYNAPSE
      });
      return;
    }

    const cRel = cLink.relationship || 'Synapse';
    const fRel = fLink.relationship || 'Synapse';
    const cCond = finiteOr(cLink.conductivity, 0.65);
    const fCond = finiteOr(fLink.conductivity, 0.65);
    const delta = fCond - cCond;
    sumConductanceDelta += Math.abs(delta);
    conductanceComparisons++;

    if (cRel !== fRel) {
      predicateMutatedCount++;
      linkDivergenceMap.set(dKey, {
        linkKey: dKey,
        sourceId: s,
        targetId: t,
        relationship: fRel,
        previousRelationship: cRel,
        status: 'PREDICATE_MUTATED',
        heatScore: 0.78,
        conductivityDelta: delta,
        color: DIFF_LINK_COLORS.PREDICATE_MUTATED
      });
    } else if (Math.abs(delta) > 0.08) {
      linkDivergenceMap.set(dKey, {
        linkKey: dKey,
        sourceId: s,
        targetId: t,
        relationship: fRel,
        status: 'CONDUCTIVITY_DRIFT',
        heatScore: Math.min(1.0, Math.abs(delta) * 1.5),
        conductivityDelta: delta,
        color: delta > 0 ? DIFF_LINK_COLORS.CONDUCTIVITY_DRIFT : DIFF_LINK_COLORS.REVERSED_SYNAPSE
      });
    } else {
      linkDivergenceMap.set(dKey, {
        linkKey: dKey,
        sourceId: s,
        targetId: t,
        relationship: cRel,
        status: 'UNCHANGED',
        heatScore: 0.05,
        conductivityDelta: 0,
        color: DIFF_LINK_COLORS.UNCHANGED
      });
    }
  });

  forkedLinkMap.forEach((fLink, dKey) => {
    const s = resolveLinkEndpointId(fLink.source);
    const t = resolveLinkEndpointId(fLink.target);
    const revKey = makeDirectedKey(t, s);
    if (!canonicalLinkMap.has(dKey) && !canonicalLinkMap.has(revKey)) {
      addedLinkCount++;
      linkDivergenceMap.set(dKey, {
        linkKey: dKey,
        sourceId: s,
        targetId: t,
        relationship: fLink.relationship || 'CounterfactualBranch',
        status: 'ADDED_SYNAPSE',
        heatScore: 1.0,
        conductivityDelta: finiteOr(fLink.conductivity, 0.8),
        color: DIFF_LINK_COLORS.ADDED_SYNAPSE
      });
    }
  });

  const totalDivergentNodes = addedNodeCount + removedNodeCount + mutatedNodeCount;
  const totalDivergentLinks = addedLinkCount + removedLinkCount + reversedLinkCount + predicateMutatedCount;
  const totalMaxNodes = Math.max(1, Math.max(canonical.nodes.length, forked.nodes.length));
  const totalMaxLinks = Math.max(1, Math.max(canonical.links.length, forked.links.length));
  const meanConductanceDelta =
    conductanceComparisons > 0 ? sumConductanceDelta / conductanceComparisons : 0;

  const rawDivergenceScore =
    ((totalDivergentNodes / totalMaxNodes) * 0.46 +
      (totalDivergentLinks / totalMaxLinks) * 0.40 +
      Math.min(1.0, meanConductanceDelta * 1.8) * 0.14) *
    100;

  return {
    timestamp: Date.now(),
    divergenceScore: Math.min(100, Math.max(0, Math.round(rawDivergenceScore))),
    totalDivergentNodes,
    totalDivergentLinks,
    nodeDivergenceMap,
    linkDivergenceMap,
    epicenterNodeId,
    epicenterNodeLabel,
    epicenterHeatScore: maxNodeHeat,
    addedNodeCount,
    removedNodeCount,
    mutatedNodeCount,
    addedLinkCount,
    removedLinkCount,
    reversedLinkCount,
    predicateMutatedCount,
    meanConductanceDelta
  };
}
