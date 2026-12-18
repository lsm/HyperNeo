import { CheckGlyph, ChevronDownGlyph, CloseGlyph } from '../../icons/common-glyphs.tsx';
import { getToolConfig } from './tool-registry.ts';
import { useEffect, useState } from 'preact/hooks';
import type { ToolResultCardProps } from './tool-types.ts';
import { ToolIcon } from './ToolIcon.tsx';
import { ToolSummary } from './ToolSummary.tsx';
import { TaskProgressLine } from './TaskProgressLine.tsx';
import { DiffViewer } from './DiffViewer.tsx';
import { CodeViewer } from './CodeViewer.tsx';
import { getToolDisplayName, getToolColors, getOutputDisplayText } from './tool-utils.ts';
import { isFileReadOutput, isFileEditOutput, isFileWriteOutput } from './sdk-tool-types.ts';
import { cn } from '../../../lib/utils.ts';
import { connectionManager } from '../../../lib/connection-manager.ts';
import { toast } from '../../../lib/toast.ts';
import { ConfirmModal } from '../../ui/ConfirmModal.tsx';
import { MessagePhotos } from '../../MessagePhotos.tsx';
import { type CappedOutput, FullOutputNotice, useFullToolOutput } from './FullOutputNotice.tsx';
import { useFoldedActivity } from '../chat-display-mode.ts';

const imageMediaTypes = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);

function readImageSource(value: unknown): string | null {
  if (!value || typeof value !== 'object') return null;
  const record = value as Record<string, unknown>;
  const image = record.type === 'image' && record.file ? record.file : record.source;
  if (!image || typeof image !== 'object') return null;
  const imageRecord = image as Record<string, unknown>;
  const mediaType = record.file ? imageRecord.type : imageRecord.media_type;
  const data = record.file ? imageRecord.base64 : imageRecord.data;
  if (typeof mediaType !== 'string' || !imageMediaTypes.has(mediaType)) return null;
  if (typeof data !== 'string' || !data) return null;
  if (!record.file && imageRecord.type !== 'base64') return null;
  return `data:${mediaType};base64,${data}`;
}

const CAPPED_IMAGE_PLACEHOLDER =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAEAAAAAwCAIAAAAuKetIAAAAQ0lEQVR42u3PMQ0AAAgDsPnXtwM5WOAlaVIDTTuvRUBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEDgagHEMQHDqn9gAwAAAABJRU5ErkJggg==';

function readImageSources(
  structuredOutput: unknown,
  output: unknown,
  linked: (index: number) => string | null,
  omitted: number
): { src: string; fullSrc?: string }[] {
  const content =
    output && typeof output === 'object' ? (output as Record<string, unknown>).content : null;
  let index = -1;
  const found = (Array.isArray(content) ? content : []).flatMap((block) => {
    const record = block as Record<string, unknown> | null;
    if (record?.type !== 'image') return [];
    index += 1;
    const src = readImageSource(block);
    if (src) return [{ src }];
    const fullSrc = 'data_capped' in record ? linked(index) : null;
    return fullSrc ? [{ src: CAPPED_IMAGE_PLACEHOLDER, fullSrc }] : [];
  });
  const whole = readImageSource(structuredOutput) ?? readImageSource(output);
  if (!found.length && whole) return [{ src: whole }];
  const trailing = Array.from(
    { length: Math.max(0, omitted - found.length) },
    (_, i) => i + found.length
  )
    .flatMap((i) => linked(i) ?? [])
    .map((fullSrc) => ({ src: CAPPED_IMAGE_PLACEHOLDER, fullSrc }));
  if (found.length || trailing.length) return [...found, ...trailing];
  const structured = structuredOutput as Record<string, unknown> | null;
  const fullSrc = structured?.type === 'image' && 'data_capped' in structured ? linked(0) : null;
  return fullSrc ? [{ src: CAPPED_IMAGE_PLACEHOLDER, fullSrc }] : [];
}

function readContentText(output: unknown): string | null {
  if (typeof output === 'string') return output;
  if (!output || typeof output !== 'object') return null;
  const content = (output as Record<string, unknown>).content;
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return null;
  const text = content
    .filter(
      (block): block is { type: 'text'; text: string } =>
        block?.type === 'text' && typeof block.text === 'string'
    )
    .map((block) => block.text)
    .join('\n');
  return text || null;
}

