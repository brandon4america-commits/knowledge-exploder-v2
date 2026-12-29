/**
 * Knowledge Exploder - Unified Off-Thread Barnes-Hut Physics Pipeline (v3.0)
 * - Fixes the v2.6 silent WebGPU drop-through bug (no longer claims WebGPU when falling back).
 * - Double-buffered ping-pong Transferable Float32Array pool (zero per-frame GC allocation).
 * - Incremental topology diffing for minor node/edge mutations.
 * - Crash/hang watchdog with automatic worker restart & bounded local Barnes-Hut recovery.
 */

import { GraphNode, GraphLink } from '../types';
import { PHYSICS_STRIDE, stepBarnesHutPhysics } from './barnesHutSolver';
import { sanitizeGraphTopology, validateWorkerTickPayload, finiteOr } from './graphGuards';
import { degradedModeRegistry } from './degradedModeRegistry';
import { telemetryBus } from './telemetryBus';

export type PhysicsEngineType = 'Web Worker Off-Thread' | 'Memory Fallback';

export interface PhysicsConfig {
  repulsion?: number;
  friction?: number;
  centerStrength?: number;
  width?: number;
  height?: number;
}

export interface PhysicsEngineStatus {
  engineType: PhysicsEngineType;
  isRunning: boolean;
  nodeCount: number;
  linkCount: number;
  lastFps: number;
  topologyRevision: number;
  restartCount: number;
  watchdogTripped: boolean;
  lastStepDurationMs: number;
}

const WATCHDOG_TIMEOUT_MS = 1800;
const MAX_WORKER_RESTARTS = 2;

export class AcceleratedPhysicsEngine {
  private engineType: PhysicsEngineType = 'Memory Fallback';
  private worker: Worker | null = null;
  private isRunning = false;
  private nodes: GraphNode[] = [];
  private links: GraphLink[] = [];
  private nodeIndexMap = new Map<string, number>();
  private lastTopologyKeySet = new Set<string>();
  private lastLinkKeySet = new Set<string>();
  private topologyRevision = 0;

  private width = 1200;
  private height = 800;
  private config: PhysicsConfig = {};

  // Double-buffered ping-pong Transferable pool
  private frontBuffer: Float32Array | null = null;
  private backBuffer: Float32Array | null = null;
  private checkpointBuffer: Float32Array | null = null;
  private linkIndicesBuffer: Int32Array | null = null;
  private linkParamsBuffer: Float32Array | null = null;

  private onTickCallback: ((positions: Float32Array) => void) | null = null;
  private animFrameId: number | null = null;
  private lastTickTime = performance.now();
  private currentFps = 60;
  private lastStepDurationMs = 0;

  // Watchdog recovery state
  private pendingTickId = 0;
  private watchdogTimer: ReturnType<typeof setTimeout> | null = null;
  private restartCount = 0;
  private watchdogTripped = false;
  private bufferInFlight = false;

  constructor() {
    this.initWorker();
  }

  private initWorker(): void {
    if (typeof Worker === 'undefined') {
      this.engineType = 'Memory Fallback';
      return;
    }

    try {
      this.worker = new Worker(new URL('./physics.worker.ts', import.meta.url), {
        type: 'module'
      });
      this.worker.onmessage = this.handleWorkerMessage.bind(this);
      this.worker.onerror = err => {
        this.handleWorkerFailure(`Worker error: ${err?.message || 'runtime fault'}`);
      };
      this.engineType = 'Web Worker Off-Thread';
    } catch {
      this.worker = null;
      this.engineType = 'Memory Fallback';
      degradedModeRegistry.setDegraded({
        subsystem: 'physics',
        severity: 'warning',
        label: 'Local Physics',
        reason: 'Web Worker unavailable; running bounded local Barnes-Hut solver.'
      });
    }
  }

  private clearWatchdog(): void {
    if (this.watchdogTimer !== null) {
      clearTimeout(this.watchdogTimer);
      this.watchdogTimer = null;
    }
  }

