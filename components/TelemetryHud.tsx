/**
 * Unified Real-Time Telemetry & Provenance Integrity Dashboard (Graphiverse v3.2)
 * - Compact always-visible status strip docked cleanly bottom-left (zero overlap with
 *   InsightOverlay, Sovereign Swarm, DegradedModeBanner, or top system notices).
 * - Expands upward into a 4-tab glassmorphic drawer:
 *     Engine | Storage & CRDT | Debate | do(X)
 * - Surfaces live Worker FPS, active backend + hysteresis switch count, storage quota %,
 *   active hash mode (SHA-256 vs FNV1A-64), CRDT Lamport / merge telemetry, and live
 *   provenance ledger hash-chain verification.
 */

import React, { useEffect, useState } from 'react';
import { motion, AnimatePresence } from 'motion/react';
import {
  Activity,
  Cpu,
  Database,
  GitBranch,
  MessageSquare,
  ChevronDown,
  AlertTriangle,
  CheckCircle2,
  ShieldCheck,
  HardDrive
} from 'lucide-react';
import { telemetryBus, SystemTelemetrySnapshot } from '../services/telemetryBus';
import { cn } from '../lib/utils';

interface MiniSparklineProps {
  values: number[];
  color: string;
  threshold?: number;
  height?: number;
}

const MiniSparkline: React.FC<MiniSparklineProps> = ({ values, color, threshold, height = 34 }) => {
  const width = 220;
  if (values.length === 0) {
    return (
      <div
        className="w-full flex items-center justify-center rounded bg-slate-900/60 border border-slate-800/80 text-[9px] font-mono text-slate-500"
        style={{ height }}
      >
        awaiting samples…
      </div>
    );
  }
  const max = Math.max(threshold ?? 0, ...values, 1e-4);
  const min = Math.min(0, ...values);
  const range = Math.max(1e-5, max - min);
  const points = values
    .map((v, i) => {
      const x = values.length === 1 ? width : (i / (values.length - 1)) * width;
      const y = height - ((v - min) / range) * (height - 6) - 3;
      return `${x.toFixed(1)},${y.toFixed(1)}`;
    })
    .join(' ');

  const threshY =
    threshold !== undefined ? height - ((threshold - min) / range) * (height - 6) - 3 : null;

  return (
    <svg
      viewBox={`0 0 ${width} ${height}`}
      className="w-full rounded bg-slate-900/70 border border-slate-800/80"
      style={{ height }}
    >
      {threshY !== null && threshY >= 0 && threshY <= height && (
        <line
          x1={0}
          x2={width}
          y1={threshY}
          y2={threshY}
          stroke="#fbbf24"
          strokeDasharray="3,3"
          strokeWidth={1}
          opacity={0.7}
        />
      )}
      <polyline fill="none" stroke={color} strokeWidth={1.6} points={points} />
    </svg>
  );
};

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

interface TelemetryHudProps {
  defaultOpen?: boolean;
  ledgerCount?: number;
  chainValid?: boolean | null;
  onVerifyChain?: () => void;
  onCompactLedger?: () => void;
}

