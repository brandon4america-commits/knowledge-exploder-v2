/**
 * Adaptive Graph Renderer Controller (Graphiverse v3.2)
 * Seamlessly transitions between D3 SVG (low/medium scale) and HighScaleCanvas2D
 * using hysteresis thresholds so graphs hovering near the boundary never flicker.
 */

export type RendererModeOverride = 'AUTO' | 'SVG' | 'CANVAS_2D';
export type ResolvedRendererBackend = 'SVG' | 'CANVAS_2D';

export interface RendererThresholds {
  /** Promote SVG -> Canvas2D when nodeCount >= this OR linkCount >= promoteEdges */
  promoteNodes: number;
  promoteEdges: number;
  /** Demote Canvas2D -> SVG only when nodeCount < this AND linkCount < demoteEdges */
  demoteNodes: number;
  demoteEdges: number;
}

export const DEFAULT_RENDERER_THRESHOLDS: RendererThresholds = {
  promoteNodes: 250,
  promoteEdges: 600,
  demoteNodes: 200,
  demoteEdges: 480
};

export interface SharedCameraTransform {
  x: number;
  y: number;
  k: number;
}

export interface RendererSwitchDecision {
  backend: ResolvedRendererBackend;
  switched: boolean;
  reason: string;
}

/**
 * Pure hysteresis resolver for D3 SVG <-> Canvas 2D backend switching.
 */
export function resolveRendererMode(
  nodeCount: number,
  linkCount: number,
  previousBackend: ResolvedRendererBackend,
  override: RendererModeOverride = 'AUTO',
  thresholds: RendererThresholds = DEFAULT_RENDERER_THRESHOLDS
): RendererSwitchDecision {
  if (override === 'SVG') {
    return {
      backend: 'SVG',
      switched: previousBackend !== 'SVG',
      reason: previousBackend !== 'SVG' ? 'Manual override -> SVG' : 'Manual SVG pinned'
    };
  }
  if (override === 'CANVAS_2D') {
    return {
      backend: 'CANVAS_2D',
      switched: previousBackend !== 'CANVAS_2D',
      reason: previousBackend !== 'CANVAS_2D' ? 'Manual override -> Canvas 2D' : 'Manual Canvas 2D pinned'
    };
  }

  const safeNodes = Math.max(0, Number.isFinite(nodeCount) ? nodeCount : 0);
  const safeLinks = Math.max(0, Number.isFinite(linkCount) ? linkCount : 0);

  if (previousBackend === 'SVG') {
    if (safeNodes >= thresholds.promoteNodes || safeLinks >= thresholds.promoteEdges) {
      return {
        backend: 'CANVAS_2D',
        switched: true,
        reason: `Auto-promoted (${safeNodes}N / ${safeLinks}E >= ${thresholds.promoteNodes}N or ${thresholds.promoteEdges}E)`
      };
    }
    return {
      backend: 'SVG',
      switched: false,
      reason: `Within SVG scale (${safeNodes}N / ${safeLinks}E)`
    };
  }

  // previousBackend === 'CANVAS_2D'
  if (safeNodes < thresholds.demoteNodes && safeLinks < thresholds.demoteEdges) {
    return {
      backend: 'SVG',
      switched: true,
      reason: `Auto-demoted (${safeNodes}N / ${safeLinks}E < ${thresholds.demoteNodes}N & ${thresholds.demoteEdges}E)`
    };
  }
  return {
    backend: 'CANVAS_2D',
    switched: false,
    reason: `Hysteresis hold on Canvas 2D (${safeNodes}N / ${safeLinks}E)`
  };
}
