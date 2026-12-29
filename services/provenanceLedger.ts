/**
 * Append-Only Epistemic Provenance Ledger (Graphiverse v3.1)
 * - Primary storage: IndexedDB (async, high quota) with automatic bounded localStorage LRU fallback.
 * - Chained hashing: SHA-256 via Web Crypto API with deterministic synchronous FNV-1a fallback.
 * - Records: graphRevisionId, parentHash, entryHash, timestamp, actor/model provenance,
 *   cited node IDs, and epistemic predicate deltas.
 * - Exports: JSON-LD, Neo4j APOC Cypher, and portable deterministic Replay Bundle (.json).
 * - Strict runtime schema & hash-continuity validation on Replay Bundle import.
 */

import { GraphData, GraphNode, GraphLink, CausalIntervention } from '../types';
import { resolveLinkEndpointId, sanitizeGraphTopology, finiteOr } from './graphGuards';
import { degradedModeRegistry } from './degradedModeRegistry';
import { telemetryBus } from './telemetryBus';

export type LedgerMutationKind =
  | 'INIT_BASELINE'
  | 'SYNTHESIS'
  | 'RATIFY_HYPOTHETICAL'
  | 'COUNTERFACTUAL_DO'
  | 'DEBATE_CONSENSUS'
  | 'USER_EDIT'
  | 'IMPORT_REPLAY';

export interface EpistemicPredicateDelta {
  addedNodes: string[];
  removedNodes: string[];
  addedEdges: Array<{ source: string; target: string; relationship: string }>;
  removedEdges: Array<{ source: string; target: string; relationship: string }>;
  reversedEdges: Array<{ source: string; target: string; relationship: string }>;
  ratifiedHypotheticalIds?: string[];
}

export interface ProvenanceLedgerEntry {
  graphRevisionId: number;
  parentRevisionId: number | null;
  parentHash: string;
  entryHash: string;
  hashAlgorithm: 'SHA-256' | 'FNV1A-64';
  timestamp: number;
  mutationKind: LedgerMutationKind;
  summary: string;
  actor: string; // e.g. 'user', 'gemini-cascade', 'debate-arbiter'
  citedNodeIds: string[];
  predicateDeltas: EpistemicPredicateDelta;
  checkpointSnapshot?: GraphData; // Stored periodically every K revisions for fast scrubbing
}

export interface LedgerVerificationResult {
  valid: boolean;
  checkedCount: number;
  brokenAtRevisionId: number | null;
  reason?: string;
}

export interface PortableReplayBundle {
  bundleVersion: '3.1';
  exportedAt: string;
  topic: string;
  hashAlgorithm: 'SHA-256' | 'FNV1A-64';
  expectedFinalHash: string;
  baselineSnapshot: GraphData;
  ledgerEntries: ProvenanceLedgerEntry[];
  interventions: CausalIntervention[];
}

const GENESIS_HASH = '0000000000000000000000000000000000000000000000000000000000000000';
const IDB_NAME = 'graphiverse_provenance_v31';
const IDB_STORE = 'ledger_entries';
const LS_FALLBACK_KEY = 'graphiverse_provenance_lru_v31';
const MAX_LS_ENTRIES = 20;
const CHECKPOINT_INTERVAL = 5;

