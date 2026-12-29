/**
 * Live Engine Observability & Telemetry Ring Bus (Graphiverse v3.2)
 * Fixed-capacity ring buffers updated directly by physics, renderer, counterfactual,
 * multi-agent debate, storage quota/compaction, and CRDT reconciliation engines
 * with zero per-frame React reconciliation overhead.
 */

export interface WatchdogLogEvent {
  timestamp: number;
  level: 'heartbeat' | 'warn' | 'restart' | 'fallback';
  message: string;
}

export interface ClampedEdgeEntry {
  sourceId: string;
  targetId: string;
  clampedNodeId: string;
  reason: string;
}

export interface DebateTelemetrySnapshot {
  round: number;
  maxRounds: number;
  deltaConsensus: number;
  epsilon: number;
  oscillationHits: number;
  tokensUsed: number;
  tokenBudget: number;
  subgraphNodes: number;
  subgraphBudget: number;
  terminationReason: string;
  lastRoundLatencyMs: number;
  citationCacheHits: number;
  citationCacheMisses: number;
  streamingCompleted: number;
  streamingTotal: number;
  consensusHistory: number[];
  deltaHistory: number[];
}

export interface CounterfactualTelemetrySnapshot {
  iterations: number;
  maxIterations: number;
  lastResidual: number;
  tolerance: number;
  converged: boolean;
  terminationReason: string;
  residualHistory: number[];
  clampedEdges: ClampedEdgeEntry[];
}

export interface PhysicsRendererTelemetrySnapshot {
  activeBackend: 'WebGL' | 'Canvas2D' | 'SVG';
  modeOverride: 'AUTO' | 'SVG' | 'CANVAS_2D';
  switchCount: number;
  lastSwitchReason: string;
  fps: number;
  fpsHistory: number[];
  quadtreeLatencyMs: number;
  bufferSwapRateHz: number;
  workerRestarts: number;
  lastHeartbeatMs: number;
  watchdogLog: WatchdogLogEvent[];
}

export interface StorageIntegrityTelemetrySnapshot {
  backend: 'IndexedDB' | 'localStorage-LRU' | 'memory';
  usedBytes: number;
  quotaBytes: number;
  utilizationPct: number;
  evictedCheckpoints: number;
  compactedCount: number;
  activeHashAlgorithm: 'SHA-256' | 'FNV1A-64';
  crdtLamport: number;
  crdtMergedCount: number;
  crdtTombstonesPruned: number;
  lastReconciledAt: number | null;
}

export interface SystemTelemetrySnapshot {
  debate: DebateTelemetrySnapshot;
  counterfactual: CounterfactualTelemetrySnapshot;
  physics: PhysicsRendererTelemetrySnapshot;
  storage: StorageIntegrityTelemetrySnapshot;
}

const MAX_SERIES = 60;
const MAX_LOGS = 20;

function pushBounded(arr: number[], value: number): void {
  if (!Number.isFinite(value)) return;
  arr.push(Number(value.toFixed(4)));
  if (arr.length > MAX_SERIES) arr.shift();
}

class TelemetryBus {
  private debate: DebateTelemetrySnapshot = {
    round: 0,
    maxRounds: 4,
    deltaConsensus: 0,
    epsilon: 0.025,
    oscillationHits: 0,
    tokensUsed: 0,
    tokenBudget: 6000,
    subgraphNodes: 0,
    subgraphBudget: 24,
    terminationReason: 'IDLE',
    lastRoundLatencyMs: 0,
    citationCacheHits: 0,
    citationCacheMisses: 0,
    streamingCompleted: 0,
    streamingTotal: 0,
    consensusHistory: [],
    deltaHistory: []
  };

  private counterfactual: CounterfactualTelemetrySnapshot = {
    iterations: 0,
    maxIterations: 40,
    lastResidual: 0,
    tolerance: 0.001,
    converged: true,
    terminationReason: 'IDLE',
    residualHistory: [],
    clampedEdges: []
  };

  private physics: PhysicsRendererTelemetrySnapshot = {
    activeBackend: 'SVG',
    modeOverride: 'AUTO',
    switchCount: 0,
    lastSwitchReason: 'Initial mount',
    fps: 60,
    fpsHistory: [],
    quadtreeLatencyMs: 0,
    bufferSwapRateHz: 0,
    workerRestarts: 0,
    lastHeartbeatMs: Date.now(),
    watchdogLog: []
  };

