import { PREVIEWABLE_FILE_EXTENSIONS } from '@hyperneo/shared/types/artifact-file';
import { t } from '../../lib/i18n/index.ts';

const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function mark(element: Element, reference: string, label = reference) {
  element.setAttribute('data-preview-reference', reference);
  if (element.tagName === 'A') return;
  element.setAttribute('role', 'link');
  element.setAttribute('tabindex', '0');
  if (!element.hasAttribute('data-markdown-file-reference'))
    element.setAttribute('aria-label', t('artifact.openNamed', { name: label }));
}

export function isMarkdownFileReference(href: string) {
  const path = /^file:\/[^?#]*\.([\w-]+)$/.exec(href);
  return path !== null && PREVIEWABLE_FILE_EXTENSIONS.has(path[1].toLowerCase());
}

export function demoteLocalFileLinks(container: HTMLElement) {
  container.querySelectorAll('a[href]').forEach((anchor) => {
    const href = anchor.getAttribute('href') ?? '';
    const local = /^(?:\/(?!\/)|~\/|file:)([^?#]*\.([\w-]+))([?#].*)?$/.exec(href);
    if (!local || (!local[3] && PREVIEWABLE_FILE_EXTENSIONS.has(local[2].toLowerCase()))) return;
    const span = document.createElement('span');
    span.append(...anchor.childNodes);
    anchor.replaceWith(span);
  });
}

export function markPreviewReferences(
  container: HTMLElement,
  references: readonly string[],
  labels: ReadonlyMap<string, { path: string; label: string }> = new Map()
) {
  if (references.length === 0 && labels.size === 0) return;
  const external = new Set(references.filter((reference) => /^https?:\/\//i.test(reference)));
  container.querySelectorAll('code').forEach((code) => {
    const reference = code.textContent ?? '';
    if (code.closest('a, pre') || !external.has(reference)) return;
    const anchor = document.createElement('a');
    anchor.href = reference;
    anchor.target = '_blank';
    anchor.rel = 'noopener noreferrer';
    code.replaceWith(anchor);
    anchor.append(code);
  });
  const clickable = new Set(references.filter((reference) => !external.has(reference)));
  const wanted = new Set([...clickable, ...labels.keys()]);
  if (wanted.size === 0) return;
  const apply = (element: Element, reference: string) => {
    const display = labels.get(reference);
    if (display && (element.textContent === reference || element.textContent === display.path)) {
      let text: Node = element;
      while (text.childNodes.length === 1) text = text.firstChild!;
      if (text.nodeType === Node.TEXT_NODE) {
        element.setAttribute('data-original-reference', element.textContent);
        text.textContent = display.label;
      }
    }
    if (clickable.has(reference)) mark(element, reference, display?.label);
  };
  container.querySelectorAll('a[href]').forEach((anchor) => {
    const href = anchor.getAttribute('href') ?? '';
    if (wanted.has(href)) apply(anchor, href);
  });
  container.querySelectorAll('[data-markdown-file-reference]').forEach((element) => {
    const reference = element.getAttribute('data-markdown-file-reference') ?? '';
    if (wanted.has(reference)) apply(element, reference);
  });
  container.querySelectorAll('code').forEach((code) => {
    const text = code.textContent ?? '';
    if (!code.closest('pre, [data-markdown-file-reference]') && wanted.has(text)) apply(code, text);
  });
  const patterns = [...wanted]
    .sort((a, b) => b.length - a.length)
    .map((reference) =>
      reference.startsWith('/') || reference.startsWith('~/')
        ? `(?<![A-Za-z0-9_./~-])(?<![A-Za-z0-9]:)${escape(reference)}(?![A-Za-z0-9_/-]|[.~]+[A-Za-z0-9_/-])`
        : `(?<=(?:^|\\s)[('"“]*)${escape(reference)}(?=[),.!?;:'"”]*(?:\\s|$))`
    );
  const pattern = new RegExp(`(${patterns.join('|')})`, 'g');
  const walker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT, {
    acceptNode: (node) =>
      node.parentElement?.closest(
        'a, code, pre, [data-preview-reference], [data-markdown-file-reference]'
      )
        ? NodeFilter.FILTER_REJECT
        : NodeFilter.FILTER_ACCEPT,
  });
  const nodes: Text[] = [];
  while (walker.nextNode()) nodes.push(walker.currentNode as Text);
  for (const node of nodes) {
    const parts = (node.nodeValue ?? '').split(pattern);
    if (parts.length === 1) continue;
    node.replaceWith(
      ...parts.map((part, index) => {
        if (index % 2 === 0) return part;
        const span = document.createElement('span');
        if (clickable.has(part)) span.className = 'preview-reference';
        span.textContent = part;
        apply(span, part);
        return span;
      })
    );
  }
}