/** Deterministic canonical JSON stringifier (sorted object keys). */
export function canonicalize(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalize).join(',')}]`;
  const rec = value as Record<string, unknown>;
  const keys = Object.keys(rec).sort();
  return `{${keys.map(k => `${JSON.stringify(k)}:${canonicalize(rec[k])}`).join(',')}}`;
}

/** Deterministic synchronous 64-bit-style hex FNV-1a fallback (for non-secure / headless runtimes). */
export function fnv1aHex64(input: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  for (let i = 0; i < input.length; i++) {
    const ch = input.charCodeAt(i);
    h1 ^= ch;
    h1 = Math.imul(h1, 0x01000193);
    h2 ^= ch + ((h1 >>> 16) & 0xff);
    h2 = Math.imul(h2, 0x85ebca6b);
  }
  const p1 = (h1 >>> 0).toString(16).padStart(8, '0');
  const p2 = (h2 >>> 0).toString(16).padStart(8, '0');
  return `${p1}${p2}${p1}${p2}`.slice(0, 32);
}

/** Computes chained content hash using SHA-256 Web Crypto if available, otherwise FNV-1a. */
export async function computeChainedHash(
  payload: string,
  preferAlgorithm?: 'SHA-256' | 'FNV1A-64'
): Promise<{ hash: string; algorithm: 'SHA-256' | 'FNV1A-64' }> {
  const canUseWebCrypto =
    preferAlgorithm !== 'FNV1A-64' &&
    typeof globalThis !== 'undefined' &&
    globalThis.crypto &&
    globalThis.crypto.subtle &&
    typeof TextEncoder !== 'undefined';

  if (canUseWebCrypto) {
    try {
      const encoded = new TextEncoder().encode(payload);
      const digest = await globalThis.crypto.subtle.digest('SHA-256', encoded);
      const hex = Array.from(new Uint8Array(digest))
        .map(b => b.toString(16).padStart(2, '0'))
        .join('');
      return { hash: hex, algorithm: 'SHA-256' };
    } catch {
      // Fall through to deterministic FNV-1a
    }
  }
  return { hash: fnv1aHex64(payload), algorithm: 'FNV1A-64' };
}

function buildHashInput(entry: Omit<ProvenanceLedgerEntry, 'entryHash' | 'checkpointSnapshot'>): string {
  return canonicalize({
    graphRevisionId: entry.graphRevisionId,
    parentRevisionId: entry.parentRevisionId,
    parentHash: entry.parentHash,
    timestamp: entry.timestamp,
    mutationKind: entry.mutationKind,
    summary: entry.summary,
    actor: entry.actor,
    citedNodeIds: [...entry.citedNodeIds].sort(),
    predicateDeltas: entry.predicateDeltas
  });
}

export function computePredicateDelta(prev: GraphData, next: GraphData): EpistemicPredicateDelta {
  const prevNodes = new Set(prev.nodes.map(n => n.id));
  const nextNodes = new Set(next.nodes.map(n => n.id));
  const addedNodes = [...nextNodes].filter(id => !prevNodes.has(id)).sort();
  const removedNodes = [...prevNodes].filter(id => !nextNodes.has(id)).sort();

  const edgeKey = (l: GraphLink) => `${resolveLinkEndpointId(l.source)}-->${resolveLinkEndpointId(l.target)}`;
  const prevEdges = new Map<string, GraphLink>();
  prev.links.forEach(l => prevEdges.set(edgeKey(l), l));
  const nextEdges = new Map<string, GraphLink>();
  next.links.forEach(l => nextEdges.set(edgeKey(l), l));

  const addedEdges: EpistemicPredicateDelta['addedEdges'] = [];
  const removedEdges: EpistemicPredicateDelta['removedEdges'] = [];
  const reversedEdges: EpistemicPredicateDelta['reversedEdges'] = [];

  nextEdges.forEach((l, key) => {
    const s = resolveLinkEndpointId(l.source);
    const t = resolveLinkEndpointId(l.target);
    const rev = `${t}-->${s}`;
    if (!prevEdges.has(key)) {
      if (prevEdges.has(rev)) {
        reversedEdges.push({ source: s, target: t, relationship: l.relationship || 'Influences' });
      } else {
        addedEdges.push({ source: s, target: t, relationship: l.relationship || 'Influences' });
      }
    }
  });

  prevEdges.forEach((l, key) => {
    const s = resolveLinkEndpointId(l.source);
    const t = resolveLinkEndpointId(l.target);
    const rev = `${t}-->${s}`;
    if (!nextEdges.has(key) && !nextEdges.has(rev)) {
      removedEdges.push({ source: s, target: t, relationship: l.relationship || 'Influences' });
    }
  });

  return { addedNodes, removedNodes, addedEdges, removedEdges, reversedEdges };
}

/** Verifies full parent-hash chain continuity across an ordered list of ledger entries. */
export async function verifyLedgerChain(
  entries: ProvenanceLedgerEntry[]
): Promise<LedgerVerificationResult> {
  if (entries.length === 0) return { valid: true, checkedCount: 0, brokenAtRevisionId: null };

  let expectedParentHash = GENESIS_HASH;
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i];
    if (e.parentHash !== expectedParentHash) {
      return {
        valid: false,
        checkedCount: i + 1,
        brokenAtRevisionId: e.graphRevisionId,
        reason: `Parent hash mismatch at revision #${e.graphRevisionId}`
      };
    }
    const { hash } = await computeChainedHash(buildHashInput(e), e.hashAlgorithm);
    if (hash !== e.entryHash) {
      return {
        valid: false,
        checkedCount: i + 1,
        brokenAtRevisionId: e.graphRevisionId,
        reason: `Content hash mismatch at revision #${e.graphRevisionId}`
      };
    }
    expectedParentHash = e.entryHash;
  }

  return { valid: true, checkedCount: entries.length, brokenAtRevisionId: null };
}