  private armWatchdog(tickId: number): void {
    this.clearWatchdog();
    this.watchdogTimer = setTimeout(() => {
      if (this.isRunning && this.bufferInFlight && this.pendingTickId === tickId) {
        this.handleWorkerFailure(`Worker tick #${tickId} exceeded ${WATCHDOG_TIMEOUT_MS}ms watchdog timeout`);
      }
    }, WATCHDOG_TIMEOUT_MS);
  }

  private handleWorkerFailure(reason: string): void {
    this.clearWatchdog();
    this.bufferInFlight = false;
    this.watchdogTripped = true;

    if (this.worker) {
      try {
        this.worker.terminate();
      } catch {
        // Ignore termination failure
      }
      this.worker = null;
    }

    // Restore last validated finite checkpoint
    if (this.checkpointBuffer && this.frontBuffer && this.checkpointBuffer.length === this.frontBuffer.length) {
      this.frontBuffer.set(this.checkpointBuffer);
      this.backBuffer = new Float32Array(this.checkpointBuffer);
    }

    if (this.restartCount < MAX_WORKER_RESTARTS) {
      this.restartCount += 1;
      telemetryBus.logWatchdog('restart', `Worker restarted (${this.restartCount}/${MAX_WORKER_RESTARTS}): ${reason}`);
      telemetryBus.recordPhysicsFrame({ workerRestarts: this.restartCount });
      degradedModeRegistry.setDegraded({
        subsystem: 'physics',
        severity: 'info',
        label: `Worker Recovered (${this.restartCount}/${MAX_WORKER_RESTARTS})`,
        reason
      });
      this.initWorker();
      if (this.worker && this.engineType === 'Web Worker Off-Thread' && this.frontBuffer) {
        this.pushFullInitToWorker();
        if (this.isRunning) {
          this.requestWorkerStep();
        }
        return;
      }
    }

    // Trip circuit breaker to bounded local Barnes-Hut stepper
    this.engineType = 'Memory Fallback';
    telemetryBus.logWatchdog('fallback', `Circuit breaker tripped to local Barnes-Hut: ${reason}`);
    degradedModeRegistry.setDegraded({
      subsystem: 'physics',
      severity: 'warning',
      label: 'Local Physics Fallback',
      reason: `Worker circuit breaker tripped after ${this.restartCount} restart(s): ${reason}`
    });
    if (this.isRunning) {
      this.startMemoryLoop();
    }
  }

  public getStatus(): PhysicsEngineStatus {
    return {
      engineType: this.engineType,
      isRunning: this.isRunning,
      nodeCount: this.nodes.length,
      linkCount: this.links.length,
      lastFps: Math.round(this.currentFps),
      topologyRevision: this.topologyRevision,
      restartCount: this.restartCount,
      watchdogTripped: this.watchdogTripped,
      lastStepDurationMs: Number(this.lastStepDurationMs.toFixed(2))
    };
  }

  /** Zero-copy access to the active front position buffer for Canvas2D / Instanced 3D renderers. */
  public getFrontBuffer(): Float32Array | null {
    return this.frontBuffer;
  }

