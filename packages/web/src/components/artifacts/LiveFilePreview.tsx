import { openExternalLink } from '../../lib/external-links.ts';
import { useEffect, useRef, useState } from 'preact/hooks';
import { connectionManager } from '../../lib/connection-manager.ts';
import { previewFileCheck, refreshFileCheck, readLiveFile } from '../../lib/live-file-client.ts';
import {
  type ArtifactPreviewTarget,
  backArtifactPreview,
} from '../../lib/artifact-preview-store.ts';
import { connectionState } from '../../lib/state.ts';
import { fileRow } from '../../lib/file-row.ts';
import { t } from '../../lib/i18n/index.ts';
import MarkdownRenderer, { clearArtifactRenderCache } from '../chat/MarkdownRenderer.tsx';
import { ArtifactHtmlDocument } from './ArtifactHtmlDocument.tsx';
import { ArtifactVideo } from './ArtifactVideo.tsx';
import { ArtifactImage } from './ArtifactImage.tsx';
import {
  artifactStateMessage,
  formatBytes,
  KIND_LABELS,
  PreviewHeader,
} from './ArtifactPreview.tsx';

type Reference = Extract<ArtifactPreviewTarget, { kind: 'reference' }>;
type File = Awaited<ReturnType<typeof readLiveFile>>;
function refusal(reason: string, target: Reference, legacy: boolean) {
  if (target.handoff && reason === 'forbidden') return t('artifact.workerUnlisted');
  if (reason === 'owner_unavailable') {
    if (target.handoff) return t('artifact.workerUnreadable');
    if (legacy) return t('artifact.legacyOwner');
  }
  return t(fileRow({ reason }).label);
}

