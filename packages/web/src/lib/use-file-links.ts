import { useEffect, useRef, useState } from 'preact/hooks';
import {
  type ArtifactPreviewSource,
  beginPreviewOpen,
  openArtifactPreview,
} from './artifact-preview-store.ts';
import { connectionManager } from './connection-manager.ts';
import { checkFileLink, isLiveReference, watchLiveFile } from './live-file-client.ts';
import { connectionState } from './state.ts';

export function useFileLinks(source?: ArtifactPreviewSource, references: readonly string[] = []) {
  const hub =
    source && references.length && connectionState.value === 'connected'
      ? connectionManager.getHubIfConnected()
      : null;
  const key = JSON.stringify(references);
  const [entries, setEntries] = useState(new Map<string, ReturnType<typeof watchLiveFile>>());
  const pending = useRef<AbortController | undefined>(undefined);
  useEffect(() => {
    if (!source || !hub) return;
    const watches = new Map<string, ReturnType<typeof watchLiveFile>>();
    for (const reference of new Set<string>(JSON.parse(key))) {
      const target = { kind: 'reference' as const, source, reference };
      if (isLiveReference(target)) watches.set(reference, watchLiveFile(hub, target, false));
    }
    setEntries(watches);
    return () => {
      pending.current?.abort();
      for (const entry of watches.values()) entry.release();
      setEntries(new Map());
    };
  }, [hub, source?.kind, source?.id, source?.revisionId, key]);
  const refused = new Set<string>();
  for (const [reference, entry] of entries) {
    const state = entry.state.value;
    if (typeof state === 'object' && 'reason' in state) refused.add(reference);
  }
  async function open(reference: string, onOpen?: () => void) {
    if (!source) return;
    const target = { kind: 'reference' as const, source, reference };
    if (hub && isLiveReference(target)) {
      const intent = beginPreviewOpen();
      pending.current = intent;
      await checkFileLink(hub, target);
      if (intent.signal.aborted) return;
    }
    onOpen?.();
    openArtifactPreview(target);
  }
  return { refused, open };
}
