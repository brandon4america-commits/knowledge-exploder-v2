import React from 'react';
import { GraphNode, GraphLink, TopologicalDivergenceDiff } from '../types';
import {
  DIFF_LINK_DASH,
  EPICENTER_RETICLE,
  NODE_DIFF_LABELS,
  HYPOTHETICAL_STYLE
} from '../services/rendererParityTokens';

interface DivergenceDiffOverlayProps {
  diff: TopologicalDivergenceDiff | null;
  role: 'CANONICAL' | 'FORK';
  width: number;
  height: number;
  transformK: number;
  transformX: number;
  transformY: number;
  nodes: GraphNode[];
  links: GraphLink[];
  enabled?: boolean;
}

export const DivergenceDiffOverlay: React.FC<DivergenceDiffOverlayProps> = ({
  diff,
  role,
  width,
  height,
  transformK,
  transformX,
  transformY,
  nodes,
  links,
  enabled = true
}) => {
  if (!enabled || !diff) return null;

  const nodeMap = new Map<string, GraphNode>();
  nodes.forEach(n => {
    if (typeof n.x === 'number' && typeof n.y === 'number') {
      nodeMap.set(n.id, n);
    }
  });

  return (
    <svg
      className="absolute inset-0 pointer-events-none z-15 overflow-visible"
      width={width}
      height={height}
      style={{ width: '100%', height: '100%' }}
    >
      <defs>
        <filter id="diff-glow-unified" x="-50%" y="-50%" width="200%" height="200%">
          <feGaussianBlur in="SourceGraphic" stdDeviation="4" result="blur" />
          <feMerge>
            <feMergeNode in="blur" />
            <feMergeNode in="SourceGraphic" />
          </feMerge>
        </filter>
      </defs>

      <g transform={`translate(${transformX}, ${transformY}) scale(${transformK})`}>
        {/* Divergent Link Synapse Heat Trails (directed + predicate-aware parity) */}
        {links.map((link, idx) => {
          const sId = typeof link.source === 'string' ? link.source : (link.source as GraphNode)?.id;
          const tId = typeof link.target === 'string' ? link.target : (link.target as GraphNode)?.id;
          if (!sId || !tId) return null;

          const dKey = `${sId}-->${tId}`;
          const divItem = diff.linkDivergenceMap.get(dKey);
          if (!divItem || divItem.status === 'UNCHANGED') return null;

          const sNode = nodeMap.get(sId);
          const tNode = nodeMap.get(tId);
          if (!sNode || !tNode) return null;

          const sx = sNode.x!;
          const sy = sNode.y!;
          const tx = tNode.x!;
          const ty = tNode.y!;

          const dash = DIFF_LINK_DASH[divItem.status].join(',');
          const showInRole =
            (role === 'FORK' &&
              (divItem.status === 'ADDED_SYNAPSE' ||
                divItem.status === 'REVERSED_SYNAPSE' ||
                divItem.status === 'PREDICATE_MUTATED' ||
                divItem.status === 'CONDUCTIVITY_DRIFT')) ||
            (role === 'CANONICAL' &&
              (divItem.status === 'REMOVED_SYNAPSE' ||
                divItem.status === 'CLAMPED_SEVERED' ||
                divItem.status === 'CONDUCTIVITY_DRIFT'));

          if (!showInRole) return null;

          return (
            <g key={`diff-link-${dKey}-${idx}`}>
              <line
                x1={sx}
                y1={sy}
                x2={tx}
                y2={ty}
                stroke={divItem.color}
                strokeWidth={5}
                strokeOpacity={0.35}
                filter="url(#diff-glow-unified)"
              />
              <line
                x1={sx}
                y1={sy}
                x2={tx}
                y2={ty}
                stroke={divItem.color}
                strokeWidth={2.4}
                strokeDasharray={dash || undefined}
                strokeOpacity={0.92}
              />
            </g>
          );
        })}

        {/* Divergent Node Halos, HYPOTHETICAL Dashed Rings & Epicenter Reticles */}
        {nodes.map(node => {
          if (typeof node.x !== 'number' || typeof node.y !== 'number') return null;
          const divItem = diff.nodeDivergenceMap.get(node.id);
          const isHypothetical = node.epistemicStatus === 'HYPOTHETICAL' || Boolean(divItem?.isHypothetical);

          if (!divItem || (divItem.status === 'UNCHANGED' && !isHypothetical)) return null;

          const isEpicenter = diff.epicenterNodeId === node.id;
          const isRemoved = divItem.status === 'REMOVED_IN_FORK';
          const shouldHighlight =
            isHypothetical ||
            isEpicenter ||
            (role === 'FORK' && !isRemoved) ||
            (role === 'CANONICAL' &&
              (isRemoved ||
                divItem.status === 'MUTATED' ||
                divItem.status === 'CLAMPED_INTERVENTION' ||
                divItem.status === 'CONFIDENCE_DRIFT'));

          if (!shouldHighlight) return null;

          const baseRadius = node.radius || 24;
          const heatRadius = baseRadius + divItem.heatScore * 24;
          const ringColor = isHypothetical ? HYPOTHETICAL_STYLE.stroke : divItem.color;
          const badgeLabel = isHypothetical
            ? HYPOTHETICAL_STYLE.badgeLabel
            : NODE_DIFF_LABELS[divItem.status] || 'MUTATED';
          const rPad = EPICENTER_RETICLE.pad;
          const arm = EPICENTER_RETICLE.armLength;

          return (
            <g key={`diff-node-${node.id}`} transform={`translate(${node.x}, ${node.y})`}>
              {/* Outer Chromatic Aura */}
              <circle
                r={heatRadius + 12}
                fill={ringColor}
                opacity={0.16 * Math.max(0.5, divItem.heatScore)}
                filter="url(#diff-glow-unified)"
              />

              {/* Chromatic Ring (dashed for HYPOTHETICAL & additions/clamps) */}
              <circle
                r={heatRadius}
                fill={isHypothetical ? HYPOTHETICAL_STYLE.fillRgba : 'none'}
                stroke={ringColor}
                strokeWidth={isEpicenter ? 2.5 : 1.8}
                strokeDasharray={
                  isHypothetical
                    ? HYPOTHETICAL_STYLE.dash.join(',')
                    : divItem.status === 'ADDED_IN_FORK' || divItem.status === 'CLAMPED_INTERVENTION'
                    ? '6,3'
                    : '4,4'
                }
                opacity={0.9}
              />

              {/* Epicenter Corner-Bracket Crosshair Reticle */}
              {isEpicenter && (
                <g>
                  {[
                    [-heatRadius - rPad, -heatRadius - rPad, arm, arm],
                    [heatRadius + rPad, -heatRadius - rPad, -arm, arm],
                    [-heatRadius - rPad, heatRadius + rPad, arm, -arm],
                    [heatRadius + rPad, heatRadius + rPad, -arm, -arm]
                  ].map(([bx, by, dx, dy], i) => (
                    <path
                      key={i}
                      d={`M ${bx + dx} ${by} L ${bx} ${by} L ${bx} ${by + dy}`}
                      stroke={ringColor}
                      strokeWidth={EPICENTER_RETICLE.strokeWidth}
                      fill="none"
                    />
                  ))}

                  <g transform={`translate(0, ${-heatRadius + EPICENTER_RETICLE.badgeOffsetY})`}>
                    <rect
                      x={-EPICENTER_RETICLE.badgeWidth / 2}
                      y={-12}
                      width={EPICENTER_RETICLE.badgeWidth}
                      height={EPICENTER_RETICLE.badgeHeight}
                      rx={4}
                      fill="#020617"
                      stroke={ringColor}
                      strokeWidth={1.2}
                      opacity={0.95}
                    />
                    <text
                      textAnchor="middle"
                      y={1}
                      fill={ringColor}
                      fontSize="8px"
                      fontFamily="monospace"
                      fontWeight="800"
                    >
                      EPICENTER · {(divItem.heatScore * 100).toFixed(0)}% DIVERGENCE
                    </text>
                  </g>
                </g>
              )}

              {/* Status Pill */}
              {!isEpicenter && badgeLabel && (
                <g transform={`translate(0, ${heatRadius + 14})`}>
                  <rect
                    x={-48}
                    y={-8}
                    width={96}
                    height={14}
                    rx={3}
                    fill="#020617"
                    stroke={ringColor}
                    strokeWidth={1}
                    opacity={0.92}
                  />
                  <text
                    textAnchor="middle"
                    y={2}
                    fill={isHypothetical ? HYPOTHETICAL_STYLE.textFill : ringColor}
                    fontSize="7.5px"
                    fontFamily="monospace"
                    fontWeight="700"
                  >
                    {badgeLabel}
                  </text>
                </g>
              )}
            </g>
          );
        })}
      </g>
    </svg>
  );
};
