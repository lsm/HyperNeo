import { spawnProcess } from '@hyperneo/daemon/lib/runtime-spawn';

function browserCommand(platform: NodeJS.Platform, env: NodeJS.ProcessEnv): string[] | null {
  if (env.SSH_CONNECTION || env.SSH_TTY) return null;
  if (platform === 'darwin') return ['open'];
  if (platform === 'win32') return ['rundll32.exe', 'url.dll,FileProtocolHandler'];
  if (env.DISPLAY || env.WAYLAND_DISPLAY) return ['xdg-open'];
  return null;
}

export async function showSetupLink(url: string, print: boolean, env: NodeJS.ProcessEnv) {
  const opener = print ? null : browserCommand(process.platform, env);
  if (opener) {
    try {
      const child = spawnProcess([...opener, url], { stdout: 'ignore', stderr: 'ignore' });
      if ((await child.exited) === 0) return;
    } catch {}
  }
  console.log(url);
}
