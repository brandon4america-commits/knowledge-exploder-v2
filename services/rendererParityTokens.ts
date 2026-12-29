/**
 * Unified Renderer Parity Tokens (Graphiverse v3.1)
 * Single source of truth for chromatic divergence auras, epicenter corner-bracket
 * crosshairs, dashed HYPOTHETICAL node styling, and LOD label-priority weights
 * across SVG DivergenceDiffOverlay, High-DPI Canvas 2D, and WebGL 3D.
 */

import { NodeDiffStatus, LinkDiffStatus } from '../types';

export const DIFF_NODE_COLORS: Record<NodeDiffStatus, string> = {
  UNCHANGED: '#38bdf8',
  ADDED_IN_FORK: '#34d399',
  REMOVED_IN_FORK: '#f43f5e',
  MUTATED: '#a855f7',
  CONFIDENCE_DRIFT: '#c084fc',
  CLAMPED_INTERVENTION: '#fbbf24'
};

export const DIFF_LINK_COLORS: Record<LinkDiffStatus, string> = {
  UNCHANGED: '#64748b',
  ADDED_SYNAPSE: '#10b981',
  REMOVED_SYNAPSE: '#fb7185',
  CONDUCTIVITY_DRIFT: '#38bdf8',
  REVERSED_SYNAPSE: '#f59e0b',
  PREDICATE_MUTATED: '#a855f7',
  CLAMPED_SEVERED: '#f43f5e'
};

export const DIFF_LINK_DASH: Record<LinkDiffStatus, number[]> = {
  UNCHANGED: [],
  ADDED_SYNAPSE: [6, 4],
  REMOVED_SYNAPSE: [4, 4],
  CONDUCTIVITY_DRIFT: [8, 4],
  REVERSED_SYNAPSE: [6, 3, 2, 3],
  PREDICATE_MUTATED: [5, 5],
  CLAMPED_SEVERED: [3, 3]
};

export const HYPOTHETICAL_STYLE = {
  stroke: '#fbbf24',
  fillRgba: 'rgba(251, 191, 36, 0.20)',
  dash: [4, 3] as readonly number[],
  textFill: '#fde68a',
  badgeLabel: 'HYPOTHETICAL'
};

export const EPICENTER_RETICLE = {
  pad: 10,
  armLength: 10,
  strokeWidth: 2.2,
  badgeWidth: 156,
  badgeHeight: 18,
  badgeOffsetY: -18
};

export const NODE_DIFF_LABELS: Record<NodeDiffStatus, string> = {
  UNCHANGED: '',
  ADDED_IN_FORK: '+ FORK',
  REMOVED_IN_FORK: '− SEVERED',
  MUTATED: 'MUTATED',
  CONFIDENCE_DRIFT: 'Δ CONF',
  CLAMPED_INTERVENTION: 'do(X) CLAMP'
};

export function computeLabelPriority(opts: {
  isSelected: boolean;
  isHovered: boolean;
  isEpicenter: boolean;
  isHypothetical: boolean;
  strength?: number;
}): number {
  return (
    (opts.isSelected ? 1000 : 0) +
    (opts.isHovered ? 800 : 0) +
    (opts.isEpicenter ? 600 : 0) +
    (opts.isHypothetical ? 150 : 0) +
    (opts.strength ?? 0.5) * 100
  );
}
