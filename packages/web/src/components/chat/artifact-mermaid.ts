import bundleUrl from 'mermaid/dist/mermaid.min.js?url';
import superpipe, { type PipelineAPI } from 'superpipe';
import frameHtml from './artifact-mermaid-frame.html?raw';
import mathUrl from './artifact-mermaid-math.ts?worker&url';

const maxTextSize = 50_000;
const maxFrames = 8;
const maxHeight = 4096;
const renderTimeout = 10_000;
const bundlePromises = new Map<string, Promise<string>>();

type FrameMessage =
  | { kind: 'mermaid-ready' | 'mermaid-error' }
  | { kind: 'mermaid-size'; height: number };

const readMermaidBundle = (superpipe({})('artifact-mermaid-bundle') as PipelineAPI)
  .input(['url'])
  .pipe((url: string) => fetch(url, { redirect: 'error' }), 'url', 'response')
  .pipe(
    (response: Response) => {
      if (!response.ok) throw new Error('Mermaid renderer unavailable');
      return response.text();
    },
    'response',
    'bundle'
  )
  .endAsync('bundle') as (url: string) => Promise<string>;

function loadBundle(url: string) {
  let bundle = bundlePromises.get(url);
  if (!bundle) {
    bundle = readMermaidBundle(url).catch((error: unknown) => {
      bundlePromises.delete(url);
      throw error;
    });
    bundlePromises.set(url, bundle);
  }
  return bundle;
}

function mountDiagram(wrapper: HTMLElement, source: string, bundles: string[], theme: string) {
  const frame = document.createElement('iframe');
  frame.title = 'Mermaid diagram';
  frame.sandbox.add('allow-scripts');
  frame.referrerPolicy = 'no-referrer';
  frame.inert = true;
  frame.style.cssText = 'display:block;width:100%;border:0;height:1px;visibility:hidden';
  const nonce = Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) =>
    byte.toString(16).padStart(2, '0')
  ).join('');
  frame.srcdoc = frameHtml.replaceAll('MERMAID_NONCE', nonce);

  let timeout: number | undefined;
  let ready = false;
  let started = false;
  const layout = new ResizeObserver(syncLayout);

  function stopTimeout() {
    window.clearTimeout(timeout);
    timeout = undefined;
  }

  function syncLayout() {
    if (!frame.offsetWidth) {
      stopTimeout();
      return;
    }
    timeout ??= window.setTimeout(cleanup, renderTimeout);
    if (!ready || started) return;
    started = true;
    frame.contentWindow?.postMessage(
      { kind: 'render-mermaid', bundles, source, theme, maxTextSize },
      '*'
    );
  }

  function cleanup() {
    stopTimeout();
    layout.disconnect();
    window.removeEventListener('message', receive);
    frame.remove();
    wrapper.hidden = false;
  }

  function receive(event: MessageEvent<FrameMessage | null>) {
    if (event.source !== frame.contentWindow || event.origin !== 'null') return;
    const message = event.data;
    switch (message?.kind) {
      case 'mermaid-ready':
        if (!ready) {
          ready = true;
          syncLayout();
        }
        break;
      case 'mermaid-error':
        cleanup();
        break;
      case 'mermaid-size': {
        const { height } = message;
        if (height === 0) break;
        if (!Number.isInteger(height) || height < 0 || height > maxHeight) {
          cleanup();
          return;
        }
        stopTimeout();
        layout.disconnect();
        frame.style.height = `${height}px`;
        frame.style.visibility = 'visible';
        wrapper.hidden = true;
        break;
      }
    }
  }

  window.addEventListener('message', receive);
  wrapper.after(frame);
  layout.observe(frame);
  return cleanup;
}

export function attachArtifactMermaidDiagrams(container: HTMLElement, theme: string) {
  const candidates: Array<{ source: string; wrapper: HTMLElement }> = [];
  for (const block of container.querySelectorAll('pre code.language-mermaid')) {
    const source = block.textContent ?? '';
    const wrapper = block.closest<HTMLElement>('.code-block-wrapper');
    if (wrapper && source.length <= maxTextSize) candidates.push({ source, wrapper });
    if (candidates.length === maxFrames) break;
  }
  if (candidates.length === 0) return;

  let cancelled = false;
  const cleanups: Array<() => void> = [];
  for (const { source, wrapper } of candidates) {
    const urls = source.includes('$$') ? [bundleUrl, mathUrl] : [bundleUrl];
    Promise.all(urls.map(loadBundle))
      .then((bundles) => {
        if (!cancelled) cleanups.push(mountDiagram(wrapper, source, bundles, theme));
      })
      .catch(() => undefined);
  }
  return () => {
    cancelled = true;
    for (const cleanup of cleanups) cleanup();
  };
}