  public init(
    rawNodes: GraphNode[],
    rawLinks: GraphLink[],
    width: number,
    height: number,
    config?: PhysicsConfig
  ): void {
    const sanitized = sanitizeGraphTopology(rawNodes, rawLinks, false);
    this.width = Number.isFinite(width) && width > 10 ? width : 1200;
    this.height = Number.isFinite(height) && height > 10 ? height : 800;
    if (config) this.config = { ...this.config, ...config };

    const nextNodeIds = new Set(sanitized.nodes.map(n => n.id));
    const nextLinkKeys = new Set(
      sanitized.links.map(l => {
        const s = typeof l.source === 'string' ? l.source : l.source.id;
        const t = typeof l.target === 'string' ? l.target : l.target.id;
        return s < t ? `${s}__${t}` : `${t}__${s}`;
      })
    );

    const sameNodeCount = nextNodeIds.size === this.lastTopologyKeySet.size;
    let sameNodes = sameNodeCount;
    if (sameNodes) {
      for (const id of nextNodeIds) {
        if (!this.lastTopologyKeySet.has(id)) {
          sameNodes = false;
          break;
        }
      }
    }

    let sameLinks = nextLinkKeys.size === this.lastLinkKeySet.size;
    if (sameLinks) {
      for (const k of nextLinkKeys) {
        if (!this.lastLinkKeySet.has(k)) {
          sameLinks = false;
          break;
        }
      }
    }

    const canSendLinkOnlyDiff =
      sameNodes &&
      !sameLinks &&
      this.frontBuffer !== null &&
      this.frontBuffer.length === sanitized.nodes.length * PHYSICS_STRIDE &&
      this.engineType === 'Web Worker Off-Thread' &&
      this.worker !== null &&
      !this.bufferInFlight;

    this.nodes = sanitized.nodes;
    this.links = sanitized.links;
    this.lastTopologyKeySet = nextNodeIds;
    this.lastLinkKeySet = nextLinkKeys;
    this.topologyRevision += 1;

    this.nodeIndexMap.clear();
    this.nodes.forEach((n, idx) => this.nodeIndexMap.set(n.id, idx));

    // Rebuild compact typed link buffers
    this.linkIndicesBuffer = new Int32Array(this.links.length * 2);
    this.linkParamsBuffer = new Float32Array(this.links.length * 2);
    this.links.forEach((l, idx) => {
      const sId = typeof l.source === 'string' ? l.source : l.source.id;
      const tId = typeof l.target === 'string' ? l.target : l.target.id;
      this.linkIndicesBuffer![idx * 2] = this.nodeIndexMap.get(sId) ?? -1;
      this.linkIndicesBuffer![idx * 2 + 1] = this.nodeIndexMap.get(tId) ?? -1;
      this.linkParamsBuffer![idx * 2] = 140;
      this.linkParamsBuffer![idx * 2 + 1] = finiteOr(l.strength, 0.6);
    });

    if (canSendLinkOnlyDiff) {
      // Incremental topology diff: keep existing ping-pong position pool intact
      this.worker!.postMessage({
        type: 'TOPOLOGY_DIFF',
        nodeCount: this.nodes.length,
        linkCount: this.links.length,
        topologyRevision: this.topologyRevision,
        linkIndicesBuffer: this.linkIndicesBuffer.buffer.slice(0),
        linkParamsBuffer: this.linkParamsBuffer.buffer.slice(0)
      });
      return;
    }

    // Allocate fresh double-buffered ping-pong pool
    const count = this.nodes.length;
    const nextFront = new Float32Array(count * PHYSICS_STRIDE);

    this.nodes.forEach((n, idx) => {
      const off = idx * PHYSICS_STRIDE;
      const deterministicAngle = (idx * 2.399963229728653) % (Math.PI * 2);
      const deterministicRadius = Math.sqrt(idx + 1) * 18;
      nextFront[off] = finiteOr(n.x, this.width * 0.5 + Math.cos(deterministicAngle) * deterministicRadius);
      nextFront[off + 1] = finiteOr(n.y, this.height * 0.5 + Math.sin(deterministicAngle) * deterministicRadius);
      nextFront[off + 2] = finiteOr(n.vx, 0);
      nextFront[off + 3] = finiteOr(n.vy, 0);
      nextFront[off + 4] = n.fx !== null && n.fx !== undefined && Number.isFinite(n.fx) ? n.fx : NaN;
      nextFront[off + 5] = n.fy !== null && n.fy !== undefined && Number.isFinite(n.fy) ? n.fy : NaN;
      nextFront[off + 6] = Math.max(0.25, finiteOr(n.strength, 1.0));
      nextFront[off + 7] = finiteOr(n.group, 0);
    });

    this.frontBuffer = nextFront;
    this.backBuffer = new Float32Array(nextFront);
    this.checkpointBuffer = new Float32Array(nextFront);
    this.bufferInFlight = false;

    if (this.worker && this.engineType === 'Web Worker Off-Thread') {
      this.pushFullInitToWorker();
    }
  }

