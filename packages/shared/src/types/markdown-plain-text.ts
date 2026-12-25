import { unified } from 'unified';
import remarkParse from 'remark-parse';
import remarkGfm from 'remark-gfm';

interface Node {
  type: string;
  value?: string;
  alt?: string | null;
  children?: Node[];
}

const markdown = unified().use(remarkParse).use(remarkGfm);
const blockParents = new Set(['root', 'blockquote', 'list', 'listItem', 'table', 'tableRow']);

function textOf(node: Node): string {
  if (node.type === 'html') return '';
  if (node.type === 'break') return ' ';
  if (!node.children) return node.value ?? node.alt ?? '';
  return node.children.map(textOf).join(blockParents.has(node.type) ? ' ' : '');
}

export function markdownPlainText(source: string): string {
  return textOf(markdown.parse(source)).replace(/\s+/g, ' ').trim();
}