function stripLineNumbers(content: string): string {
  return content
    .split('\n')
    .map((line) => {
      const match = line.match(/^\s*\d+→(.*)$/);
      return match ? match[1] : line;
    })
    .join('\n');
}

function structuredPatchToDiff(
  patch: {
    oldStart: number;
    oldLines: number;
    newStart: number;
    newLines: number;
    lines: string[];
  }[]
): string {
  return patch
    .map((hunk) => {
      const header = `@@ -${hunk.oldStart},${hunk.oldLines} +${hunk.newStart},${hunk.newLines} @@`;
      return [header, ...hunk.lines].join('\n');
    })
    .join('\n');
}

export function ToolResultCard(props: ToolResultCardProps) {
  const { output, structuredOutput, capped } = useFullToolOutput(
    props.output,
    props.structuredOutput,
    props.sessionId,
    props.messageUuid,
    props.toolId
  );
  return (
    <ToolResultCardBody
      {...props}
      output={output}
      structuredOutput={structuredOutput}
      capped={props.isOutputRemoved ? undefined : capped}
    />
  );
}

function ToolResultCardBody({
  toolName,
  toolId,
  input,
  output,
  structuredOutput,
  readImages: capturedImages,
  isError = false,
  variant = 'default',
  defaultExpanded,
  messageUuid,
  sessionId,
  isOutputRemoved = false,
  disableExpand = false,
  onExpand,
  className,
  isRunning = false,
  taskNotification,
  taskProgress,
  capped,
}: ToolResultCardProps & { capped?: CappedOutput }) {
  const taskStatus = taskNotification?.status;
  const notificationIsError = taskStatus === 'failed' || taskStatus === 'stopped';
  const notificationIsSuccess = taskStatus === 'completed';
  const showErrorIcon = notificationIsError || (!taskNotification && isError);
  const inputRecord = input as Record<string, unknown>;
  const outputRecord = (output || {}) as Record<string, unknown>;
  const readOutput =
    isFileReadOutput(structuredOutput) && structuredOutput.type === 'image'
      ? structuredOutput
      : output;
  const linkedReadImage = (index: number) =>
    sessionId && messageUuid && toolId
      ? `/api/sessions/${encodeURIComponent(sessionId)}/messages/${encodeURIComponent(messageUuid)}/read-images/${encodeURIComponent(toolId)}/${index}`
      : null;
  const readImages =
    toolName === 'Read'
      ? readImageSources(
          structuredOutput,
          output,
          linkedReadImage,
          capturedImages?.filter((image) => image.toolUseId === toolId).length ?? 0
        )
      : [];
  const readPath = inputRecord?.file_path as string | undefined;
  const readLabel = readPath ? `Image read from ${readPath}` : 'Image read by agent';
  const readPhotos = readImages.map((image) => ({ ...image, label: readLabel }));
  const readText = toolName === 'Read' ? readContentText(output) : null;

  const colors = getToolColors(toolName);
  const displayName = getToolDisplayName(toolName, input);
  const folded = useFoldedActivity();
  const shouldExpand =
    defaultExpanded !== undefined
      ? defaultExpanded
      : !folded && (getToolConfig(toolName).defaultExpanded || false);
  const [isExpanded, setIsExpanded] = useState(shouldExpand);
  useEffect(() => setIsExpanded(shouldExpand), [shouldExpand]);
  const [deleting, setDeleting] = useState(false);
  const [showConfirmModal, setShowConfirmModal] = useState(false);
  const customRenderer = getToolConfig(toolName).customRenderer
    ? getToolConfig(toolName).customRenderer
    : null;

  const handleDeleteClick = () => {
    if (!messageUuid || !sessionId) {
      toast.error('Cannot delete: missing message or session ID');
      return;
    }
    setShowConfirmModal(true);
  };

  const handleConfirmDelete = async () => {
    try {
      setDeleting(true);
      const hub = await connectionManager.getHub();
      await hub.request('message.removeOutput', {
        sessionId,
        messageUuid,
      });
      toast.success('Tool output removed. Reloading session...');
      setShowConfirmModal(false);

      setTimeout(() => {
        window.location.reload();
      }, 500);
    } catch (err) {
      const errorMessage = err instanceof Error ? err.message : 'Failed to remove output';
      toast.error(errorMessage);
      setDeleting(false);
    }
  };

  if (variant === 'compact') {
    return (
      <div
        class={cn(
          'flex items-center gap-2 py-1 px-2 rounded border',
          colors.bg,
          colors.border,
          className
        )}
      >
        <ToolIcon toolName={toolName} size="sm" />
        <span class={cn('text-xs font-medium truncate', colors.text)}>{displayName}</span>
        {isError && (
          <CloseGlyph
            class="w-3 h-3 text-danger ml-auto flex-shrink-0"
            fill="none"
            stroke="currentColor"
            viewBox="0 0 24 24"
            pathProps={{ strokeLinecap: 'round', strokeLinejoin: 'round', strokeWidth: 2 }}
          />
        )}
      </div>
    );
  }

  if (variant === 'inline') {
    return (
      <span
        class={cn('inline-flex items-center gap-1.5 px-2 py-0.5 rounded', colors.bg, className)}
      >
        <ToolIcon toolName={toolName} size="xs" />
        <span class={cn('text-xs font-medium', colors.text)}>{displayName}</span>
        {isError && <span class="text-xs text-danger">✗</span>}
      </span>
    );
  }

  const calculateDiffCounts = (oldText: string, newText: string) => {
    const oldLines = oldText.split('\n');
    const newLines = newText.split('\n');

    let firstDiffIndex = 0;
    while (
      firstDiffIndex < Math.min(oldLines.length, newLines.length) &&
      oldLines[firstDiffIndex] === newLines[firstDiffIndex]
    ) {
      firstDiffIndex++;
    }

    let lastDiffIndexOld = oldLines.length - 1;
    let lastDiffIndexNew = newLines.length - 1;
    while (
      lastDiffIndexOld > firstDiffIndex &&
      lastDiffIndexNew > firstDiffIndex &&
      oldLines[lastDiffIndexOld] === newLines[lastDiffIndexNew]
    ) {
      lastDiffIndexOld--;
      lastDiffIndexNew--;
    }

    const removedLines = lastDiffIndexOld - firstDiffIndex + 1;
    const addedLines = lastDiffIndexNew - firstDiffIndex + 1;

    return { addedLines, removedLines };
  };

  const getLineCountDisplay = () => {
    if (toolName === 'Read') {
      if (isFileReadOutput(output) && output.type === 'text') {
        return <span class="text-xs text-fg-muted font-mono">{output.file.numLines}</span>;
      }
      const content =
        typeof output === 'string'
          ? output
          : output && typeof output === 'object'
            ? (outputRecord.content as string | undefined)
            : undefined;
      if (content && typeof content === 'string') {
        const lineCount = content.split('\n').length;
        return <span class="text-xs text-fg-muted font-mono">{lineCount}</span>;
      }
    } else if (toolName === 'Write') {
      const content = inputRecord?.content as string | undefined;
      if (content && typeof content === 'string') {
        const lineCount = content.split('\n').length;
        return <span class="text-xs text-success font-mono">+{lineCount}</span>;
      }
    } else if (toolName === 'Edit') {
      const oldText = inputRecord?.old_string as string | undefined;
      const newText = inputRecord?.new_string as string | undefined;
      if (oldText && newText) {
        const { addedLines, removedLines } = calculateDiffCounts(oldText, newText);
        return (
          <span class="text-xs font-mono flex items-center gap-1">
            <span class="text-success">+{addedLines}</span>
            <span class="text-danger">-{removedLines}</span>
          </span>
        );
      }
    }
    return null;
  };

  const lineCountDisplay = getLineCountDisplay();

  const card = (
    <div
      class={cn(
        'border rounded-lg overflow-hidden',
        isRunning && 'relative',
        colors.bg,
        colors.border,
        className
      )}
    >
      <button
        onClick={() => {
          if (disableExpand) return;
          if (!isExpanded) onExpand?.();
          setIsExpanded(!isExpanded);
        }}
        class={cn(
          'w-full flex items-center justify-between p-3 transition-colors',
          'hover:bg-opacity-80 dark:hover:bg-opacity-80'
        )}
      >
        <div class="flex items-center gap-2 min-w-0 flex-1">
          <ToolIcon toolName={toolName} size="md" />
          <span class={cn('font-semibold text-sm flex-shrink-0', colors.text)}>{displayName}</span>
          <span class={cn('text-sm font-mono truncate', colors.lightText)}>
            <ToolSummary toolName={toolName} input={input} maxLength={60} />
          </span>
        </div>

        <div class="flex items-center gap-2 flex-shrink-0">
          {lineCountDisplay}
          {notificationIsSuccess && (
            <CheckGlyph
              class="w-4 h-4 text-success"
              fill="none"
              stroke="currentColor"
              viewBox="0 0 24 24"
              aria-label="task completed"
              pathProps={{ strokeLinecap: 'round', strokeLinejoin: 'round', strokeWidth: 2 }}
            />
          )}
          {showErrorIcon && (
            <CloseGlyph
              class="w-4 h-4 text-danger"
              fill="none"
              stroke="currentColor"
              viewBox="0 0 24 24"
              aria-label={
                taskNotification
                  ? taskStatus === 'stopped'
                    ? 'task stopped'
                    : 'task failed'
                  : undefined
              }
              pathProps={{ strokeLinecap: 'round', strokeLinejoin: 'round', strokeWidth: 2 }}
            />
          )}
          {!disableExpand && (
            <ChevronDownGlyph
              class={cn(
                'w-5 h-5 transition-transform',
                colors.iconColor,
                isExpanded ? 'rotate-180' : ''
              )}
              fill="none"
              stroke="currentColor"
              viewBox="0 0 24 24"
              pathProps={{ strokeLinecap: 'round', strokeLinejoin: 'round', strokeWidth: 2 }}
            />
          )}
        </div>
      </button>

      {isRunning && taskProgress && <TaskProgressLine progress={taskProgress} />}

      {isExpanded && (
        <div class={cn('p-3 border-t bg-surface space-y-3', colors.border)}>
          <FullOutputNotice capped={capped} />
          {taskNotification && (taskNotification.summary || taskNotification.usage) && (
            <div class="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs">
              {taskNotification.summary && (
                <span
                  class={cn(
                    'font-medium',
                    notificationIsSuccess
                      ? 'text-success-soft'
                      : notificationIsError
                        ? 'text-danger-soft'
                        : 'text-fg-soft'
                  )}
                >
                  {taskNotification.summary}
                </span>
              )}
              {taskNotification.usage && (
                <span class="flex flex-wrap gap-x-4 gap-y-1 font-mono text-fg-muted">
                  <span>{taskNotification.usage.total_tokens.toLocaleString()} tokens</span>
                  <span>{taskNotification.usage.tool_uses} tool uses</span>
                  <span>{(taskNotification.usage.duration_ms / 1000).toFixed(1)}s</span>
                </span>
              )}
            </div>
          )}
          {isError && output !== undefined && output !== null && (
            <div>
              <div class="text-xs font-semibold text-danger mb-2">
                Error
                {inputRecord?.file_path && (
                  <span class="font-normal text-fg-muted ml-1">
                    — {String(inputRecord.file_path)}
                  </span>
                )}
              </div>
              <pre
                class={cn(
                  'text-xs p-3 rounded overflow-x-auto border',
                  'bg-danger/10 border-danger/40 text-danger-soft'
                )}
              >
                {getOutputDisplayText(output)}
              </pre>
            </div>
          )}

          {customRenderer ? (
            customRenderer({ toolName, input, output, isError, variant })
          ) : toolName === 'Edit' && !isError ? (
            isFileEditOutput(output) ? (
              <div class="space-y-3">
                <DiffViewer
                  oldText={output.oldString}
                  newText={output.newString}
                  filePath={output.filePath}
                />
                {output.structuredPatch.length > 0 && variant === 'detailed' && (
                  <details>
                    <summary class="text-xs text-fg-muted cursor-pointer">Structured patch</summary>
                    <CodeViewer
                      code={structuredPatchToDiff(output.structuredPatch)}
                      filePath={output.filePath}
                      language="diff"
                      showLineNumbers={false}
                      showHeader={false}
                      maxHeight="none"
                    />
                  </details>
                )}
                {output.gitDiff && (
                  <div class="text-xs text-fg-muted">
                    Git: {output.gitDiff.additions} additions, {output.gitDiff.deletions} deletions
                  </div>
                )}
              </div>
            ) : inputRecord?.old_string && inputRecord?.new_string ? (
              <DiffViewer
                oldText={inputRecord.old_string as string}
                newText={inputRecord.new_string as string}
                filePath={inputRecord.file_path as string | undefined}
              />
            ) : null
          ) : toolName === 'Read' && !isError ? (
            isFileReadOutput(readOutput) ? (
              readOutput.type === 'text' ? (
                <CodeViewer
                  code={stripLineNumbers(readOutput.file.content)}
                  filePath={readOutput.file.filePath}
                  showLineNumbers={true}
                  showHeader={true}
                  maxHeight="none"
                />
              ) : readOutput.type === 'file_unchanged' ? (
                <div class="text-xs text-fg-muted italic">
                  File unchanged: {readOutput.file.filePath}
                </div>
              ) : readOutput.type === 'image' && readImages.length > 0 ? (
                <div class="flex flex-wrap gap-2">
                  <MessagePhotos photos={readPhotos} />
                </div>
              ) : (
                <pre class="text-xs bg-surface-raised p-3 rounded overflow-x-auto border border-line">
                  {JSON.stringify(readOutput, null, 2)}
                </pre>
              )
            ) : readImages.length > 0 ? (
              <div class="space-y-2">
                {readText && <div class="text-xs text-fg-muted">{readText}</div>}
                <div class="flex flex-wrap gap-2">
                  <MessagePhotos photos={readPhotos} />
                </div>
              </div>
            ) : readText ? (
              <CodeViewer
                code={stripLineNumbers(readText)}
                filePath={inputRecord?.file_path as string | undefined}
                showLineNumbers={true}
                showHeader={true}
                maxHeight="none"
              />
            ) : null
          ) : toolName === 'Write' && !isError ? (
            isFileWriteOutput(output) ? (
              <div>
                {variant === 'detailed' && (
                  <div class="text-xs font-semibold text-fg-muted mb-2">
                    {output.type === 'create' ? 'New File' : 'Updated File'}: {output.filePath}
                  </div>
                )}
                <CodeViewer
                  code={output.content}
                  filePath={output.filePath}
                  showLineNumbers={true}
                  showHeader={true}
                  maxHeight="none"
                />
                {output.gitDiff && (
                  <div class="text-xs text-fg-muted mt-1">
                    Git: {output.gitDiff.additions} additions, {output.gitDiff.deletions} deletions
                  </div>
                )}
              </div>
            ) : inputRecord?.content && typeof inputRecord.content === 'string' ? (
              <div>
                {variant === 'detailed' && (
                  <div class="text-xs font-semibold text-fg-muted mb-2">File Content:</div>
                )}
                <CodeViewer
                  code={inputRecord.content as string}
                  filePath={inputRecord.file_path as string | undefined}
                  showLineNumbers={true}
                  showHeader={true}
                  maxHeight="none"
                />
              </div>
            ) : null
          ) : toolName === 'Thinking' ? (
            <div>
              {variant === 'detailed' && (
                <div class="text-xs font-semibold text-fg-muted mb-2">
                  Extended Thinking Process ({typeof input === 'string' ? input.length : 0}{' '}
                  characters)
                </div>
              )}
              <div
                class={cn('text-xs p-3 rounded overflow-x-auto border', colors.bg, colors.border)}
              >
                <pre class={cn('text-sm whitespace-pre-wrap font-mono', colors.text)}>
                  {typeof input === 'string' ? input : JSON.stringify(input, null, 2)}
                </pre>
              </div>
              {variant === 'detailed' && (
                <div class="text-xs text-fg-muted italic">
                  This is Claude's internal reasoning process before generating the final response.
                </div>
              )}
            </div>
          ) : (
            <>
              {variant === 'detailed' && (
                <div>
                  <div class="text-xs font-semibold text-fg-muted mb-1">Tool ID:</div>
                  <div class="text-xs font-mono text-fg-soft break-all">{toolId}</div>
                </div>
              )}

              <div>
                <div class="text-xs font-semibold text-fg-muted mb-2">Input:</div>
                <pre class="text-xs bg-surface-raised p-3 rounded overflow-x-auto border border-line">
                  {JSON.stringify(input, null, 2)}
                </pre>
              </div>

              {!isError && output !== undefined && output !== null && (
                <div>
                  <div class="flex items-center justify-between mb-2">
                    <div class="text-xs font-semibold text-fg-muted">Output:</div>
                    {messageUuid && sessionId && !isOutputRemoved && (
                      <button
                        onClick={handleDeleteClick}
                        disabled={deleting}
                        class="flex items-center gap-1 px-2 py-1 text-xs font-medium text-danger hover:text-red-700 dark:hover:text-red-300 hover:bg-danger/10 dark:hover:bg-red-900/20 rounded transition-colors disabled:opacity-50"
                        title="Remove this tool output from context to reduce session size"
                      >
                        <svg
                          class="w-3.5 h-3.5"
                          fill="none"
                          viewBox="0 0 24 24"
                          stroke="currentColor"
                        >
                          <path
                            strokeLinecap="round"
                            strokeLinejoin="round"
                            strokeWidth={2}
                            d="M19 7l-.867 12.142A2 2 0 0116.138 21H7.862a2 2 0 01-1.995-1.858L5 7m5 4v6m4-6v6m1-10V4a1 1 0 00-1-1h-4a1 1 0 00-1 1v3M4 7h16"
                          />
                        </svg>
                        <span>{deleting ? 'Removing...' : 'Remove From Context'}</span>
                      </button>
                    )}
                  </div>
                  {isOutputRemoved ? (
                    <div class="p-3 rounded border border-warning/40 bg-warning/10">
                      <div class="flex items-start gap-2">
                        <svg
                          class="w-5 h-5 text-warning flex-shrink-0 mt-0.5"
                          fill="none"
                          viewBox="0 0 24 24"
                          stroke="currentColor"
                        >
                          <path
                            strokeLinecap="round"
                            strokeLinejoin="round"
                            strokeWidth={2}
                            d="M12 9v2m0 4h.01m-6.938 4h13.856c1.54 0 2.502-1.667 1.732-3L13.732 4c-.77-1.333-2.694-1.333-3.464 0L3.34 16c-.77 1.333.192 3 1.732 3z"
                          />
                        </svg>
                        <div class="flex-1">
                          <div class="text-sm font-medium text-warning-soft mb-1">
                            Output Removed from Agent Context
                          </div>
                          <div class="text-xs text-warning-soft">
                            This tool output has been removed from the Claude Agent SDK session file
                            to save context window space. What you see here is stored in the
                            database for reference only and will not be sent to the agent in future
                            requests.
                          </div>
                        </div>
                      </div>
                    </div>
                  ) : (
                    <pre
                      class={cn(
                        'text-xs p-3 rounded overflow-x-auto border',
                        isError
                          ? 'bg-danger/10 border-danger/40 text-danger-soft'
                          : 'bg-surface-raised border-line text-fg'
                      )}
                    >
                      {getOutputDisplayText(output)}
                    </pre>
                  )}
                </div>
              )}
            </>
          )}
        </div>
      )}

      <ConfirmModal
        isOpen={showConfirmModal}
        onClose={() => setShowConfirmModal(false)}
        onConfirm={handleConfirmDelete}
        title="Remove Tool Output From Context"
        message="Are you sure you want to remove this tool output from context? It will be replaced with a placeholder message to save context window space."
        confirmText="Remove From Context"
        cancelText="Cancel"
        confirmButtonVariant="danger"
        isLoading={deleting}
      />
      {isRunning && <div class="running-shimmer" aria-hidden="true" />}
    </div>
  );

  return card;
}