export function LiveFilePreview({
  target,
  markdownClass,
  tabbed = false,
  onAskFile,
}: {
  target: Reference;
  markdownClass?: string;
  tabbed?: boolean;
  onAskFile?: (path: string) => void;
}) {
  const connected = connectionState.value === 'connected';
  const active = useRef<AbortController | null>(null);
  const [result, setResult] = useState<{ target: Reference; file?: File; error?: string }>();
  const legacy = useRef(false);
  const [downloading, setDownloading] = useState(false);
  const [downloadFailed, setDownloadFailed] = useState(false);
  const [pendingUrl, setPendingUrl] = useState<string | null>(null);
  const title = target.reference.split(/[\\/]/).at(-1) || target.reference;
  const shown = connected && result?.target === target ? result : undefined;
  const file = shown?.file;
  const load = async (download = false, retry = false) => {
    const controller = active.current;
    if (!controller) return;
    if (download) {
      setDownloading(true);
      setDownloadFailed(false);
    }
    try {
      const hub = await connectionManager.getHub();
      if (!download && !target.handoff) {
        const check = retry ? await refreshFileCheck(hub, target) : previewFileCheck(hub, target);
        controller.signal.throwIfAborted();
        legacy.current = check === 'old_daemon';
        if (check && typeof check === 'object' && 'reason' in check) {
          setResult({ target, error: check.reason });
          return;
        }
      }
      const next = await readLiveFile(hub, target, controller.signal);
      controller.signal.throwIfAborted();
      if (!download || (file?.kind !== 'video' && file?.kind !== 'audio'))
        setResult({ target, file: next });
      if (download) {
        const url = URL.createObjectURL(next.blob);
        const anchor = document.createElement('a');
        anchor.href = url;
        anchor.download = title;
        anchor.click();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
      }
    } catch (error) {
      if (!controller.signal.aborted) {
        const reason = (error as { code?: string }).code ?? (error as Error).message;
        if (
          download &&
          (file?.kind === 'video' || file?.kind === 'audio') &&
          ![
            'forbidden',
            'FORBIDDEN',
            'UNAUTHORIZED',
            'missing',
            'safe_open_unavailable',
            'unknown_folder',
            'unreadable',
            'source_unavailable',
          ].includes(reason)
        )
          setDownloadFailed(true);
        else setResult({ target, error: reason });
      }
    } finally {
      if (!controller.signal.aborted) setDownloading(false);
    }
  };
  useEffect(() => {
    setResult(undefined);
    setPendingUrl(null);
    setDownloading(false);
    setDownloadFailed(false);
    if (!connected) return;
    const controller = new AbortController();
    active.current = controller;
    void load();
    return () => {
      controller.abort();
      active.current = null;
      clearArtifactRenderCache();
    };
  }, [target, connected]);
  return (
    <section
      class="flex h-full min-h-0 flex-col bg-surface text-fg"
      aria-label={t('artifact.region')}
    >
      <PreviewHeader
        title={tabbed ? undefined : title}
        facts={file ? `${KIND_LABELS[file.kind]} · ${formatBytes(file.blob.size)}` : undefined}
        onBack={tabbed ? undefined : backArtifactPreview}
      >
        {file?.path && onAskFile && (
          <button
            type="button"
            class="rounded-md bg-surface-raised px-3 py-1 text-sm"
            onClick={() => onAskFile(file.path!)}
          >
            {t('artifact.askNeo')}
          </button>
        )}
        {file && downloadFailed && (
          <p role="status" class="text-xs text-fg-muted">
            {t('artifact.downloadFailed')}
          </p>
        )}
        {file && (
          <button
            type="button"
            disabled={downloading}
            class="rounded-md bg-surface-raised px-3 py-1 text-sm"
            onClick={() => void load(true)}
          >
            {t(
              downloading
                ? 'artifact.loading'
                : file.kind === 'html'
                  ? 'artifact.downloadSafeHtml'
                  : 'artifact.download'
            )}
          </button>
        )}
      </PreviewHeader>
      <div
        class="min-h-0 flex-1 overflow-auto px-4 py-4"
        onClick={(event) => {
          const element = event.target instanceof Element ? event.target : null;
          const url = element?.closest('[data-external-href]')?.getAttribute('data-external-href');
          if (url) {
            event.preventDefault();
            setPendingUrl(url);
          }
        }}
      >
        {!file ? (
          <p
            role="status"
            class="flex h-full flex-col items-center justify-center gap-2 text-center text-sm text-fg-muted"
          >
            <span>
              {shown?.error
                ? refusal(shown.error, target, legacy.current)
                : artifactStateMessage(connected ? 'loading' : 'daemon_unavailable')}
            </span>
            {shown?.error && (
              <button
                type="button"
                class="rounded-md bg-surface-raised px-3 py-1 text-fg"
                onClick={() => {
                  setResult(undefined);
                  void load(false, true);
                }}
              >
                {t('artifact.checkAgain')}
              </button>
            )}
          </p>
        ) : file.kind === 'video' || file.kind === 'audio' ? (
          <ArtifactVideo blob={file.blob} title={title} />
        ) : file.kind === 'image' ? (
          <ArtifactImage blob={file.blob} title={title} />
        ) : file.kind === 'html' ? (
          <ArtifactHtmlDocument html={file.html} />
        ) : file.kind === 'markdown' ? (
          <MarkdownRenderer content={file.text} artifactLinks class={markdownClass} />
        ) : (
          <pre class="whitespace-pre-wrap break-words font-mono text-sm select-text">
            {file.text}
          </pre>
        )}
      </div>
      {pendingUrl && (
        <div class="flex flex-wrap items-center gap-2 border-t border-line px-4 py-3 text-sm">
          <span class="basis-full text-fg-muted">{t('artifact.linkPrompt')}</span>
          <code class="min-w-0 flex-1 basis-full break-all">{pendingUrl}</code>
          <button
            type="button"
            class="rounded-md bg-surface-raised px-3 py-1 hover:bg-fill-strong"
            onClick={() => {
              openExternalLink(pendingUrl);
              setPendingUrl(null);
            }}
          >
            {t('artifact.openLink')}
          </button>
          <button
            type="button"
            class="rounded-md px-3 py-1 text-fg-muted hover:text-fg"
            onClick={() => setPendingUrl(null)}
          >
            {t('artifact.cancel')}
          </button>
        </div>
      )}
    </section>
  );
}
