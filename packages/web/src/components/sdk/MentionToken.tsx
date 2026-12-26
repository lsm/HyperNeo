import { memo } from 'preact/compat';
import { useState, useCallback, useRef } from 'preact/hooks';
import { cn } from '../../lib/utils.ts';
import type { ReferenceType, ReferenceMetadata } from '@hyperneo/shared';
import { REFERENCE_PATTERN } from '@hyperneo/shared';

const TYPE_STYLES: Record<ReferenceType, { pill: string; label: string }> = {
  file: {
    pill: 'bg-accent/20 text-accent-soft border-accent/40 hover:bg-accent/30',
    label: 'file',
  },
  folder: {
    pill: 'bg-warning/20 text-warning-soft border-warning/40 hover:bg-warning/30',
    label: 'folder',
  },
};

export interface MentionTokenProps {
  refType: ReferenceType;
  id: string;
  displayText: string;
  status?: string;
}

interface PopoverPos {
  top: number;
  left: number;
  below: boolean;
}

function MentionTokenBase({ refType, id, displayText, status }: MentionTokenProps) {
  const [isHovered, setIsHovered] = useState(false);
  const [popoverPos, setPopoverPos] = useState<PopoverPos>({ top: 0, left: 0, below: false });
  const tokenRef = useRef<HTMLSpanElement>(null);

  const typeStyle = TYPE_STYLES[refType];

  const isNotFound = status === 'not_found';

  const handleMouseEnter = useCallback(() => {
    if (tokenRef.current) {
      const rect = tokenRef.current.getBoundingClientRect();
      const below = rect.top < 160;
      setPopoverPos({ top: below ? rect.bottom : rect.top, left: rect.left, below });
    }
    setIsHovered(true);
  }, []);

  const handleMouseLeave = useCallback(() => {
    setIsHovered(false);
  }, []);

  const POPOVER_GAP = 6;

  return (
    <span class="inline-block align-baseline">
      <span
        ref={tokenRef}
        class={cn(
          'inline-flex items-center gap-1 px-1.5 py-0.5 rounded border text-xs font-medium cursor-default transition-colors',
          typeStyle.pill,
          isNotFound && 'opacity-50 line-through'
        )}
        onMouseEnter={handleMouseEnter}
        onMouseLeave={handleMouseLeave}
        data-testid="mention-token"
        data-ref-type={refType}
        data-ref-id={id}
        data-not-found={isNotFound ? 'true' : undefined}
      >
        <span class="opacity-60 text-[10px] uppercase tracking-wide">{typeStyle.label}</span>
        <span>{displayText}</span>
      </span>

      {isHovered && (
        <div
          style={{
            position: 'fixed',
            left: `${popoverPos.left}px`,
            top: popoverPos.below
              ? `${popoverPos.top + POPOVER_GAP}px`
              : `${popoverPos.top - POPOVER_GAP}px`,
            transform: popoverPos.below ? 'none' : 'translateY(-100%)',
            zIndex: 9999,
          }}
          class="min-w-[180px] max-w-[280px] bg-surface-raised border border-line-strong/50 rounded-md shadow-lg p-3 text-sm pointer-events-none animate-fadeIn"
          role="tooltip"
          data-testid="mention-token-popover"
        >
          <div class="text-xs text-fg-muted">
            {refType}/{id}
          </div>
        </div>
      )}
    </span>
  );
}

export const MentionToken = memo(MentionTokenBase);

export type TextSegment = { kind: 'text'; content: string };
export type MentionSegment = {
  kind: 'mention';
  raw: string;
  refType: ReferenceType;
  id: string;
  displayText: string;
  status?: string;
};
export type UnknownMentionSegment = { kind: 'unknown-mention'; content: string };
export type Segment = TextSegment | MentionSegment | UnknownMentionSegment;

const VALID_REF_TYPES: ReadonlySet<string> = new Set<string>([
  'file',
  'folder',
] satisfies readonly ReferenceType[]);

export function parseTextWithReferences(text: string, metadata: ReferenceMetadata): Segment[] {
  const segments: Segment[] = [];
  const pattern = new RegExp(REFERENCE_PATTERN.source, REFERENCE_PATTERN.flags);
  let lastIndex = 0;
  let match: RegExpExecArray | null;

  while ((match = pattern.exec(text)) !== null) {
    const raw = match[0];
    const type = match[1];
    const id = match[2];
    const start = match.index;

    if (start > lastIndex) {
      segments.push({ kind: 'text', content: text.slice(lastIndex, start) });
    }

    if (VALID_REF_TYPES.has(type)) {
      const meta = metadata[raw];
      segments.push({
        kind: 'mention',
        raw,
        refType: type as ReferenceType,
        id,
        displayText: meta?.displayText ?? id,
        status: meta?.status,
      });
    } else {
      segments.push({ kind: 'unknown-mention', content: raw });
    }

    lastIndex = pattern.lastIndex;
  }

  if (lastIndex < text.length) {
    segments.push({ kind: 'text', content: text.slice(lastIndex) });
  }

  return segments;
}
