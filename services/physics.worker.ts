/**
 * Knowledge Exploder - Barnes-Hut O(N log N) Web Worker Force Physics Engine
 * Supports zero-copy ping-pong Transferable Float32Array buffers, incremental
 * TOPOLOGY_DIFF updates, tickId heartbeat telemetry, and finite numerical guards.
 */

import { PHYSICS_STRIDE, stepBarnesHutPhysics } from './barnesHutSolver';

let positions: Float32Array | null = null;
let linkIndices: Int32Array | null = null;
let linkParams: Float32Array | null = null;
let nodeCount = 0;
let linkCount = 0;

let width = 1200;
let height = 800;
let friction = 0.88;
let repulsion = -520;
let centerStrength = 0.04;
let topologyRevision = 0;

self.onmessage = (e: MessageEvent) => {
  const data = e.data;
  if (!data || typeof data !== 'object') return;

  switch (data.type) {
    case 'INIT': {
      nodeCount = Math.max(0, Number(data.nodeCount) || 0);
      linkCount = Math.max(0, Number(data.linkCount) || 0);
      positions = data.positionsBuffer instanceof ArrayBuffer ? new Float32Array(data.positionsBuffer) : null;
      linkIndices = data.linkIndicesBuffer instanceof ArrayBuffer ? new Int32Array(data.linkIndicesBuffer) : new Int32Array(0);
      linkParams = data.linkParamsBuffer instanceof ArrayBuffer ? new Float32Array(data.linkParamsBuffer) : new Float32Array(0);
      width = Number.isFinite(data.width) && data.width > 0 ? data.width : 1200;
      height = Number.isFinite(data.height) && data.height > 0 ? data.height : 800;
      topologyRevision = Number(data.topologyRevision) || 0;
      if (data.config) {
        if (Number.isFinite(data.config.repulsion)) repulsion = data.config.repulsion;
        if (Number.isFinite(data.config.friction)) friction = data.config.friction;
        if (Number.isFinite(data.config.centerStrength)) centerStrength = data.config.centerStrength;
      }
      break;
    }

    case 'TOPOLOGY_DIFF': {
      if (data.linkIndicesBuffer instanceof ArrayBuffer && data.linkParamsBuffer instanceof ArrayBuffer) {
        linkIndices = new Int32Array(data.linkIndicesBuffer);
        linkParams = new Float32Array(data.linkParamsBuffer);
        linkCount = Math.max(0, Number(data.linkCount) || Math.floor(linkIndices.length / 2));
      }
      if (typeof data.nodeCount === 'number' && data.nodeCount >= 0) {
        nodeCount = data.nodeCount;
      }
      if (data.positionsBuffer instanceof ArrayBuffer) {
        positions = new Float32Array(data.positionsBuffer);
      }
      topologyRevision = Number(data.topologyRevision) || topologyRevision + 1;
      break;
    }

    case 'STEP': {
      const tickId = Number(data.tickId) || 0;
      if (data.positionsBuffer instanceof ArrayBuffer) {
        positions = new Float32Array(data.positionsBuffer);
      }
      if (!positions || nodeCount === 0) {
        (self as unknown as Worker).postMessage({
          type: 'TICK',
          tickId,
          nodeCount: 0,
          topologyRevision,
          finiteGuardPassed: true,
          sanitizedCount: 0,
          stepDurationMs: 0,
          positionsBuffer: new ArrayBuffer(0)
        });
        return;
      }

      const start = performance.now();
      const steps = Math.max(1, Math.min(4, Number(data.iterations) || 1));
      let finiteGuardPassed = true;
      let sanitizedCount = 0;

      for (let s = 0; s < steps; s++) {
        const res = stepBarnesHutPhysics({
          positions,
          nodeCount,
          linkIndices,
          linkParams,
          linkCount,
          width,
          height,
          repulsion,
          friction,
          centerStrength
        });
        if (!res.finiteGuardPassed) finiteGuardPassed = false;
        sanitizedCount += res.sanitizedCount;
      }

      const stepDurationMs = performance.now() - start;
      const outBuffer = positions.buffer;
      (self as unknown as Worker).postMessage(
        {
          type: 'TICK',
          tickId,
          nodeCount,
          topologyRevision,
          finiteGuardPassed,
          sanitizedCount,
          stepDurationMs,
          positionsBuffer: outBuffer
        },
        [outBuffer]
      );
      break;
    }

    case 'DRAG': {
      if (!positions) return;
      const { index, x, y, pinned } = data;
      if (typeof index === 'number' && index >= 0 && index < nodeCount && Number.isFinite(x) && Number.isFinite(y)) {
        const off = index * PHYSICS_STRIDE;
        positions[off] = x;
        positions[off + 1] = y;
        positions[off + 2] = 0;
        positions[off + 3] = 0;
        positions[off + 4] = pinned ? x : NaN;
        positions[off + 5] = pinned ? y : NaN;
      }
      break;
    }

    case 'PING': {
      (self as unknown as Worker).postMessage({
        type: 'PONG',
        timestamp: Date.now(),
        topologyRevision,
        nodeCount
      });
      break;
    }

    case 'CONFIG': {
      if (Number.isFinite(data.width) && data.width > 0) width = data.width;
      if (Number.isFinite(data.height) && data.height > 0) height = data.height;
      if (Number.isFinite(data.repulsion)) repulsion = data.repulsion;
      if (Number.isFinite(data.friction)) friction = data.friction;
      if (Number.isFinite(data.centerStrength)) centerStrength = data.centerStrength;
      break;
    }
  }
};

export {};
