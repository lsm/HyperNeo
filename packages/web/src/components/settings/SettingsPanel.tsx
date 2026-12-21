import type { ComponentChildren } from 'preact';
import { useEffect, useRef } from 'preact/hooks';
import { CloseGlyph } from '../icons/common-glyphs.tsx';
import { FOCUSABLE_SELECTOR } from '../ui/Modal.tsx';

export function SettingsPanel({
  title,
  onClose,
  footer,
  children,
}: {
  title: string;
  onClose: () => void;
  footer?: ComponentChildren;
  children: ComponentChildren;
}) {
  const panel = useRef<HTMLElement>(null);
  const body = useRef<HTMLDivElement>(null);

  useEffect(() => {
    panel.current?.scrollIntoView?.({ block: 'nearest' });
    body.current?.querySelector<HTMLElement>(FOCUSABLE_SELECTOR)?.focus();
  }, []);

  return (
    <section
      ref={panel}
      aria-label={title}
      data-testid="settings-inline-editor"
      class="rounded-lg border border-line-strong bg-surface-raised"
      onKeyDown={(event) => {
        if (event.key !== 'Escape' || event.defaultPrevented) return;
        event.preventDefault();
        onClose();
      }}
    >
      <div class="flex items-center justify-between gap-3 border-b border-line px-4 py-2">
        <h3 class="min-w-0 break-words text-sm font-semibold text-fg">{title}</h3>
        <button
          type="button"
          onClick={onClose}
          aria-label="Close"
          class="flex min-h-11 min-w-11 items-center justify-center rounded p-1 text-fg-muted transition-colors hover:bg-fill-strong hover:text-fg"
        >
          <CloseGlyph class="h-4 w-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" />
        </button>
      </div>
      <div ref={body} class="p-4">
        {children}
      </div>
      {footer && <div class="border-t border-line px-4 py-3">{footer}</div>}
    </section>
  );
}