export class ProvenanceLedger {
  private entries: ProvenanceLedgerEntry[] = [];
  private listeners = new Set<(entries: ProvenanceLedgerEntry[]) => void>();
  private useLocalStorageFallback = false;
  private storageBackend: 'IndexedDB' | 'localStorage-LRU' | 'memory' = 'IndexedDB';
  private evictedCheckpoints = 0;
  private compactedCount = 0;
  private lastQuotaBytes = 0;
  private activeHashAlgorithm: 'SHA-256' | 'FNV1A-64' = 'SHA-256';

  public getEntries(): ProvenanceLedgerEntry[] {
    return this.entries;
  }

  public getActiveHashAlgorithm(): 'SHA-256' | 'FNV1A-64' {
    return this.activeHashAlgorithm;
  }

  public getEstimatedBytes(): number {
    try {
      return JSON.stringify(this.entries).length * 2;
    } catch {
      return this.entries.length * 512;
    }
  }

  public getPersistenceMetrics() {
    const usedBytes = this.getEstimatedBytes();
    const quotaBytes = this.lastQuotaBytes || (this.storageBackend === 'localStorage-LRU' ? 5 * 1024 * 1024 : 50 * 1024 * 1024);
    const utilizationPct = quotaBytes > 0 ? Math.min(100, Number(((usedBytes / quotaBytes) * 100).toFixed(1))) : 0;
    return {
      backend: this.storageBackend,
      usedBytes,
      quotaBytes,
      utilizationPct,
      evictedCheckpoints: this.evictedCheckpoints,
      compactedCount: this.compactedCount,
      activeHashAlgorithm: this.activeHashAlgorithm,
      entryCount: this.entries.length
    };
  }

  private emitStorageTelemetry(): void {
    const m = this.getPersistenceMetrics();
    telemetryBus.recordStorageTelemetry({
      backend: m.backend,
      usedBytes: m.usedBytes,
      quotaBytes: m.quotaBytes,
      utilizationPct: m.utilizationPct,
      evictedCheckpoints: m.evictedCheckpoints,
      compactedCount: m.compactedCount,
      activeHashAlgorithm: m.activeHashAlgorithm
    });
  }

  /**
   * Deterministic snapshot compaction: preserves full hash-chained entries while
   * stripping intermediate checkpoint snapshots except every `keepEvery` revisions,
   * genesis (index 0), and the chain head.
   */
  public compactLedger(keepEvery = CHECKPOINT_INTERVAL): { evicted: number } {
    if (this.entries.length <= 2) return { evicted: 0 };
    const safeEvery = Math.max(2, Math.floor(keepEvery));
    let evicted = 0;
    const lastIdx = this.entries.length - 1;

    this.entries = this.entries.map((entry, idx) => {
      if (!entry.checkpointSnapshot) return entry;
      const keep = idx === 0 || idx === lastIdx || entry.graphRevisionId % safeEvery === 0;
      if (keep) return entry;
      evicted += 1;
      return { ...entry, checkpointSnapshot: undefined };
    });

    if (evicted > 0) {
      this.evictedCheckpoints += evicted;
      this.compactedCount += 1;
      this.emit();
      this.emitStorageTelemetry();
    }
    return { evicted };
  }

