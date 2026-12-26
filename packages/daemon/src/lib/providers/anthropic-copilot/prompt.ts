import type {
  AnthropicMessage,
  ContentBlock,
  ImageBlock,
  TextBlock,
  ToolResultBlock,
} from './types.js';

export interface BridgeImage {
  data: string;
  mediaType: string;
  bytes: number;
}

function imageFromBlock(block: ImageBlock): BridgeImage {
  const source = block.source;
  if (typeof source !== 'object' || source === null) {
    throw new Error('Image block has an invalid source');
  }
  const s = source as Record<string, unknown>;
  if (s['type'] === 'url') {
    throw new Error('Copilot bridge does not support URL image sources');
  }
  if (
    s['type'] === 'base64' &&
    typeof s['media_type'] === 'string' &&
    typeof s['data'] === 'string'
  ) {
    return {
      data: s['data'],
      mediaType: s['media_type'],
      bytes: Buffer.from(s['data'], 'base64').length,
    };
  }
  throw new Error('Image block has an invalid source');
}

function blocksOf(msg: AnthropicMessage): ContentBlock[] {
  return typeof msg.content === 'string' ? [] : msg.content;
}

export function messageTopLevelImages(msg: AnthropicMessage): BridgeImage[] {
  return blocksOf(msg).flatMap((block) => (block.type === 'image' ? [imageFromBlock(block)] : []));
}

export function messageTopLevelText(msg: AnthropicMessage): string {
  if (typeof msg.content === 'string') return msg.content;
  return msg.content
    .flatMap((block) => (block.type === 'text' && block.text ? [block.text] : []))
    .join('\n');
}

export function collectImages(messages: AnthropicMessage[]): BridgeImage[] {
  return messages.flatMap(blocksOf).flatMap((block) => {
    if (block.type === 'image') return [imageFromBlock(block)];
    if (block.type !== 'tool_result' || !Array.isArray(block.content)) return [];
    return block.content.flatMap((part) => (part.type === 'image' ? [imageFromBlock(part)] : []));
  });
}

function toolResultParts(content: string | Array<TextBlock | ImageBlock> | undefined): {
  text: string;
  images: BridgeImage[];
} {
  if (content == null) return { text: '', images: [] };
  if (typeof content === 'string') return { text: content, images: [] };
  const text: string[] = [];
  const images: BridgeImage[] = [];
  for (const b of content) {
    if (b.type === 'image') images.push(imageFromBlock(b));
    else text.push(b.text);
  }
  return { text: text.join('\n'), images };
}

export interface ImageOmission {
  left: number;
  text: string;
}

function omitted(omission: ImageOmission | undefined, count: number): string[] {
  const n = omission ? Math.min(omission.left, count) : 0;
  if (omission) omission.left -= n;
  return Array.from({ length: n }, () => omission?.text ?? '');
}

function formatBlocks(
  blocks: ContentBlock[],
  label: string,
  parts: string[],
  omission: ImageOmission | undefined
): void {
  for (const block of blocks) {
    if (block.type === 'text') {
      if (block.text) parts.push(`${label}: ${block.text}`);
    } else if (block.type === 'tool_use') {
      parts.push(`[Assistant called tool ${block.name} with args: ${JSON.stringify(block.input)}]`);
    } else if (block.type === 'tool_result') {
      const prefix = block.is_error ? '[Tool error for' : '[Tool result for';
      const { text, images } = toolResultParts(block.content);
      const notes = omitted(omission, images.length);
      parts.push(`${prefix} ${block.tool_use_id}]: ${[text, ...notes].join('\n')}`);
    } else if (block.type === 'image') {
      parts.push(...omitted(omission, 1));
    }
  }
}

export function formatAnthropicPrompt(
  messages: AnthropicMessage[],
  omission?: ImageOmission
): string {
  const parts: string[] = [];
  for (const msg of messages) {
    const label = msg.role === 'user' ? '[User]' : '[Assistant]';
    if (typeof msg.content === 'string') parts.push(`${label}: ${msg.content}`);
    else formatBlocks(msg.content, label, parts, omission);
  }
  return parts.join('\n\n');
}

export function extractSystemText(system: string | TextBlock[] | undefined): string | undefined {
  if (system == null) return undefined;
  if (typeof system === 'string') return system || undefined;
  const text = system
    .filter((b) => b.type === 'text')
    .map((b) => b.text)
    .join('\n\n');
  return text || undefined;
}

function userToolResults(messages: AnthropicMessage[]): ToolResultBlock[] {
  return messages
    .filter((msg) => msg.role === 'user')
    .flatMap(blocksOf)
    .filter((block): block is ToolResultBlock => block.type === 'tool_result');
}

export function extractToolResultIds(messages: AnthropicMessage[]): string[] {
  return userToolResults(messages).map((r) => r.tool_use_id);
}

function findToolResult(messages: AnthropicMessage[], toolUseId: string) {
  return userToolResults(messages).find((r) => r.tool_use_id === toolUseId);
}

export function extractToolResultIsError(messages: AnthropicMessage[], toolUseId: string): boolean {
  return findToolResult(messages, toolUseId)?.is_error === true;
}

export function extractToolResultParts(
  messages: AnthropicMessage[],
  toolUseId: string
): { text: string; images: BridgeImage[] } | undefined {
  const result = findToolResult(messages, toolUseId);
  return result && toolResultParts(result.content);
}
