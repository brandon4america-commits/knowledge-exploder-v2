/**
 * High-DPI Canvas 2D High-Scale Graph Renderer (Graphiverse v3.1)
 * - Reads directly from ping-pong Float32Array physics buffers (zero React tick churn).
 * - O(log N) SpatialQuadtree hover/click/drag hit-testing with latency telemetry.
 * - Viewport frustum culling + shared LOD label-collision culling.
 * - Renders identical chromatic auras, epicenter corner-bracket crosshairs, and dashed
 *   HYPOTHETICAL styling via rendererParityTokens (full parity with DivergenceDiffOverlay / WebGL).
 */

import React, { useEffect, useRef, useState } from 'react';
import { GraphNode, GraphLink, TopologicalDivergenceDiff } from '../types';
import { PHYSICS_STRIDE } from '../services/barnesHutSolver';
import { physicsEngine } from '../services/physicsEngine';
import { SpatialQuadtree, SpatialPoint, cullCollidingLabels, LabelBox } from '../services/spatialIndex';
import { telemetryBus } from '../services/telemetryBus';
import {
  DIFF_LINK_DASH,
  EPICENTER_RETICLE,
  HYPOTHETICAL_STYLE,
  computeLabelPriority
} from '../services/rendererParityTokens';

interface HighScaleCanvas2DProps {
  nodes: GraphNode[];
  links: GraphLink[];
  selectedNode?: GraphNode | null;
  onSelectNode?: (node: GraphNode) => void;
  divergenceDiff?: TopologicalDivergenceDiff | null;
  showDiffHeatmap?: boolean;
  bannerLabel?: string;
  initialCamera?: { x: number; y: number; k: number } | null;
  onCameraChange?: (cam: { x: number; y: number; k: number }) => void;
}

const GROUP_COLORS = ['#38bdf8', '#818cf8', '#34d399', '#fbbf24', '#f472b6', '#22d3ee'];