  /**
   * Quota-aware eviction: strips oldest non-head checkpoint snapshots until
   * estimated ledger size fits under `maxBytes` (preserves full hash chain intact).
   */
  public enforceStorageQuota(maxBytes: number): { evicted: number; withinQuota: boolean } {
    let evicted = 0;
    const lastIdx = this.entries.length - 1;
    let bytes = this.getEstimatedBytes();

    if (bytes > maxBytes) {
      for (let i = 0; i < lastIdx && bytes > maxBytes; i++) {
        if (this.entries[i].checkpointSnapshot) {
          this.entries[i] = { ...this.entries[i], checkpointSnapshot: undefined };
          evicted += 1;
          bytes = this.getEstimatedBytes();
        }
      }
      if (evicted > 0) {
        this.evictedCheckpoints += evicted;
        this.compactedCount += 1;
        this.emit();
      }
    }

    this.emitStorageTelemetry();
    return { evicted, withinQuota: bytes <= maxBytes };
  }

  public async refreshStorageQuotaEstimate(): Promise<void> {
    if (typeof navigator !== 'undefined' && navigator.storage?.estimate) {
      try {
        const est = await navigator.storage.estimate();
        if (typeof est.quota === 'number' && est.quota > 0) {
          this.lastQuotaBytes = est.quota;
        }
        const used = typeof est.usage === 'number' && est.usage > 0 ? est.usage : this.getEstimatedBytes();
        const quota = this.lastQuotaBytes || 50 * 1024 * 1024;
        telemetryBus.recordStorageTelemetry({
          backend: this.storageBackend,
          usedBytes: used,
          quotaBytes: quota,
          utilizationPct: Math.min(100, Number(((used / quota) * 100).toFixed(1))),
          evictedCheckpoints: this.evictedCheckpoints,
          compactedCount: this.compactedCount,
          activeHashAlgorithm: this.activeHashAlgorithm
        });
        return;
      } catch {
        // Fall through to estimated ledger size
      }
    }
    this.emitStorageTelemetry();
  }

  /** Hydrates persisted ledger entries from IndexedDB (falling back to localStorage LRU). */
  public async hydrateFromStorage(): Promise<{ loaded: number; valid: boolean }> {
    try {
      const db = await this.openIndexedDb();
      const rows = await new Promise<ProvenanceLedgerEntry[]>((resolve, reject) => {
        const tx = db.transaction(IDB_STORE, 'readonly');
        const req = tx.objectStore(IDB_STORE).getAll();
        req.onsuccess = () => resolve(Array.isArray(req.result) ? req.result : []);
        req.onerror = () => reject(req.error);
      });
      db.close();
      if (rows.length > 0) {
        rows.sort((a, b) => a.graphRevisionId - b.graphRevisionId);
        const check = await verifyLedgerChain(rows);
        if (check.valid) {
          this.entries = rows;
          this.storageBackend = 'IndexedDB';
          this.activeHashAlgorithm = rows[rows.length - 1]?.hashAlgorithm || 'SHA-256';
          this.emit();
          this.emitStorageTelemetry();
          return { loaded: rows.length, valid: true };
        }
      }
    } catch {
      // Fall through to localStorage LRU fallback
    }

    try {
      if (typeof localStorage !== 'undefined') {
        const raw = localStorage.getItem(LS_FALLBACK_KEY);
        if (raw) {
          const parsed = JSON.parse(raw) as ProvenanceLedgerEntry[];
          if (Array.isArray(parsed) && parsed.length > 0) {
            const check = await verifyLedgerChain(parsed);
            if (check.valid) {
              this.entries = parsed;
              this.storageBackend = 'localStorage-LRU';
              this.activeHashAlgorithm = parsed[parsed.length - 1]?.hashAlgorithm || 'FNV1A-64';
              this.emit();
              this.emitStorageTelemetry();
              return { loaded: parsed.length, valid: true };
            }
          }
        }
      }
    } catch {
      // No recoverable persisted ledger
    }
    this.emitStorageTelemetry();
    return { loaded: 0, valid: true };
  }