  private storage: StorageIntegrityTelemetrySnapshot = {
    backend: 'IndexedDB',
    usedBytes: 0,
    quotaBytes: 0,
    utilizationPct: 0,
    evictedCheckpoints: 0,
    compactedCount: 0,
    activeHashAlgorithm: 'SHA-256',
    crdtLamport: 0,
    crdtMergedCount: 0,
    crdtTombstonesPruned: 0,
    lastReconciledAt: null
  };

  private listeners = new Set<(snap: SystemTelemetrySnapshot) => void>();
  private lastNotify = 0;

  public recordDebateRound(opts: {
    round: number;
    maxRounds: number;
    consensusScore: number;
    deltaConsensus: number;
    epsilon: number;
    oscillationHits: number;
    tokensUsed: number;
    tokenBudget: number;
    subgraphNodes: number;
    subgraphBudget: number;
    terminationReason: string;
    lastRoundLatencyMs?: number;
    citationCacheHits?: number;
    citationCacheMisses?: number;
    streamingCompleted?: number;
    streamingTotal?: number;
  }): void {
    this.debate.round = opts.round;
    this.debate.maxRounds = opts.maxRounds;
    this.debate.deltaConsensus = opts.deltaConsensus;
    this.debate.epsilon = opts.epsilon;
    this.debate.oscillationHits = opts.oscillationHits;
    this.debate.tokensUsed = opts.tokensUsed;
    this.debate.tokenBudget = opts.tokenBudget;
    this.debate.subgraphNodes = opts.subgraphNodes;
    this.debate.subgraphBudget = opts.subgraphBudget;
    this.debate.terminationReason = opts.terminationReason;
    if (typeof opts.lastRoundLatencyMs === 'number' && Number.isFinite(opts.lastRoundLatencyMs)) {
      this.debate.lastRoundLatencyMs = Math.round(opts.lastRoundLatencyMs);
    }
    if (typeof opts.citationCacheHits === 'number') this.debate.citationCacheHits = opts.citationCacheHits;
    if (typeof opts.citationCacheMisses === 'number') this.debate.citationCacheMisses = opts.citationCacheMisses;
    if (typeof opts.streamingCompleted === 'number') this.debate.streamingCompleted = opts.streamingCompleted;
    if (typeof opts.streamingTotal === 'number') this.debate.streamingTotal = opts.streamingTotal;
    pushBounded(this.debate.consensusHistory, opts.consensusScore);
    pushBounded(this.debate.deltaHistory, opts.deltaConsensus);
    this.notify(true);
  }

  public recordDebateStreaming(completed: number, total: number, partialConsensus?: number): void {
    this.debate.streamingCompleted = completed;
    this.debate.streamingTotal = total;
    if (typeof partialConsensus === 'number' && Number.isFinite(partialConsensus)) {
      pushBounded(this.debate.consensusHistory, partialConsensus);
    }
    this.notify(true);
  }

  public recordCounterfactualRun(opts: {
    iterations: number;
    maxIterations: number;
    lastResidual: number;
    tolerance: number;
    converged: boolean;
    terminationReason: string;
    residualSeries: number[];
    clampedEdges: ClampedEdgeEntry[];
  }): void {
    this.counterfactual.iterations = opts.iterations;
    this.counterfactual.maxIterations = opts.maxIterations;
    this.counterfactual.lastResidual = opts.lastResidual;
    this.counterfactual.tolerance = opts.tolerance;
    this.counterfactual.converged = opts.converged;
    this.counterfactual.terminationReason = opts.terminationReason;
    this.counterfactual.residualHistory = opts.residualSeries.slice(-MAX_SERIES);
    this.counterfactual.clampedEdges = opts.clampedEdges.slice(0, 40);
    this.notify(true);
  }

