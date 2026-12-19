import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import { useVisibleTick } from '../../hooks/useVisibleTick.ts';

const BAR_PITCH_WIDE = 5;
const BAR_PITCH_NARROW = 4;
const MAX_SECONDS = 240;
const FLOOR = 0.03;
const SAMPLE_MS = 1000 / 60;

interface VoiceWaveformProps {
  getLevel: () => number;
  onCancel: () => void;
  startedAt?: number | null;
  appearance?: 'neo';
}

function samplesDue(elapsed: number): number {
  return Math.floor((elapsed + 0.001) / SAMPLE_MS);
}

function formatElapsed(seconds: number): string {
  return `${Math.floor(seconds / 60)}:${String(Math.floor(seconds) % 60).padStart(2, '0')}`;
}

export function VoiceWaveform({ getLevel, onCancel, startedAt, appearance }: VoiceWaveformProps) {
  const neo = appearance === 'neo';
  const [isNarrow] = useState(
    () =>
      typeof window !== 'undefined' && window.matchMedia?.('(max-width: 639px)').matches === true
  );
  const rowRef = useRef<HTMLDivElement>(null);
  const [barCount, setBarCount] = useState(0);
  useLayoutEffect(() => {
    const row = rowRef.current;
    if (!row) return;
    const pitch = isNarrow && !neo ? BAR_PITCH_NARROW : BAR_PITCH_WIDE;
    const update = () => {
      const next = Math.max(1, Math.floor(row.clientWidth / pitch));
      if (histRef.current.length > next) histRef.current = histRef.current.slice(-next);
      setBarCount((n) => (n === next ? n : next));
    };
    update();
    const ro = new ResizeObserver(update);
    ro.observe(row);
    return () => ro.disconnect();
  }, [isNarrow, neo]);
  const barsRef = useRef<(HTMLDivElement | null)[]>([]);
  const histRef = useRef<number[]>([]);
  const lastSample = useRef<number | undefined>(undefined);
  const valsRef = useRef<Float32Array>(new Float32Array(0));
  if (valsRef.current.length !== barCount) valsRef.current = new Float32Array(barCount);
  const [elapsed, setElapsed] = useState(0);
  const startTimestampRef = useRef(0);

  useLayoutEffect(() => {
    for (const bar of barsRef.current) {
      if (bar && !bar.style.transform) bar.style.transform = `scaleY(${FLOOR})`;
    }
  }, [barCount]);

  useEffect(() => {
    startTimestampRef.current = startedAt ?? Date.now();
    setElapsed(Math.min(MAX_SECONDS, Math.floor((Date.now() - startTimestampRef.current) / 1000)));
  }, [startedAt]);

  useVisibleTick(1000, true, () =>
    setElapsed(Math.min(MAX_SECONDS, Math.floor((Date.now() - startTimestampRef.current) / 1000)))
  );

  useEffect(() => {
    let raf = 0;
    let active = true;
    let lastFrame: number | undefined;
    const reduced =
      typeof window !== 'undefined' &&
      window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;

    if (reduced) {
      for (const bar of barsRef.current) {
        if (!bar) continue;
        bar.style.transform = 'scaleY(0.25)';
      }
      return () => {
        active = false;
      };
    }

    const paint = (delta: number) => {
      const hist = histRef.current;
      const vals = valsRef.current;
      for (let i = 0; i < barCount; i++) {
        const bar = barsRef.current[i];
        if (!bar) continue;
        const target = hist[i] ?? 0;
        const cur = vals[i];
        const blend = 1 - (1 - (target > cur ? 0.85 : 0.16)) ** (delta / SAMPLE_MS);
        vals[i] = cur + (target - cur) * blend;
        const v = Math.min(1, Math.max(FLOOR, vals[i]));
        bar.style.transform = `scaleY(${v})`;
      }
    };

    const loop = (now: number) => {
      if (!active) return;
      const delta = lastFrame === undefined ? SAMPLE_MS : now - lastFrame;
      lastFrame = now;
      lastSample.current ??= now - SAMPLE_MS;
      const samples = samplesDue(now - lastSample.current);
      if (samples > 0) {
        lastSample.current += samples * SAMPLE_MS;
        const hist = histRef.current;
        const count = Math.min(samples, barCount);
        const level = getLevel();
        hist.splice(0, Math.max(0, hist.length + count - barCount));
        for (let i = 0; i < count; i++) hist.push(level);
      }
      paint(delta);
      raf = requestAnimationFrame(loop);
    };
    raf = requestAnimationFrame(loop);
    return () => {
      active = false;
      cancelAnimationFrame(raf);
    };
  }, [getLevel, barCount]);

  return (
    <div
      class={`flex w-full items-center ${isNarrow ? 'gap-2' : 'gap-3'}`}
      data-testid="voice-recording-panel"
    >
      <button
        type="button"
        onClick={onCancel}
        title="Discard recording"
        aria-label="Cancel recording"
        class={`grid flex-none place-items-center text-fg-muted transition hover:text-fg-soft disabled:cursor-not-allowed disabled:opacity-40 ${
          neo ? 'h-8 w-8' : 'h-9 w-9 rounded-full bg-fill-strong/80 hover:bg-line-strong'
        }`}
      >
        <svg
          class="h-3.5 w-3.5"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          stroke-width={2.5}
        >
          <path stroke-linecap="round" d="M6 6l12 12M18 6L6 18" />
        </svg>
      </button>
      <div
        ref={rowRef}
        class={`flex h-8 min-w-0 flex-1 items-center overflow-hidden ${neo ? 'justify-end gap-0.5' : isNarrow ? 'gap-px' : 'gap-0.5'}`}
        data-testid="voice-bars"
      >
        {Array.from({ length: barCount }, (_, i) => (
          <div
            key={i}
            class={`origin-center rounded-full bg-recording-waveform ${neo ? 'h-6 w-0.75 flex-none' : 'h-8 min-w-0 flex-1'}`}
            ref={(el) => {
              barsRef.current[i] = el;
            }}
          />
        ))}
      </div>
      <span
        class={`flex-none tabular-nums ${neo ? 'text-xs text-fg-muted' : `text-fg ${isNarrow ? 'text-2xs' : 'text-xs'}`}`}
        data-testid="voice-timer"
      >
        {formatElapsed(neo ? elapsed : MAX_SECONDS - elapsed)}
      </span>
    </div>
  );
}
