import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { CopilotClient, RuntimeConnection } from '@github/copilot-sdk';
import {
  CopilotClient as ProtocolFourClient,
  RuntimeConnection as ProtocolFourConnection,
} from '@microsoft/copilot-sdk';

const execute = promisify(execFile);
const protocolFour = '1.0.114';
const commonArgs = ['--no-custom-instructions'];

export async function copilotCliVersion(path: string, env: NodeJS.ProcessEnv, timeout: number) {
  let stdout: string;
  try {
    ({ stdout } = await execute(path, ['--no-auto-update', '--version'], {
      env,
      timeout,
      maxBuffer: 16384,
    }));
  } catch (error) {
    if (
      error instanceof Error &&
      'stderr' in error &&
      typeof error.stderr === 'string' &&
      error.stderr.trim() === "copilot-runtime: unsupported argument '--version'"
    )
      return undefined;
    throw new Error('Could not read Copilot CLI runtime version.', { cause: error });
  }
  const version = stdout.match(/\b\d+\.\d+\.\d+(?:-[-\w.]+)?\b/)?.[0];
  if (!version)
    throw new Error('Could not read Copilot CLI runtime version from --version output.');
  return version;
}

export function copilotRuntimeClient(
  version: string | undefined,
  path: string,
  env: Record<string, string>,
  baseDirectory: string,
  workingDirectory: string
) {
  return version === protocolFour
    ? new ProtocolFourClient({
        mode: 'empty',
        observability: { logLevel: 'error' },
        runtime: ProtocolFourConnection.forSpawnedStdio({
          path,
          args: ['--sync-session=off', ...commonArgs],
          env,
          baseDirectory,
          workingDirectory,
        }),
      })
    : new CopilotClient({
        mode: 'empty',
        logLevel: 'error',
        connection: RuntimeConnection.forStdio({
          path,
          args: ['--no-remote', '--no-remote-export', ...commonArgs],
          env,
        }),
        baseDirectory,
        workingDirectory,
      });
}