  public recordPhysicsFrame(opts: {
    activeBackend?: 'WebGL' | 'Canvas2D' | 'SVG';
    modeOverride?: 'AUTO' | 'SVG' | 'CANVAS_2D';
    switchCount?: number;
    lastSwitchReason?: string;
    fps?: number;
    quadtreeLatencyMs?: number;
    bufferSwapRateHz?: number;
    workerRestarts?: number;
  }): void {
    if (opts.activeBackend) this.physics.activeBackend = opts.activeBackend;
    if (opts.modeOverride) this.physics.modeOverride = opts.modeOverride;
    if (typeof opts.switchCount === 'number' && Number.isFinite(opts.switchCount)) {
      this.physics.switchCount = opts.switchCount;
    }
    if (opts.lastSwitchReason) this.physics.lastSwitchReason = opts.lastSwitchReason;
    if (typeof opts.fps === 'number' && Number.isFinite(opts.fps)) {
      this.physics.fps = Math.round(opts.fps);
      pushBounded(this.physics.fpsHistory, opts.fps);
    }
    if (typeof opts.quadtreeLatencyMs === 'number' && Number.isFinite(opts.quadtreeLatencyMs)) {
      this.physics.quadtreeLatencyMs = Number(opts.quadtreeLatencyMs.toFixed(3));
    }
    if (typeof opts.bufferSwapRateHz === 'number' && Number.isFinite(opts.bufferSwapRateHz)) {
      this.physics.bufferSwapRateHz = Number(opts.bufferSwapRateHz.toFixed(1));
    }
    if (typeof opts.workerRestarts === 'number' && Number.isFinite(opts.workerRestarts)) {
      this.physics.workerRestarts = opts.workerRestarts;
    }
    this.physics.lastHeartbeatMs = Date.now();
    this.notify(false);
  }

  public recordStorageTelemetry(opts: Partial<StorageIntegrityTelemetrySnapshot>): void {
    if (opts.backend) this.storage.backend = opts.backend;
    if (typeof opts.usedBytes === 'number' && Number.isFinite(opts.usedBytes)) {
      this.storage.usedBytes = Math.max(0, Math.round(opts.usedBytes));
    }
    if (typeof opts.quotaBytes === 'number' && Number.isFinite(opts.quotaBytes)) {
      this.storage.quotaBytes = Math.max(0, Math.round(opts.quotaBytes));
    }
    if (typeof opts.utilizationPct === 'number' && Number.isFinite(opts.utilizationPct)) {
      this.storage.utilizationPct = Number(Math.max(0, Math.min(100, opts.utilizationPct)).toFixed(1));
    }
    if (typeof opts.evictedCheckpoints === 'number') this.storage.evictedCheckpoints = opts.evictedCheckpoints;
    if (typeof opts.compactedCount === 'number') this.storage.compactedCount = opts.compactedCount;
    if (opts.activeHashAlgorithm) this.storage.activeHashAlgorithm = opts.activeHashAlgorithm;
    if (typeof opts.crdtLamport === 'number') this.storage.crdtLamport = opts.crdtLamport;
    if (typeof opts.crdtMergedCount === 'number') this.storage.crdtMergedCount = opts.crdtMergedCount;
    if (typeof opts.crdtTombstonesPruned === 'number') this.storage.crdtTombstonesPruned = opts.crdtTombstonesPruned;
    if (opts.lastReconciledAt !== undefined) this.storage.lastReconciledAt = opts.lastReconciledAt;
    this.notify(true);
  }

  public logWatchdog(level: WatchdogLogEvent['level'], message: string): void {
    this.physics.watchdogLog.push({ timestamp: Date.now(), level, message });
    if (this.physics.watchdogLog.length > MAX_LOGS) this.physics.watchdogLog.shift();
    if (level === 'heartbeat') this.physics.lastHeartbeatMs = Date.now();
    this.notify(level !== 'heartbeat');
  }

  public getSnapshot(): SystemTelemetrySnapshot {
    return {
      debate: {
        ...this.debate,
        consensusHistory: [...this.debate.consensusHistory],
        deltaHistory: [...this.debate.deltaHistory]
      },
      counterfactual: {
        ...this.counterfactual,
        residualHistory: [...this.counterfactual.residualHistory],
        clampedEdges: [...this.counterfactual.clampedEdges]
      },
      physics: {
        ...this.physics,
        fpsHistory: [...this.physics.fpsHistory],
        watchdogLog: [...this.physics.watchdogLog]
      },
      storage: { ...this.storage }
    };
  }

  public subscribe(listener: (snap: SystemTelemetrySnapshot) => void): () => void {
    this.listeners.add(listener);
    listener(this.getSnapshot());
    return () => {
      this.listeners.delete(listener);
    };
  }

  private notify(force: boolean): void {
    const now = Date.now();
    if (!force && now - this.lastNotify < 250) return;
    this.lastNotify = now;
    const snap = this.getSnapshot();
    this.listeners.forEach(fn => {
      try {
        fn(snap);
      } catch {
        // Keep other listeners healthy
      }
    });
  }
}

export const telemetryBus = new TelemetryBus();
