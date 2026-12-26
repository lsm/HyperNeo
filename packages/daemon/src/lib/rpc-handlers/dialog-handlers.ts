import type { MessageHub } from '@hyperneo/shared';
import { Logger } from '../logger.ts';
import { spawnProcess, type SpawnFn } from '../runtime-spawn/index.ts';

const log = new Logger('dialog-handlers');
const FOLDER_PICKER_TIMEOUT_MS = 10 * 60 * 1000;

interface DialogPickFolderRequest {
  timeoutMs?: number;
}

function normalizePickerTimeout(timeoutMs: unknown): number {
  return typeof timeoutMs === 'number' && Number.isFinite(timeoutMs) && timeoutMs > 0
    ? timeoutMs
    : FOLDER_PICKER_TIMEOUT_MS;
}

const PICKER_PROMPT = 'Select a workspace folder';
const WINDOWS_PICKER = `
					Add-Type -AssemblyName System.Windows.Forms
					$dialog = New-Object System.Windows.Forms.FolderBrowserDialog
					$dialog.Description = "${PICKER_PROMPT}"
					$dialog.ShowNewFolderButton = $true
					if ($dialog.ShowDialog() -eq "OK") {
						$dialog.SelectedPath
					}
				`;
const FOLDER_PICKERS: Partial<Record<NodeJS.Platform, readonly (readonly [string, string[]])[]>> = {
  darwin: [['osascript', ['-e', `POSIX path of (choose folder with prompt "${PICKER_PROMPT}:")`]]],
  linux: [
    ['zenity', ['--file-selection', '--directory', `--title=${PICKER_PROMPT}`]],
    ['kdialog', ['--getexistingdirectory', '/', PICKER_PROMPT]],
  ],
  win32: [['powershell', ['-Command', WINDOWS_PICKER]]],
};

async function pickFolder(timeoutMs: number, spawnImpl: SpawnFn): Promise<string | null> {
  const platform = process.platform;

  try {
    const pickers = FOLDER_PICKERS[platform];
    if (!pickers) {
      log.warn(`Unsupported platform for folder picker: ${platform}`);
      return null;
    }
    for (const [cmd, args] of pickers) {
      if (platform === 'linux' && !(await commandExists(cmd, spawnImpl))) continue;
      const result = await runCommand(cmd, args, timeoutMs, spawnImpl);
      return result?.trim() || null;
    }
    log.warn('No dialog tool available on Linux (zenity or kdialog required)');
    return null;
  } catch (err) {
    log.error('Failed to open folder picker:', err);
    return null;
  }
}

async function runCommand(
  cmd: string,
  args: string[],
  timeoutMs: number | undefined,
  spawnImpl: SpawnFn
): Promise<string | null> {
  const proc = spawnImpl([cmd, ...args], {
    stdout: 'pipe',
    stderr: 'pipe',
  });

  const stdoutChunks: Uint8Array[] = [];
  const stderrChunks: Uint8Array[] = [];

  const readInto = async (stream: ReadableStream<Uint8Array> | null, chunks: Uint8Array[]) => {
    if (!stream) return;
    const reader = stream.getReader();
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) chunks.push(value);
    }
  };

  const completion = Promise.all([
    readInto(proc.stdout, stdoutChunks),
    readInto(proc.stderr, stderrChunks),
    proc.exited,
  ])
    .then(([, , exitCode]) => ({ status: 'exited' as const, exitCode }))
    .catch((error) => ({ status: 'error' as const, error }));

  let timeoutId: ReturnType<typeof setTimeout> | undefined;
  const timeout =
    timeoutMs !== undefined
      ? new Promise<{ status: 'timeout' }>((resolve) => {
          timeoutId = setTimeout(() => resolve({ status: 'timeout' }), timeoutMs);
        })
      : null;

  const outcome = timeout ? await Promise.race([completion, timeout]) : await completion;
  if (timeoutId !== undefined) clearTimeout(timeoutId);

  if (outcome.status === 'timeout') {
    log.warn(`Command '${cmd}' timed out after ${timeoutMs}ms; closing folder picker`);
    try {
      proc.kill();
      await proc.exited.catch(() => {});
    } catch (error) {
      log.debug(`Failed to kill timed-out command '${cmd}':`, error);
    }
    return null;
  }

  if (outcome.status === 'error') {
    log.debug(`Command '${cmd}' failed:`, outcome.error);
    return null;
  }

  const { exitCode } = outcome;

  const text = (chunks: Uint8Array[]) => new TextDecoder().decode(Buffer.concat(chunks));
  if (exitCode === 0) return text(stdoutChunks);
  log.debug(`Command '${cmd}' exited with code ${exitCode}: ${text(stderrChunks)}`);
  return null;
}

async function commandExists(cmd: string, spawnImpl: SpawnFn): Promise<boolean> {
  try {
    const result = await runCommand('which', [cmd], undefined, spawnImpl);
    return result !== null && result.trim().length > 0;
  } catch {
    return false;
  }
}

export function setupDialogHandlers(
  messageHub: MessageHub,
  spawnImpl: SpawnFn = spawnProcess
): void {
  messageHub.onRequest('dialog.pickFolder', async (data: DialogPickFolderRequest | undefined) => {
    const path = await pickFolder(normalizePickerTimeout(data?.timeoutMs), spawnImpl);
    return { path };
  });
}
