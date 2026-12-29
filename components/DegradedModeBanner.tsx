import React, { useEffect, useState } from 'react';
import { AlertTriangle, Cpu, ShieldAlert, Sparkles, X } from 'lucide-react';
import { degradedModeRegistry } from '../services/degradedModeRegistry';
import { DegradedModeEntry, DegradedSubsystem } from '../types';
import { cn } from '../lib/utils';

interface DegradedModeBannerProps {
  className?: string;
}

const SUBSYSTEM_ICONS: Record<DegradedSubsystem, React.ReactNode> = {
  physics: <Cpu className="w-3 h-3" />,
  renderer: <AlertTriangle className="w-3 h-3" />,
  aiGateway: <Sparkles className="w-3 h-3" />,
  schemaValidator: <ShieldAlert className="w-3 h-3" />,
  simulation: <AlertTriangle className="w-3 h-3" />
};

export const DegradedModeBanner: React.FC<DegradedModeBannerProps> = ({ className }) => {
  const [entries, setEntries] = useState<DegradedModeEntry[]>(() =>
    degradedModeRegistry.getActiveEntries()
  );

  useEffect(() => {
    return degradedModeRegistry.subscribe(reg => {
      setEntries(Object.values(reg).filter((e): e is DegradedModeEntry => Boolean(e)));
    });
  }, []);

  if (entries.length === 0) return null;

  return (
    <div
      data-testid="degraded-mode-banner"
      className={cn(
        'fixed top-[72px] left-1/2 -translate-x-1/2 z-[62] flex flex-wrap items-center justify-center gap-1.5 px-2 max-w-[min(680px,92vw)] pointer-events-auto',
        className
      )}
    >
      {entries.map(entry => {
        const toneClass =
          entry.severity === 'error'
            ? 'bg-rose-950/90 border-rose-400/70 text-rose-200'
            : entry.severity === 'warning'
            ? 'bg-amber-950/90 border-amber-400/70 text-amber-200'
            : 'bg-sky-950/90 border-sky-400/70 text-sky-200';

        return (
          <div
            key={entry.subsystem}
            title={entry.reason}
            className={cn(
              'flex items-center gap-1.5 px-2.5 py-1 rounded-full border backdrop-blur-md text-[10px] font-mono font-bold shadow-lg',
              toneClass
            )}
          >
            {SUBSYSTEM_ICONS[entry.subsystem]}
            <span className="uppercase tracking-wide">{entry.label}</span>
            <button
              type="button"
              onClick={() => degradedModeRegistry.clearDegraded(entry.subsystem)}
              aria-label={`Dismiss ${entry.label} badge`}
              className="ml-0.5 p-0.5 rounded-full hover:bg-white/10 cursor-pointer transition-colors"
            >
              <X className="w-2.5 h-2.5" />
            </button>
          </div>
        );
      })}
    </div>
  );
};

export default DegradedModeBanner;
