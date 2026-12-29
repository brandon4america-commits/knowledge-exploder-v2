import { DegradedModeEntry, DegradedModeRegistry, DegradedSubsystem } from '../types';

type Listener = (registry: DegradedModeRegistry) => void;

class DegradedModeStore {
  private registry: DegradedModeRegistry = {};
  private listeners = new Set<Listener>();

  public setDegraded(entry: Omit<DegradedModeEntry, 'since'> & { since?: number }): void {
    const existing = this.registry[entry.subsystem];
    if (
      existing &&
      existing.label === entry.label &&
      existing.reason === entry.reason &&
      existing.severity === entry.severity
    ) {
      return;
    }
    this.registry = {
      ...this.registry,
      [entry.subsystem]: {
        ...entry,
        since: entry.since ?? Date.now()
      }
    };
    this.emit();
  }

  public clearDegraded(subsystem: DegradedSubsystem): void {
    if (!this.registry[subsystem]) return;
    const next: DegradedModeRegistry = { ...this.registry };
    delete next[subsystem];
    this.registry = next;
    this.emit();
  }

  public clearAll(): void {
    if (Object.keys(this.registry).length === 0) return;
    this.registry = {};
    this.emit();
  }

  public getSnapshot(): DegradedModeRegistry {
    return this.registry;
  }

  public getActiveEntries(): DegradedModeEntry[] {
    return Object.values(this.registry).filter((e): e is DegradedModeEntry => Boolean(e));
  }

  public subscribe(listener: Listener): () => void {
    this.listeners.add(listener);
    listener(this.registry);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emit(): void {
    const snapshot = this.registry;
    this.listeners.forEach(fn => {
      try {
        fn(snapshot);
      } catch {
        // Keep other listeners healthy
      }
    });
  }
}

export const degradedModeRegistry = new DegradedModeStore();