export const TelemetryHud: React.FC<TelemetryHudProps> = ({
  defaultOpen = false,
  ledgerCount = 0,
  chainValid = true,
  onVerifyChain,
  onCompactLedger
}) => {
  const [open, setOpen] = useState(defaultOpen);
  const [tab, setTab] = useState<'physics' | 'storage' | 'debate' | 'counterfactual'>('physics');
  const [snap, setSnap] = useState<SystemTelemetrySnapshot>(() => telemetryBus.getSnapshot());

  // Always subscribe at low ~4Hz throttled rate so the compact status strip stays live
  useEffect(() => {
    return telemetryBus.subscribe(setSnap);
  }, []);

  const tokenPct = Math.min(
    100,
    snap.debate.tokenBudget > 0 ? Math.round((snap.debate.tokensUsed / snap.debate.tokenBudget) * 100) : 0
  );
  const subgraphPct = Math.min(
    100,
    snap.debate.subgraphBudget > 0
      ? Math.round((snap.debate.subgraphNodes / snap.debate.subgraphBudget) * 100)
      : 0
  );
  const cacheTotal = snap.debate.citationCacheHits + snap.debate.citationCacheMisses;
  const cacheHitPct = cacheTotal > 0 ? Math.round((snap.debate.citationCacheHits / cacheTotal) * 100) : 0;

  return (
    <div className="fixed bottom-[52px] left-4 z-[64] font-mono pointer-events-auto flex flex-col items-start gap-2 max-w-[calc(100vw-2rem)]">
      <AnimatePresence>
        {open && (
          <motion.div
            data-testid="telemetry-hud-drawer"
            initial={{ opacity: 0, y: 16, scale: 0.98 }}
            animate={{ opacity: 1, y: 0, scale: 1 }}
            exit={{ opacity: 0, y: 16, scale: 0.98 }}
            transition={{ duration: 0.16 }}
            className="w-[min(340px,calc(100vw-2rem))] max-h-[62vh] flex flex-col rounded-2xl bg-[#050814]/95 border border-slate-700/80 shadow-[0_20px_50px_rgba(0,0,0,0.85)] backdrop-blur-xl text-slate-100 overflow-hidden"
          >
            {/* Header */}
            <div className="flex items-center justify-between px-3 py-2 border-b border-slate-800/90 bg-slate-950/70">
              <div className="flex items-center gap-1.5 text-[10px] font-bold uppercase tracking-wider text-cyan-300">
                <Activity className="w-3.5 h-3.5" />
                <span>Telemetry & Integrity</span>
              </div>
              <button
                type="button"
                aria-label="Collapse telemetry drawer"
                onClick={() => setOpen(false)}
                className="p-1 rounded hover:bg-slate-800 text-slate-400 hover:text-white cursor-pointer"
              >
                <ChevronDown className="w-3.5 h-3.5" />
              </button>
            </div>

            {/* Tabs */}
            <div className="grid grid-cols-4 border-b border-slate-800 text-[9px] font-bold uppercase">
              {(
                [
                  { id: 'physics', label: 'Engine', icon: <Cpu className="w-3 h-3" /> },
                  { id: 'storage', label: 'Storage', icon: <Database className="w-3 h-3" /> },
                  { id: 'debate', label: 'Debate', icon: <MessageSquare className="w-3 h-3" /> },
                  { id: 'counterfactual', label: 'do(X)', icon: <GitBranch className="w-3 h-3" /> }
                ] as const
              ).map(t => (
                <button
                  key={t.id}
                  type="button"
                  onClick={() => setTab(t.id)}
                  className={cn(
                    'flex items-center justify-center gap-1 py-2 border-b-2 transition-colors cursor-pointer',
                    tab === t.id
                      ? 'border-cyan-400 text-cyan-200 bg-cyan-950/30'
                      : 'border-transparent text-slate-400 hover:text-slate-200'
                  )}
                >
                  {t.icon}
                  <span>{t.label}</span>
                </button>
              ))}
            </div>

            {/* Scrollable Body */}
            <div className="p-3 overflow-y-auto custom-scrollbar space-y-3 text-[10px]">
              {tab === 'physics' && (
                <>
                  <div className="grid grid-cols-2 gap-2">
                    <div className="p-2 rounded-lg bg-slate-900/70 border border-slate-800">
                      <div className="text-[8px] text-slate-400 uppercase">Backend</div>
                      <div
                        className={cn(
                          'text-xs font-bold mt-0.5',
                          snap.physics.activeBackend === 'WebGL'
                            ? 'text-emerald-300'
                            : snap.physics.activeBackend === 'Canvas2D'
                            ? 'text-amber-300'
                            : 'text-sky-300'
                        )}
                      >
                        {snap.physics.activeBackend}
                      </div>
                    </div>
                    <div className="p-2 rounded-lg bg-slate-900/70 border border-slate-800">
                      <div className="text-[8px] text-slate-400 uppercase">Worker FPS</div>
                      <div className="text-xs font-bold text-emerald-400 mt-0.5 tabular-nums">
                        {snap.physics.fps} FPS
                      </div>
                    </div>
                    <div className="p-2 rounded-lg bg-slate-900/70 border border-slate-800">
                      <div className="text-[8px] text-slate-400 uppercase">Quadtree Hit</div>
                      <div className="text-xs font-bold text-cyan-300 mt-0.5 tabular-nums">
                        {snap.physics.quadtreeLatencyMs.toFixed(2)} ms
                      </div>
                    </div>
                    <div className="p-2 rounded-lg bg-slate-900/70 border border-slate-800">
                      <div className="text-[8px] text-slate-400 uppercase">Buffer Swaps</div>
                      <div className="text-xs font-bold text-indigo-300 mt-0.5 tabular-nums">
                        {snap.physics.bufferSwapRateHz.toFixed(1)} Hz
                      </div>
                    </div>
                  </div>

                  <div className="p-2 rounded-lg bg-slate-900/70 border border-slate-800 flex items-center justify-between text-[9px]">
                    <span className="text-slate-400 truncate max-w-[72%]" title={snap.physics.lastSwitchReason}>
                      Mode {snap.physics.modeOverride}: {snap.physics.lastSwitchReason}
                    </span>
                    <span className="text-sky-300 font-bold tabular-nums shrink-0">
                      {snap.physics.switchCount} sw
                    </span>
                  </div>

                  <div>
                    <div className="text-[9px] text-slate-400 mb-1 uppercase">Frame Throughput</div>
                    <MiniSparkline values={snap.physics.fpsHistory} color="#34d399" threshold={30} />
                  </div>

                  <div>
                    <div className="flex items-center justify-between text-[9px] text-slate-400 mb-1 uppercase">
                      <span>Worker Watchdog</span>
                      <span className="text-amber-300">{snap.physics.workerRestarts} restarts</span>
                    </div>
                    <div className="max-h-24 overflow-y-auto space-y-1 rounded bg-slate-950/80 border border-slate-800 p-1.5">
                      {snap.physics.watchdogLog.length === 0 ? (
                        <div className="text-[9px] text-slate-500">Healthy — zero watchdog events</div>
                      ) : (
                        snap.physics.watchdogLog
                          .slice()
                          .reverse()
                          .map((ev, i) => (
                            <div
                              key={`${ev.timestamp}-${i}`}
                              className={cn(
                                'text-[9px] leading-snug',
                                ev.level === 'fallback'
                                  ? 'text-rose-300'
                                  : ev.level === 'restart'
                                  ? 'text-amber-300'
                                  : 'text-slate-400'
                              )}
                            >
                              {new Date(ev.timestamp).toLocaleTimeString([], { hour12: false })} · {ev.message}
                            </div>
                          ))
                      )}
                    </div>
                  </div>
                </>
              )}

              {tab === 'storage' && (
                <>
                  <div className="grid grid-cols-2 gap-2">
                    <div className="p-2 rounded-lg bg-slate-900/70 border border-slate-800">
                      <div className="text-[8px] text-slate-400 uppercase">Store Backend</div>
                      <div className="text-xs font-bold text-cyan-300 mt-0.5">{snap.storage.backend}</div>
                    </div>
                    <div className="p-2 rounded-lg bg-slate-900/70 border border-slate-800">
                      <div className="text-[8px] text-slate-400 uppercase">Hash Mode</div>
                      <div
                        className={cn(
                          'text-xs font-bold mt-0.5',
                          snap.storage.activeHashAlgorithm === 'SHA-256' ? 'text-emerald-300' : 'text-amber-300'
                        )}
                      >
                        {snap.storage.activeHashAlgorithm}
                      </div>
                    </div>
                  </div>

                  <div>
                    <div className="flex justify-between text-[9px] text-slate-400 mb-0.5">
                      <span className="flex items-center gap-1">
                        <HardDrive className="w-3 h-3" />
                        Quota Usage
                      </span>
                      <span className="tabular-nums">
                        {formatBytes(snap.storage.usedBytes)} / {formatBytes(snap.storage.quotaBytes)} ({snap.storage.utilizationPct}%)
                      </span>
                    </div>
                    <div className="h-2 rounded-full bg-slate-900 overflow-hidden border border-slate-800">
                      <div
                        className={cn(
                          'h-full transition-all',
                          snap.storage.utilizationPct > 80
                            ? 'bg-rose-400'
                            : snap.storage.utilizationPct > 55
                            ? 'bg-amber-400'
                            : 'bg-emerald-400'
                        )}
                        style={{ width: `${Math.min(100, Math.max(2, snap.storage.utilizationPct))}%` }}
                      />
                    </div>
                  </div>

                  <div className="grid grid-cols-3 gap-1.5 text-center">
                    <div className="p-1.5 rounded bg-slate-900/70 border border-slate-800">
                      <div className="text-[8px] text-slate-400 uppercase">Evicted</div>
                      <div className="text-xs font-bold text-amber-300 tabular-nums">
                        {snap.storage.evictedCheckpoints}
                      </div>
                    </div>
                    <div className="p-1.5 rounded bg-slate-900/70 border border-slate-800">
                      <div className="text-[8px] text-slate-400 uppercase">Lamport</div>
                      <div className="text-xs font-bold text-sky-300 tabular-nums">
                        L{snap.storage.crdtLamport}
                      </div>
                    </div>
                    <div className="p-1.5 rounded bg-slate-900/70 border border-slate-800">
                      <div className="text-[8px] text-slate-400 uppercase">Merged</div>
                      <div className="text-xs font-bold text-emerald-300 tabular-nums">
                        {snap.storage.crdtMergedCount}
                      </div>
                    </div>
                  </div>

                  <div className="flex items-center justify-between text-[9px] text-slate-400">
                    <span>Compactions: {snap.storage.compactedCount}</span>
                    <span>Tombstones pruned: {snap.storage.crdtTombstonesPruned}</span>
                  </div>

                  <div className="flex items-center gap-2 pt-1">
                    {onVerifyChain && (
                      <button
                        type="button"
                        onClick={onVerifyChain}
                        className="flex-1 py-1.5 rounded-lg bg-emerald-500/20 hover:bg-emerald-500/30 border border-emerald-400/50 text-emerald-200 text-[9px] font-bold uppercase cursor-pointer"
                      >
                        Verify Chain
                      </button>
                    )}
                    {onCompactLedger && (
                      <button
                        type="button"
                        onClick={onCompactLedger}
                        className="flex-1 py-1.5 rounded-lg bg-amber-500/20 hover:bg-amber-500/30 border border-amber-400/50 text-amber-200 text-[9px] font-bold uppercase cursor-pointer"
                      >
                        Compact Snapshots
                      </button>
                    )}
                  </div>
                </>
              )}

              {tab === 'debate' && (
                <>
                  <div className="grid grid-cols-2 gap-2">
                    <div className="p-2 rounded-lg bg-slate-900/70 border border-slate-800">
                      <div className="text-[8px] text-slate-400 uppercase">Round</div>
                      <div className="text-xs font-bold text-sky-300 mt-0.5 tabular-nums">
                        {snap.debate.round}/{snap.debate.maxRounds}
                      </div>
                    </div>
                    <div className="p-2 rounded-lg bg-slate-900/70 border border-slate-800">
                      <div className="text-[8px] text-slate-400 uppercase">Latency / Stream</div>
                      <div className="text-xs font-bold text-emerald-300 mt-0.5 tabular-nums">
                        {snap.debate.lastRoundLatencyMs}ms · {snap.debate.streamingCompleted}/{snap.debate.streamingTotal || 3}
                      </div>
                    </div>
                    <div className="p-2 rounded-lg bg-slate-900/70 border border-slate-800">
                      <div className="text-[8px] text-slate-400 uppercase">Δconsensus / ε</div>
                      <div className="text-xs font-bold text-amber-300 mt-0.5 tabular-nums">
                        {snap.debate.deltaConsensus.toFixed(3)} / {snap.debate.epsilon}
                      </div>
                    </div>
                    <div className="p-2 rounded-lg bg-slate-900/70 border border-slate-800">
                      <div className="text-[8px] text-slate-400 uppercase">Citation Cache</div>
                      <div className="text-xs font-bold text-cyan-300 mt-0.5 tabular-nums">
                        {cacheHitPct}% ({snap.debate.citationCacheHits}/{cacheTotal})
                      </div>
                    </div>
                  </div>

                  <div>
                    <div className="text-[9px] text-slate-400 mb-1 uppercase">Δconsensus Convergence</div>
                    <MiniSparkline
                      values={snap.debate.deltaHistory}
                      color="#38bdf8"
                      threshold={snap.debate.epsilon}
                    />
                  </div>

                  <div className="space-y-1.5">
                    <div>
                      <div className="flex justify-between text-[9px] text-slate-400 mb-0.5">
                        <span>Token Budget</span>
                        <span className="tabular-nums">
                          {snap.debate.tokensUsed}/{snap.debate.tokenBudget} ({tokenPct}%)
                        </span>
                      </div>
                      <div className="h-1.5 rounded-full bg-slate-900 overflow-hidden border border-slate-800">
                        <div className="h-full bg-cyan-400 transition-all" style={{ width: `${tokenPct}%` }} />
                      </div>
                    </div>
                    <div>
                      <div className="flex justify-between text-[9px] text-slate-400 mb-0.5">
                        <span>Subgraph Budget</span>
                        <span className="tabular-nums">
                          {snap.debate.subgraphNodes}/{snap.debate.subgraphBudget} ({subgraphPct}%)
                        </span>
                      </div>
                      <div className="h-1.5 rounded-full bg-slate-900 overflow-hidden border border-slate-800">
                        <div className="h-full bg-indigo-400 transition-all" style={{ width: `${subgraphPct}%` }} />
                      </div>
                    </div>
                  </div>

                  <div className="flex items-center justify-between text-[9px] pt-1 border-t border-slate-800/80">
                    <span className="text-slate-400">Oscillation Hits: {snap.debate.oscillationHits}</span>
                    <span className="px-1.5 py-0.5 rounded bg-slate-900 text-sky-300 border border-slate-700 font-bold">
                      {snap.debate.terminationReason}
                    </span>
                  </div>
                </>
              )}

              {tab === 'counterfactual' && (
                <>
                  <div className="grid grid-cols-2 gap-2">
                    <div className="p-2 rounded-lg bg-slate-900/70 border border-slate-800">
                      <div className="text-[8px] text-slate-400 uppercase">Fixed-Point Iters</div>
                      <div className="text-xs font-bold text-amber-300 mt-0.5 tabular-nums">
                        {snap.counterfactual.iterations}/{snap.counterfactual.maxIterations}
                      </div>
                    </div>
                    <div className="p-2 rounded-lg bg-slate-900/70 border border-slate-800">
                      <div className="text-[8px] text-slate-400 uppercase">δ Residual</div>
                      <div className="text-xs font-bold text-emerald-300 mt-0.5 tabular-nums">
                        {snap.counterfactual.lastResidual.toFixed(5)}
                      </div>
                    </div>
                  </div>

                  <div className="flex items-center gap-1.5 text-[9px]">
                    {snap.counterfactual.converged ? (
                      <CheckCircle2 className="w-3.5 h-3.5 text-emerald-400" />
                    ) : (
                      <AlertTriangle className="w-3.5 h-3.5 text-amber-400" />
                    )}
                    <span className="text-slate-300 font-bold">{snap.counterfactual.terminationReason}</span>
                    <span className="text-slate-500 ml-auto">tol {snap.counterfactual.tolerance}</span>
                  </div>

                  <div>
                    <div className="text-[9px] text-slate-400 mb-1 uppercase">Residual Decay</div>
                    <MiniSparkline
                      values={snap.counterfactual.residualHistory}
                      color="#f59e0b"
                      threshold={snap.counterfactual.tolerance}
                    />
                  </div>

                  <div>
                    <div className="text-[9px] text-slate-400 mb-1 uppercase">
                      Clamped Parent Edges ({snap.counterfactual.clampedEdges.length})
                    </div>
                    <div className="max-h-24 overflow-y-auto space-y-1 rounded bg-slate-950/80 border border-slate-800 p-1.5">
                      {snap.counterfactual.clampedEdges.length === 0 ? (
                        <div className="text-[9px] text-slate-500">No do(X) parent edges clamped yet</div>
                      ) : (
                        snap.counterfactual.clampedEdges.map((edge, i) => (
                          <div key={`${edge.sourceId}-${edge.targetId}-${i}`} className="text-[9px] text-slate-300">
                            <span className="text-rose-300">{edge.sourceId}</span>
                            <span className="text-slate-500"> ✕→ </span>
                            <span className="text-amber-300">{edge.targetId}</span>
                          </div>
                        ))
                      )}
                    </div>
                  </div>
                </>
              )}
            </div>

            {/* Footer Integrity Strip */}
            <div className="px-3 py-1.5 border-t border-slate-800 bg-slate-950/90 flex items-center justify-between text-[9px]">
              <span className="flex items-center gap-1 text-slate-400">
                <ShieldCheck
                  className={cn('w-3 h-3', chainValid === false ? 'text-rose-400' : 'text-emerald-400')}
                />
                Provenance Chain
              </span>
              <span className={cn('font-bold', chainValid === false ? 'text-rose-400' : 'text-emerald-400')}>
                {chainValid === false ? 'INTEGRITY FAULT' : `VERIFIED · ${ledgerCount} rev`}
              </span>
            </div>
          </motion.div>
        )}
      </AnimatePresence>

      {/* Always-visible Compact Status Strip */}
      <button
        type="button"
        data-testid="telemetry-hud-toggle"
        onClick={() => setOpen(prev => !prev)}
        className="flex flex-wrap items-center gap-x-2 gap-y-0.5 px-3 py-1.5 rounded-full bg-slate-950/90 border border-cyan-500/40 text-cyan-200 hover:border-cyan-400 text-[10px] font-bold uppercase shadow-[0_8px_24px_rgba(0,0,0,0.6)] backdrop-blur-md cursor-pointer transition-colors"
      >
        <Activity className="w-3.5 h-3.5 text-cyan-400" />
        <span className="text-emerald-400 tabular-nums">{snap.physics.fps} FPS</span>
        <span className="text-slate-600">·</span>
        <span className="text-sky-300">{snap.physics.activeBackend}</span>
        <span className="text-slate-600">·</span>
        <span className={snap.storage.activeHashAlgorithm === 'SHA-256' ? 'text-emerald-300' : 'text-amber-300'}>
          {snap.storage.activeHashAlgorithm}
        </span>
        <span className="text-slate-600">·</span>
        <span className="text-slate-300 tabular-nums">{snap.storage.utilizationPct}% IDB</span>
        <span className="text-slate-600">·</span>
        <span className={chainValid === false ? 'text-rose-400' : 'text-emerald-300'}>
          R#{ledgerCount} {chainValid === false ? '!' : '✓'}
        </span>
      </button>
    </div>
  );
};

export default TelemetryHud;
