const ALLOWED_KEYS = new Map<string, ReadonlySet<string>>([
  ['tool_use', new Set(['type', 'id', 'name', 'input', 'cache_control'])],
]);

export function stripDisallowedBlockKeys<T extends { type: string }>(block: T): T {
  const allowed = ALLOWED_KEYS.get(block.type);
  if (!allowed || Object.keys(block).every((key) => allowed.has(key))) return block;
  return Object.fromEntries(Object.entries(block).filter(([key]) => allowed.has(key))) as T;
}

type ReplayBlock = { type: string; [key: string]: unknown };

function mcpResultText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .flatMap((part: unknown) =>
      part &&
      typeof part === 'object' &&
      'type' in part &&
      part.type === 'text' &&
      'text' in part &&
      typeof part.text === 'string'
        ? [part.text]
        : []
    )
    .join('\n');
}

export function rewriteProviderOnlyBlocks(
  blocks: ReplayBlock[],
  previousProvider: string,
  targetProvider: string
): ReplayBlock[] {
  if (previousProvider === targetProvider || targetProvider !== 'anthropic') return blocks;
  return blocks.map((block) => {
    if (block.type === 'mcp_tool_use') {
      const name = typeof block.name === 'string' ? `: ${block.name}` : '';
      return { type: 'text', text: `[MCP tool call${name}]` };
    }
    if (block.type === 'mcp_tool_result') {
      const text = mcpResultText(block.content);
      return { type: 'text', text: text ? `[MCP tool result]\n${text}` : '[MCP tool result]' };
    }
    return block;
  });
}