export const HighScaleCanvas2D: React.FC<HighScaleCanvas2DProps> = ({
  nodes,
  links,
  selectedNode,
  onSelectNode,
  divergenceDiff,
  showDiffHeatmap = false,
  bannerLabel,
  initialCamera = null,
  onCameraChange
}) => {
  const containerRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const quadtreeRef = useRef<SpatialQuadtree>(new SpatialQuadtree());
  const cameraRef = useRef({ x: 0, y: 0, k: 0.72 });
  const dragRef = useRef<{
    mode: 'none' | 'pan' | 'node';
    startX: number;
    startY: number;
    camStartX: number;
    camStartY: number;
    nodeId: string | null;
  }>({ mode: 'none', startX: 0, startY: 0, camStartX: 0, camStartY: 0, nodeId: null });
  const hoveredIdRef = useRef<string | null>(null);
  const nodeIndexMapRef = useRef<Map<string, number>>(new Map());
  const [hudStats, setHudStats] = useState({ visibleNodes: 0, visibleLabels: 0, fps: 60 });

  const nodesRef = useRef(nodes);
  const linksRef = useRef(links);
  const selectedIdRef = useRef<string | null>(selectedNode?.id ?? null);
  const diffRef = useRef(divergenceDiff);
  const showDiffRef = useRef(showDiffHeatmap);
  nodesRef.current = nodes;
  linksRef.current = links;
  selectedIdRef.current = selectedNode?.id ?? null;
  diffRef.current = divergenceDiff;
  showDiffRef.current = showDiffHeatmap;

  useEffect(() => {
    const idxMap = new Map<string, number>();
    nodes.forEach((n, i) => idxMap.set(n.id, i));
    nodeIndexMapRef.current = idxMap;

    const rect = containerRef.current?.getBoundingClientRect();
    const w = rect?.width || 1200;
    const h = rect?.height || 800;
    if (initialCamera && Number.isFinite(initialCamera.k) && initialCamera.k > 0) {
      cameraRef.current = { x: initialCamera.x, y: initialCamera.y, k: initialCamera.k };
    } else {
      cameraRef.current = { x: w * 0.5, y: h * 0.5, k: nodes.length > 800 ? 0.35 : 0.72 };
    }

    physicsEngine.init(nodes, links, w, h);
    physicsEngine.start(() => {
      // Zero React reconciliation on physics ticks; canvas reads frontBuffer in RAF
    });
    return () => {
      physicsEngine.stop();
    };
  }, [nodes, links]);

  useEffect(() => {
    const canvas = canvasRef.current;
    const container = containerRef.current;
    if (!canvas || !container) return;

    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    let width = container.clientWidth || 1200;
    let height = container.clientHeight || 800;

    const resize = () => {
      width = container.clientWidth || 1200;
      height = container.clientHeight || 800;
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      canvas.width = Math.max(1, Math.floor(width * dpr));
      canvas.height = Math.max(1, Math.floor(height * dpr));
      canvas.style.width = `${width}px`;
      canvas.style.height = `${height}px`;
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    };
    resize();

    const ro = new ResizeObserver(resize);
    ro.observe(container);

    let rafId = 0;
    let lastHudUpdate = 0;
    let frameCount = 0;
    let fpsAccumStart = performance.now();

    const render = (now: number) => {
      frameCount++;
      const currentNodes = nodesRef.current;
      const currentLinks = linksRef.current;
      const frontBuf = physicsEngine.getFrontBuffer();
      const cam = cameraRef.current;
      const k = cam.k;

      ctx.fillStyle = '#020617';
      ctx.fillRect(0, 0, width, height);

      const invK = 1 / Math.max(0.05, k);
      const wx0 = -cam.x * invK - 60;
      const wy0 = -cam.y * invK - 60;
      const wx1 = (width - cam.x) * invK + 60;
      const wy1 = (height - cam.y) * invK + 60;

      const points: SpatialPoint[] = new Array(currentNodes.length);
      const nodeCoordsX = new Float32Array(currentNodes.length);
      const nodeCoordsY = new Float32Array(currentNodes.length);

      for (let i = 0; i < currentNodes.length; i++) {
        const n = currentNodes[i];
        let x = n.x ?? 0;
        let y = n.y ?? 0;
        if (frontBuf && (i + 1) * PHYSICS_STRIDE <= frontBuf.length) {
          x = frontBuf[i * PHYSICS_STRIDE];
          y = frontBuf[i * PHYSICS_STRIDE + 1];
        }
        nodeCoordsX[i] = x;
        nodeCoordsY[i] = y;
        const r = Math.max(4, Math.min(20, (n.strength || 0.7) * 14));
        points[i] = { id: n.id, index: i, x, y, radius: r };
      }

      const qtStart = performance.now();
      quadtreeRef.current.rebuild(points);
      const visiblePoints = quadtreeRef.current.queryRange({ x0: wx0, y0: wy0, x1: wx1, y1: wy1 });
      const qtLatency = performance.now() - qtStart;

      const visibleSet = new Set<number>();
      for (let i = 0; i < visiblePoints.length; i++) visibleSet.add(visiblePoints[i].index);

      ctx.save();
      ctx.translate(cam.x, cam.y);
      ctx.scale(k, k);

      const idxMap = nodeIndexMapRef.current;
      const diff = showDiffRef.current ? diffRef.current : null;

      ctx.lineWidth = Math.max(0.5, 1 / Math.max(0.4, k));
      ctx.beginPath();
      ctx.strokeStyle = 'rgba(56, 189, 248, 0.22)';
      for (let i = 0; i < currentLinks.length; i++) {
        const l = currentLinks[i];
        const sId = typeof l.source === 'string' ? l.source : l.source.id;
        const tId = typeof l.target === 'string' ? l.target : l.target.id;
        const si = idxMap.get(sId);
        const ti = idxMap.get(tId);
        if (si === undefined || ti === undefined || si === ti) continue;
        if (!visibleSet.has(si) && !visibleSet.has(ti)) continue;
        ctx.moveTo(nodeCoordsX[si], nodeCoordsY[si]);
        ctx.lineTo(nodeCoordsX[ti], nodeCoordsY[ti]);
      }
      ctx.stroke();

      // Unified parity chromatic link heatmap trails
      if (diff) {
        for (let i = 0; i < currentLinks.length; i++) {
          const l = currentLinks[i];
          const sId = typeof l.source === 'string' ? l.source : l.source.id;
          const tId = typeof l.target === 'string' ? l.target : l.target.id;
          const item = diff.linkDivergenceMap.get(`${sId}-->${tId}`);
          if (!item || item.status === 'UNCHANGED') continue;
          const si = idxMap.get(sId);
          const ti = idxMap.get(tId);
          if (si === undefined || ti === undefined) continue;
          ctx.save();
          ctx.strokeStyle = item.color;
          ctx.lineWidth = 2.4 / Math.max(0.5, k);
          ctx.setLineDash(DIFF_LINK_DASH[item.status]);
          ctx.beginPath();
          ctx.moveTo(nodeCoordsX[si], nodeCoordsY[si]);
          ctx.lineTo(nodeCoordsX[ti], nodeCoordsY[ti]);
          ctx.stroke();
          ctx.restore();
        }
      }

      const labelBoxes: LabelBox[] = [];

      for (let i = 0; i < visiblePoints.length; i++) {
        const pt = visiblePoints[i];
        const n = currentNodes[pt.index];
        const isSelected = n.id === selectedIdRef.current;
        const isHovered = n.id === hoveredIdRef.current;
        const isHypothetical = n.epistemicStatus === 'HYPOTHETICAL' || Boolean(n.isGhost);
        const diffItem = diff?.nodeDivergenceMap.get(n.id);
        const isEpicenter = diff?.epicenterNodeId === n.id;

        const baseColor = isHypothetical
          ? HYPOTHETICAL_STYLE.stroke
          : diffItem && diffItem.status !== 'UNCHANGED'
          ? diffItem.color
          : GROUP_COLORS[Math.abs(n.group || 0) % GROUP_COLORS.length];

        // Chromatic aura ring for divergent/hypothetical parity
        if ((diffItem && diffItem.status !== 'UNCHANGED') || isHypothetical) {
          const auraR = pt.radius + (diffItem?.heatScore ?? 0.5) * 14;
          ctx.beginPath();
          ctx.arc(pt.x, pt.y, auraR, 0, Math.PI * 2);
          ctx.fillStyle = `${baseColor}26`;
          ctx.fill();
        }

        // Core node circle
        ctx.beginPath();
        ctx.arc(pt.x, pt.y, pt.radius, 0, Math.PI * 2);
        ctx.fillStyle = isHypothetical ? HYPOTHETICAL_STYLE.fillRgba : '#0f172a';
        ctx.fill();

        ctx.setLineDash(isHypothetical ? [...HYPOTHETICAL_STYLE.dash] : []);
        ctx.lineWidth = isSelected || isHovered ? 2.6 : 1.6;
        ctx.strokeStyle = isSelected ? '#ffffff' : baseColor;
        ctx.stroke();
        ctx.setLineDash([]);

        // Epicenter corner-bracket crosshair reticle (matching SVG DivergenceDiffOverlay)
        if (isEpicenter) {
          const hr = pt.radius + (diffItem?.heatScore ?? 0.8) * 14 + EPICENTER_RETICLE.pad * 0.6;
          const arm = EPICENTER_RETICLE.armLength * 0.7;
          ctx.strokeStyle = baseColor;
          ctx.lineWidth = EPICENTER_RETICLE.strokeWidth / Math.max(0.5, k);
          const corners = [
            [-hr, -hr, arm, arm],
            [hr, -hr, -arm, arm],
            [-hr, hr, arm, -arm],
            [hr, hr, -arm, -arm]
          ];
          ctx.beginPath();
          for (const [bx, by, dx, dy] of corners) {
            ctx.moveTo(pt.x + bx + dx, pt.y + by);
            ctx.lineTo(pt.x + bx, pt.y + by);
            ctx.lineTo(pt.x + bx, pt.y + by + dy);
          }
          ctx.stroke();
        }

        if (k >= 0.28 || isSelected || isHovered || isEpicenter) {
          const sx = pt.x * k + cam.x;
          const sy = (pt.y + pt.radius + 10) * k + cam.y;
          const text = isHypothetical ? `[HYP] ${n.label}` : n.label;
          const estW = Math.min(180, text.length * 6.4 + 8);
          const priority = computeLabelPriority({
            isSelected,
            isHovered,
            isEpicenter,
            isHypothetical,
            strength: n.strength
          });
          labelBoxes.push({ id: text, x: sx - estW * 0.5, y: sy - 8, w: estW, h: 16, priority });
        }
      }

      ctx.restore();

      const visibleLabels = cullCollidingLabels(labelBoxes, k > 0.8 ? 140 : 65);
      ctx.font = '600 10.5px ui-sans-serif, system-ui, sans-serif';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      for (let i = 0; i < visibleLabels.length; i++) {
        const lb = visibleLabels[i];
        ctx.fillStyle = 'rgba(2, 6, 23, 0.86)';
        ctx.fillRect(lb.x, lb.y, lb.w, lb.h);
        ctx.fillStyle = lb.id.startsWith('[HYP]') ? HYPOTHETICAL_STYLE.textFill : '#e2e8f0';
        ctx.fillText(lb.id, lb.x + lb.w * 0.5, lb.y + lb.h * 0.5, lb.w - 4);
      }

      if (now - lastHudUpdate > 260) {
        const elapsed = Math.max(1, now - fpsAccumStart);
        const fps = Math.min(120, Math.max(1, Math.round((frameCount * 1000) / elapsed)));
        const physStatus = physicsEngine.getStatus();
        setHudStats({ visibleNodes: visiblePoints.length, visibleLabels: visibleLabels.length, fps });
        telemetryBus.recordPhysicsFrame({
          activeBackend: 'Canvas2D',
          fps,
          quadtreeLatencyMs: qtLatency,
          bufferSwapRateHz: physStatus.lastFps,
          workerRestarts: physStatus.restartCount
        });
        frameCount = 0;
        fpsAccumStart = now;
        lastHudUpdate = now;
      }

      rafId = requestAnimationFrame(render);
    };

    rafId = requestAnimationFrame(render);
    return () => {
      cancelAnimationFrame(rafId);
      ro.disconnect();
    };
  }, []);

  const toWorld = (clientX: number, clientY: number) => {
    const rect = canvasRef.current!.getBoundingClientRect();
    const sx = clientX - rect.left;
    const sy = clientY - rect.top;
    const cam = cameraRef.current;
    return { wx: (sx - cam.x) / cam.k, wy: (sy - cam.y) / cam.k, sx, sy };
  };

  const handlePointerDown = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const { wx, wy } = toWorld(e.clientX, e.clientY);
    const t0 = performance.now();
    const hit = quadtreeRef.current.findNearest(wx, wy, 18 / Math.max(0.2, cameraRef.current.k));
    telemetryBus.recordPhysicsFrame({ quadtreeLatencyMs: performance.now() - t0 });
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      // Synthetic pointer events in tests/touch overlays may not support capture
    }

    if (hit) {
      dragRef.current = {
        mode: 'node',
        startX: e.clientX,
        startY: e.clientY,
        camStartX: cameraRef.current.x,
        camStartY: cameraRef.current.y,
        nodeId: hit.id
      };
      const targetNode = nodesRef.current[hit.index];
      if (targetNode) onSelectNode?.(targetNode);
    } else {
      dragRef.current = {
        mode: 'pan',
        startX: e.clientX,
        startY: e.clientY,
        camStartX: cameraRef.current.x,
        camStartY: cameraRef.current.y,
        nodeId: null
      };
    }
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const drag = dragRef.current;
    if (drag.mode === 'pan') {
      cameraRef.current.x = drag.camStartX + (e.clientX - drag.startX);
      cameraRef.current.y = drag.camStartY + (e.clientY - drag.startY);
      return;
    }
    if (drag.mode === 'node' && drag.nodeId) {
      const { wx, wy } = toWorld(e.clientX, e.clientY);
      physicsEngine.dragNode(drag.nodeId, wx, wy, true);
      return;
    }
    const { wx, wy } = toWorld(e.clientX, e.clientY);
    const hit = quadtreeRef.current.findNearest(wx, wy, 16 / Math.max(0.2, cameraRef.current.k));
    hoveredIdRef.current = hit?.id ?? null;
  };

  const handlePointerUp = () => {
    if (dragRef.current.mode === 'node' && dragRef.current.nodeId) {
      physicsEngine.releaseNode(dragRef.current.nodeId);
    }
    if (dragRef.current.mode === 'pan') {
      onCameraChange?.({ ...cameraRef.current });
    }
    dragRef.current.mode = 'none';
    dragRef.current.nodeId = null;
  };

  const handleWheel = (e: React.WheelEvent<HTMLCanvasElement>) => {
    e.preventDefault();
    const { wx, wy, sx, sy } = toWorld(e.clientX, e.clientY);
    const factor = e.deltaY > 0 ? 0.9 : 1.1;
    const nextK = Math.max(0.08, Math.min(4.0, cameraRef.current.k * factor));
    cameraRef.current.k = nextK;
    cameraRef.current.x = sx - wx * nextK;
    cameraRef.current.y = sy - wy * nextK;
    onCameraChange?.({ ...cameraRef.current });
  };

  return (
    <div
      ref={containerRef}
      data-testid="high-scale-canvas-2d"
      className="relative w-full h-full bg-[#020617] overflow-hidden select-none"
    >
      <canvas
        ref={canvasRef}
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerUp}
        onPointerCancel={handlePointerUp}
        onWheel={handleWheel}
        className="w-full h-full block cursor-grab active:cursor-grabbing"
      />
      <div className="pointer-events-none absolute bottom-16 left-4 flex items-center gap-2 px-3 py-1.5 rounded-lg bg-slate-950/90 border border-slate-800 text-[10px] font-mono text-slate-300 shadow-xl">
        <span className="text-sky-400 font-bold">{bannerLabel || 'CANVAS 2D · QUADTREE LOD'}</span>
        <span>·</span>
        <span>{hudStats.visibleNodes}/{nodes.length} nodes</span>
        <span>·</span>
        <span>{hudStats.visibleLabels} labels</span>
        <span>·</span>
        <span className="text-emerald-400">{hudStats.fps} FPS</span>
      </div>
    </div>
  );
};

export default HighScaleCanvas2D;
