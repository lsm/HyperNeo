import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { CopilotClient, RuntimeConnection } from '@github/copilot-sdk';
import {
  CopilotClient as ProtocolFourClient,
  RuntimeConnection as ProtocolFourConnection,
} from '@microsoft/copilot-sdk';

const execute = promisify(execFile);
export const COPILOT_CLI_VERSION = '1.0.112';
const protocolFour = '1.0.114';
const commonArgs = ['--no-custom-instructions'];

export async function copilotCliVersion(
  path: string,
  env: NodeJS.ProcessEnv,
  overallTimeoutMs: number
) {
  let stdout: string;
  try {
    ({ stdout } = await execute(path, ['--no-auto-update', '--version'], {
      env,
      timeout: Math.max(1, Math.min(2_000, Math.floor(overallTimeoutMs / 4))),
      maxBuffer: 16384,
    }));
  } catch (error) {
    if (
      error instanceof Error &&
      'stderr' in error &&
      typeof error.stderr === 'string' &&
      /^copilot-runtime:\s+unsupported argument\s+['"]?--version['"]?\.?\s*$/m.test(error.stderr)
    )
      return undefined;
    throw new Error('Could not read Copilot CLI runtime version.', { cause: error });
  }
  const version = stdout.match(/\b\d+\.\d+\.\d+(?:-[-\w.]+)?\b/)?.[0];
  if (!version)
    throw new Error('Could not read Copilot CLI runtime version from --version output.');
  if (version !== COPILOT_CLI_VERSION && version !== protocolFour)
    throw new Error(
      `Unsupported Copilot CLI runtime version ${version}. Supported versions are ${COPILOT_CLI_VERSION} and ${protocolFour}.`
    );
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