  public getLatestRevisionId(): number {
    return this.entries.length > 0 ? this.entries[this.entries.length - 1].graphRevisionId : 0;
  }

  public getLatestHash(): string {
    return this.entries.length > 0 ? this.entries[this.entries.length - 1].entryHash : GENESIS_HASH;
  }

  public subscribe(listener: (entries: ProvenanceLedgerEntry[]) => void): () => void {
    this.listeners.add(listener);
    listener(this.entries);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emit(): void {
    const snap = [...this.entries];
    this.listeners.forEach(fn => {
      try {
        fn(snap);
      } catch {
        // Isolate subscriber errors
      }
    });
  }

  public async appendRevision(opts: {
    graphRevisionId: number;
    mutationKind: LedgerMutationKind;
    summary: string;
    actor: string;
    citedNodeIds?: string[];
    predicateDeltas: EpistemicPredicateDelta;
    snapshot?: GraphData;
    forceAlgorithm?: 'SHA-256' | 'FNV1A-64';
    timestamp?: number;
  }): Promise<ProvenanceLedgerEntry> {
    const prev = this.entries[this.entries.length - 1];
    const parentHash = prev ? prev.entryHash : GENESIS_HASH;
    const parentRevisionId = prev ? prev.graphRevisionId : null;
    const ts = opts.timestamp ?? Date.now();

    const base: Omit<ProvenanceLedgerEntry, 'entryHash' | 'hashAlgorithm' | 'checkpointSnapshot'> = {
      graphRevisionId: opts.graphRevisionId,
      parentRevisionId,
      parentHash,
      timestamp: ts,
      mutationKind: opts.mutationKind,
      summary: opts.summary,
      actor: opts.actor,
      citedNodeIds: Array.from(new Set(opts.citedNodeIds || [])).sort(),
      predicateDeltas: opts.predicateDeltas
    };

    const tempEntry: Omit<ProvenanceLedgerEntry, 'entryHash' | 'checkpointSnapshot'> = {
      ...base,
      hashAlgorithm: opts.forceAlgorithm || 'SHA-256'
    };

    const { hash, algorithm } = await computeChainedHash(buildHashInput(tempEntry), opts.forceAlgorithm);
    this.activeHashAlgorithm = algorithm;
    const shouldCheckpoint =
      opts.snapshot &&
      (this.entries.length === 0 || opts.graphRevisionId % CHECKPOINT_INTERVAL === 0 || opts.mutationKind === 'COUNTERFACTUAL_DO');

    const entry: ProvenanceLedgerEntry = {
      ...base,
      hashAlgorithm: algorithm,
      entryHash: hash,
      checkpointSnapshot: shouldCheckpoint && opts.snapshot
        ? {
            nodes: opts.snapshot.nodes.map(n => ({ ...n })),
            links: opts.snapshot.links.map(l => ({ ...l }))
          }
        : undefined
    };

    this.entries = [...this.entries, entry];
    if (this.entries.length > 25 && this.entries.length % 10 === 0) {
      this.compactLedger(CHECKPOINT_INTERVAL);
    }
    this.emit();
    this.emitStorageTelemetry();
    void this.persistEntry(entry);
    return entry;
  }

  public getSnapshotAtRevision(revisionId: number): GraphData | null {
    // Find exact checkpoint or closest preceding checkpoint
    let best: ProvenanceLedgerEntry | null = null;
    for (const e of this.entries) {
      if (e.graphRevisionId <= revisionId && e.checkpointSnapshot) {
        best = e;
      }
      if (e.graphRevisionId > revisionId) break;
    }
    return best?.checkpointSnapshot || null;
  }

  public async verifyIntegrity(): Promise<LedgerVerificationResult> {
    return verifyLedgerChain(this.entries);
  }

  /** Serializes a portable, hash-verified .json replay bundle. */
  public exportReplayBundle(
    topic: string,
    baselineSnapshot: GraphData,
    interventions: CausalIntervention[] = []
  ): PortableReplayBundle {
    const last = this.entries[this.entries.length - 1];
    return {
      bundleVersion: '3.1',
      exportedAt: new Date().toISOString(),
      topic,
      hashAlgorithm: last?.hashAlgorithm || 'SHA-256',
      expectedFinalHash: last?.entryHash || GENESIS_HASH,
      baselineSnapshot: {
        nodes: baselineSnapshot.nodes.map(n => ({ ...n })),
        links: baselineSnapshot.links.map(l => ({ ...l }))
      },
      ledgerEntries: this.entries.map(e => ({ ...e })),
      interventions: interventions.map(iv => ({ ...iv }))
    };
  }

  /** Validates schema + full hash chain continuity before accepting an imported replay bundle. */
  public async importReplayBundle(
    raw: unknown
  ): Promise<{ ok: boolean; bundle?: PortableReplayBundle; errors: string[] }> {
    const errors: string[] = [];
    if (!raw || typeof raw !== 'object') {
      return { ok: false, errors: ['Replay bundle is not a valid JSON object.'] };
    }
    const obj = raw as Record<string, unknown>;
    if (obj.bundleVersion !== '3.1') {
      errors.push(`Unsupported bundleVersion: ${String(obj.bundleVersion)}`);
    }
    if (!obj.baselineSnapshot || typeof obj.baselineSnapshot !== 'object') {
      errors.push('Missing baselineSnapshot.');
    }
    if (!Array.isArray(obj.ledgerEntries)) {
      errors.push('Missing ledgerEntries array.');
    }
    if (errors.length > 0) {
      degradedModeRegistry.setDegraded({
        subsystem: 'schemaValidator',
        severity: 'error',
        label: 'Corrupt Replay Rejected',
        reason: errors[0]
      });
      return { ok: false, errors };
    }

    const base = obj.baselineSnapshot as Record<string, unknown>;
    if (!Array.isArray(base.nodes) || !Array.isArray(base.links)) {
      const msg = 'baselineSnapshot missing nodes or links array.';
      degradedModeRegistry.setDegraded({
        subsystem: 'schemaValidator',
        severity: 'error',
        label: 'Corrupt Replay Rejected',
        reason: msg
      });
      return { ok: false, errors: [msg] };
    }

    const entries = obj.ledgerEntries as ProvenanceLedgerEntry[];
    for (let i = 0; i < entries.length; i++) {
      const e = entries[i];
      if (
        !e ||
        typeof e.graphRevisionId !== 'number' ||
        typeof e.parentHash !== 'string' ||
        typeof e.entryHash !== 'string' ||
        typeof e.mutationKind !== 'string'
      ) {
        const msg = `Malformed ledger entry at index ${i}.`;
        degradedModeRegistry.setDegraded({
          subsystem: 'schemaValidator',
          severity: 'error',
          label: 'Corrupt Replay Rejected',
          reason: msg
        });
        return { ok: false, errors: [msg] };
      }
    }

    const chainCheck = await verifyLedgerChain(entries);
    if (!chainCheck.valid) {
      const msg = chainCheck.reason || 'Ledger hash chain verification failed.';
      degradedModeRegistry.setDegraded({
        subsystem: 'schemaValidator',
        severity: 'error',
        label: 'Tampered Bundle Rejected',
        reason: msg
      });
      return { ok: false, errors: [msg] };
    }

    const last = entries[entries.length - 1];
    if (obj.expectedFinalHash && last && obj.expectedFinalHash !== last.entryHash) {
      const msg = 'expectedFinalHash does not match final ledger entry hash.';
      degradedModeRegistry.setDegraded({
        subsystem: 'schemaValidator',
        severity: 'error',
        label: 'Tampered Bundle Rejected',
        reason: msg
      });
      return { ok: false, errors: [msg] };
    }

    const sanitizedBase = sanitizeGraphTopology(base.nodes as GraphNode[], base.links as GraphLink[], true);
    const bundle: PortableReplayBundle = {
      bundleVersion: '3.1',
      exportedAt: typeof obj.exportedAt === 'string' ? obj.exportedAt : new Date().toISOString(),
      topic: typeof obj.topic === 'string' ? obj.topic : 'Imported Replay',
      hashAlgorithm: last?.hashAlgorithm || 'SHA-256',
      expectedFinalHash: last?.entryHash || GENESIS_HASH,
      baselineSnapshot: { nodes: sanitizedBase.nodes, links: sanitizedBase.links },
      ledgerEntries: entries,
      interventions: Array.isArray(obj.interventions) ? (obj.interventions as CausalIntervention[]) : []
    };

    degradedModeRegistry.clearDegraded('schemaValidator');
    this.entries = [...entries];
    this.emit();
    return { ok: true, bundle, errors: [] };
  }

  /** Exports graph + provenance as linked-data JSON-LD. */
  public exportJsonLd(topic: string, graph: GraphData): string {
    const revId = this.getLatestRevisionId();
    const headHash = this.getLatestHash();
    const doc = {
      '@context': {
        schema: 'https://schema.org/',
        gv: 'https://graphiverse.local/ns/v3.1#',
        label: 'schema:name',
        description: 'schema:description',
        confidence: 'gv:confidence',
        epistemicStatus: 'gv:epistemicStatus',
        provenanceRevision: 'gv:graphRevisionId',
        provenanceHash: 'gv:entryHash'
      },
      '@type': 'gv:KnowledgeGraph',
      name: topic,
      provenanceRevision: revId,
      provenanceHash: headHash,
      '@graph': [
        ...graph.nodes.map(n => ({
          '@id': `gv:node/${encodeURIComponent(n.id)}`,
          '@type': n.epistemicStatus === 'HYPOTHETICAL' ? 'gv:HypotheticalConcept' : 'gv:Concept',
          label: n.label,
          description: n.description || '',
          epistemicStatus: n.epistemicStatus || 'OBSERVED',
          confidence: finiteOr(n.confidence, n.strength),
          'gv:citedEvidence': n.evidenceRefs || []
        })),
        ...graph.links.map((l, idx) => ({
          '@id': `gv:edge/${idx}`,
          '@type': 'gv:CausalSynapse',
          'gv:source': `gv:node/${encodeURIComponent(resolveLinkEndpointId(l.source))}`,
          'gv:target': `gv:node/${encodeURIComponent(resolveLinkEndpointId(l.target))}`,
          'gv:predicate': l.relationship || 'Influences',
          'gv:conductivity': finiteOr(l.conductivity, finiteOr(l.strength, 0.7))
        }))
      ]
    };
    return JSON.stringify(doc, null, 2);
  }

  /** Exports graph + head provenance node as safe escaped Neo4j APOC Cypher script. */
  public exportNeo4jCypher(topic: string, graph: GraphData): string {
    const esc = (s: string) => s.replace(/\\/g, '\\\\').replace(/'/g, "\\'");
    const lines: string[] = [
      `// Graphiverse v3.1 Neo4j APOC Cypher Export — ${esc(topic)}`,
      `MERGE (rev:ProvenanceRevision {revisionId: ${this.getLatestRevisionId()}})`,
      `  SET rev.entryHash = '${esc(this.getLatestHash())}', rev.topic = '${esc(topic)}';`,
      ''
    ];

    for (const n of graph.nodes) {
      const label = n.epistemicStatus === 'HYPOTHETICAL' ? ':Concept:Hypothetical' : ':Concept';
      lines.push(
        `MERGE (n${label} {id: '${esc(n.id)}'}) SET n.label = '${esc(n.label)}', n.confidence = ${finiteOr(n.confidence, n.strength).toFixed(4)}, n.epistemicStatus = '${esc(n.epistemicStatus || 'OBSERVED')}';`
      );
    }
    lines.push('');

    for (const l of graph.links) {
      const s = resolveLinkEndpointId(l.source);
      const t = resolveLinkEndpointId(l.target);
      if (!s || !t || s === t) continue;
      const relType = (l.relationship || 'INFLUENCES').replace(/[^A-Za-z0-9_]/g, '_').toUpperCase();
      lines.push(
        `MATCH (a:Concept {id: '${esc(s)}'}), (b:Concept {id: '${esc(t)}'}) CALL apoc.create.relationship(a, '${relType}', {conductivity: ${finiteOr(l.conductivity, finiteOr(l.strength, 0.7)).toFixed(4)}}, b) YIELD rel RETURN count(rel);`
      );
    }
    return lines.join('\n');
  }

  public clearInMemory(): void {
    this.entries = [];
    this.emit();
  }

  private openIndexedDb(): Promise<IDBDatabase> {
    return new Promise((resolve, reject) => {
      if (typeof indexedDB === 'undefined') {
        reject(new Error('IndexedDB unavailable'));
        return;
      }
      const req = indexedDB.open(IDB_NAME, 1);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(IDB_STORE)) {
          db.createObjectStore(IDB_STORE, { keyPath: 'graphRevisionId' });
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error || new Error('IndexedDB open failed'));
    });
  }

  private async persistEntry(entry: ProvenanceLedgerEntry): Promise<void> {
    if (!this.useLocalStorageFallback) {
      try {
        const db = await this.openIndexedDb();
        await new Promise<void>((resolve, reject) => {
          const tx = db.transaction(IDB_STORE, 'readwrite');
          tx.objectStore(IDB_STORE).put(entry);
          tx.oncomplete = () => resolve();
          tx.onerror = () => reject(tx.error);
        });
        db.close();
        this.storageBackend = 'IndexedDB';
        void this.refreshStorageQuotaEstimate();
        return;
      } catch {
        this.useLocalStorageFallback = true;
        this.storageBackend = 'localStorage-LRU';
        degradedModeRegistry.setDegraded({
          subsystem: 'simulation',
          severity: 'info',
          label: 'Ledger: localStorage LRU',
          reason: 'IndexedDB unavailable; persisting bounded rolling provenance window in localStorage.'
        });
      }
    }

    // Bounded localStorage LRU fallback (drops oldest checkpoints first on quota error)
    try {
      if (typeof localStorage === 'undefined') {
        this.storageBackend = 'memory';
        this.emitStorageTelemetry();
        return;
      }
      const trimmed = this.entries.slice(-MAX_LS_ENTRIES).map((e, idx, arr) => ({
        ...e,
        checkpointSnapshot: idx >= arr.length - 3 ? e.checkpointSnapshot : undefined
      }));
      localStorage.setItem(LS_FALLBACK_KEY, JSON.stringify(trimmed));
      this.storageBackend = 'localStorage-LRU';
      this.emitStorageTelemetry();
    } catch {
      // One more aggressive eviction retry before degrading to memory
      this.enforceStorageQuota(128 * 1024);
      this.storageBackend = 'memory';
      this.emitStorageTelemetry();
      degradedModeRegistry.setDegraded({
        subsystem: 'simulation',
        severity: 'warning',
        label: 'Storage Quota Reached',
        reason: 'Browser storage quota exceeded; provenance ledger continues in memory. Export replay JSON to persist.'
      });
    }
  }
}

export const provenanceLedger = new ProvenanceLedger();