  private pushFullInitToWorker(): void {
    if (!this.worker || !this.frontBuffer || !this.linkIndicesBuffer || !this.linkParamsBuffer) return;
    try {
      this.worker.postMessage({
        type: 'INIT',
        nodeCount: this.nodes.length,
        linkCount: this.links.length,
        topologyRevision: this.topologyRevision,
        positionsBuffer: this.frontBuffer.buffer.slice(0),
        linkIndicesBuffer: this.linkIndicesBuffer.buffer.slice(0),
        linkParamsBuffer: this.linkParamsBuffer.buffer.slice(0),
        width: this.width,
        height: this.height,
        config: this.config
      });
    } catch {
      this.handleWorkerFailure('Failed to post INIT payload to physics worker');
    }
  }

  public start(onTick: (positions: Float32Array) => void): void {
    this.onTickCallback = onTick;
    this.isRunning = true;
    this.lastTickTime = performance.now();

    if (this.engineType === 'Web Worker Off-Thread' && this.worker) {
      this.requestWorkerStep();
    } else {
      this.startMemoryLoop();
    }
  }

  public stop(): void {
    this.isRunning = false;
    this.clearWatchdog();
    if (this.animFrameId !== null) {
      cancelAnimationFrame(this.animFrameId);
      this.animFrameId = null;
    }
  }

  public dragNode(nodeId: string, x: number, y: number, pinned = false): void {
    if (!Number.isFinite(x) || !Number.isFinite(y)) return;
    const idx = this.nodeIndexMap.get(nodeId);
    if (idx === undefined) return;

    if (this.frontBuffer && (idx + 1) * PHYSICS_STRIDE <= this.frontBuffer.length) {
      const off = idx * PHYSICS_STRIDE;
      this.frontBuffer[off] = x;
      this.frontBuffer[off + 1] = y;
      this.frontBuffer[off + 2] = 0;
      this.frontBuffer[off + 3] = 0;
      this.frontBuffer[off + 4] = pinned ? x : NaN;
      this.frontBuffer[off + 5] = pinned ? y : NaN;
    }

    if (this.worker && this.engineType === 'Web Worker Off-Thread') {
      this.worker.postMessage({ type: 'DRAG', index: idx, x, y, pinned });
    }
  }

  public releaseNode(nodeId: string): void {
    const idx = this.nodeIndexMap.get(nodeId);
    if (idx === undefined) return;

    let x = 0;
    let y = 0;
    if (this.frontBuffer && (idx + 1) * PHYSICS_STRIDE <= this.frontBuffer.length) {
      const off = idx * PHYSICS_STRIDE;
      this.frontBuffer[off + 4] = NaN;
      this.frontBuffer[off + 5] = NaN;
      x = this.frontBuffer[off];
      y = this.frontBuffer[off + 1];
    }

    if (this.worker && this.engineType === 'Web Worker Off-Thread') {
      this.worker.postMessage({ type: 'DRAG', index: idx, x, y, pinned: false });
    }
  }

  private handleWorkerMessage(e: MessageEvent): void {
    if (!this.isRunning) return;
    const data = e.data;
    if (!data || data.type !== 'TICK') return;

    this.clearWatchdog();
    this.bufferInFlight = false;

    // Ignore stale ticks from before a restart/init
    if (typeof data.tickId === 'number' && data.tickId !== this.pendingTickId) {
      return;
    }

    const validation = validateWorkerTickPayload(data, this.nodes.length, PHYSICS_STRIDE);
    if (!validation.ok || !validation.data) {
      this.handleWorkerFailure(validation.errors[0] || 'Invalid worker tick payload');
      return;
    }

    const now = performance.now();
    const dt = now - this.lastTickTime;
    this.lastTickTime = now;
    if (dt > 0) this.currentFps = this.currentFps * 0.8 + (1000 / dt) * 0.2;
    this.lastStepDurationMs = finiteOr(data.stepDurationMs, 0);

    // Ping-pong swap: incoming transferred buffer becomes active frontBuffer
    const returned = new Float32Array(validation.data.positionsBuffer);
    this.backBuffer = this.frontBuffer;
    this.frontBuffer = returned;

    if (validation.data.finiteGuardPassed && this.checkpointBuffer && this.checkpointBuffer.length === returned.length) {
      this.checkpointBuffer.set(returned);
    }

    this.syncNodesFromBuffer(returned);
    telemetryBus.recordPhysicsFrame({
      fps: this.currentFps,
      bufferSwapRateHz: this.currentFps,
      workerRestarts: this.restartCount
    });

    if (this.onTickCallback) {
      this.onTickCallback(returned);
    }

    if (this.isRunning) {
      this.animFrameId = requestAnimationFrame(() => this.requestWorkerStep());
    }
  }

  private syncNodesFromBuffer(buf: Float32Array): void {
    const count = Math.min(this.nodes.length, Math.floor(buf.length / PHYSICS_STRIDE));
    for (let i = 0; i < count; i++) {
      const off = i * PHYSICS_STRIDE;
      const n = this.nodes[i];
      n.x = buf[off];
      n.y = buf[off + 1];
      n.vx = buf[off + 2];
      n.vy = buf[off + 3];
    }
  }

  private requestWorkerStep(): void {
    if (!this.worker || !this.isRunning || !this.frontBuffer || this.bufferInFlight) return;
    if (!this.backBuffer || this.backBuffer.length !== this.frontBuffer.length) {
      this.backBuffer = new Float32Array(this.frontBuffer);
    } else {
      // Copy latest front state (including any synchronous drag mutations) into reusable backBuffer
      this.backBuffer.set(this.frontBuffer);
    }

    try {
      this.pendingTickId += 1;
      const tickId = this.pendingTickId;
      const transferable = this.backBuffer.buffer;
      this.bufferInFlight = true;
      this.backBuffer = null;
      this.armWatchdog(tickId);

      this.worker.postMessage(
        {
          type: 'STEP',
          tickId,
          iterations: 1,
          positionsBuffer: transferable
        },
        [transferable]
      );
    } catch (err) {
      this.handleWorkerFailure(err instanceof Error ? err.message : 'Transferable buffer post failed');
    }
  }

  private startMemoryLoop = (): void => {
    const loop = () => {
      if (!this.isRunning) return;

      const now = performance.now();
      const dt = now - this.lastTickTime;
      this.lastTickTime = now;
      if (dt > 0) this.currentFps = this.currentFps * 0.8 + (1000 / dt) * 0.2;

      if (this.frontBuffer) {
        const start = performance.now();
        stepBarnesHutPhysics({
          positions: this.frontBuffer,
          nodeCount: this.nodes.length,
          linkIndices: this.linkIndicesBuffer,
          linkParams: this.linkParamsBuffer,
          linkCount: this.links.length,
          width: this.width,
          height: this.height,
          repulsion: this.config.repulsion,
          friction: this.config.friction,
          centerStrength: this.config.centerStrength
        });
        this.lastStepDurationMs = performance.now() - start;
        this.syncNodesFromBuffer(this.frontBuffer);
        telemetryBus.recordPhysicsFrame({
          fps: this.currentFps,
          bufferSwapRateHz: this.currentFps,
          workerRestarts: this.restartCount
        });
        if (this.onTickCallback) {
          this.onTickCallback(this.frontBuffer);
        }
      }

      this.animFrameId = requestAnimationFrame(loop);
    };

    this.animFrameId = requestAnimationFrame(loop);
  };

  public destroy(): void {
    this.stop();
    this.clearWatchdog();
    if (this.worker) {
      this.worker.terminate();
      this.worker = null;
    }
  }
}

export const physicsEngine = new AcceleratedPhysicsEngine();
