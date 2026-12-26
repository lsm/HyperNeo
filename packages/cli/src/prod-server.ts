import { getDataDir } from '@hyperneo/daemon/lib/data-dir';
import { secureDataRoot } from '@hyperneo/daemon/lib/data-root-private';
import { Hono } from 'hono';
import { serveStatic } from '@hono/bun';
import { createDaemonApp } from '@hyperneo/daemon/app';
import type { Config } from '@hyperneo/daemon/config';
import { warmupSDKCliBinary } from '@hyperneo/daemon/lib/agent/sdk-cli-resolver';
import { resolve } from 'path';
import { createLogger, emitStructuredLogEvent } from '@hyperneo/shared';
import { resolveNeoEntry } from '@hyperneo/shared/web-entry';
import {
  createCorsPreflightResponse,
  isWebSocketPath,
  createJsonErrorResponse,
  shouldHaveImmutableCache,
  isHtmlFile,
  printServerUrls,
} from './cli-utils.ts';

const log = createLogger('hyperneo:cli:prod-server');

export async function startProdServer(config: Config) {
  log.info('🚀 Starting production server...');
  secureDataRoot(getDataDir(), { log: (line) => log.info(line) });

  let isShuttingDown = false;
  let daemonContext: Awaited<ReturnType<typeof createDaemonApp>> | null = null;
  let server: ReturnType<typeof Bun.serve> | null = null;
  let sdkWarmupTimer: ReturnType<typeof setTimeout> | undefined;

  const shutdown = async (signal: string) => {
    if (isShuttingDown) {
      log.warn('Forcing exit...');
      process.exit(1);
    }
    isShuttingDown = true;

    daemonContext?.armShutdownFuse();

    if (typeof sdkWarmupTimer !== 'undefined') clearTimeout(sdkWarmupTimer);

    log.info(
      `\n👋 Received ${signal}, shutting down gracefully... (Press Ctrl+C again to force exit)`
    );

    try {
      if (server) {
        log.info('🛑 Stopping server...');
        server.stop();
      }

      if (daemonContext) {
        log.info('🛑 Cleaning up daemon...');
        await Promise.race([
          daemonContext.cleanup(),
          new Promise<void>((resolve) => {
            setTimeout(() => {
              log.warn('⚠️  Daemon cleanup timed out after 5s, continuing...');
              resolve();
            }, 5000);
          }),
        ]);
      }

      log.info('✨ Shutdown complete');
      process.exit(0);
    } catch (error) {
      log.error('❌ Error during shutdown:', error);
      process.exit(1);
    }
  };

  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));

  let flushStructuredLogs: () => Promise<void> = () => Promise.resolve();
  try {
    daemonContext = await createDaemonApp({
      config,
      verbose: true,
      standalone: false,
      onStructuredLogSinkReady: (flush) => {
        flushStructuredLogs = flush;
      },
    });
  } catch (error) {
    emitStructuredLogEvent({
      level: 'fatal',
      args: ['[cli] Daemon startup failed:', error],
      source: 'process',
      module: 'cli:prod-server',
      metadata: { processEvent: 'startup' },
    });
    await Promise.race([
      flushStructuredLogs(),
      new Promise<void>((resolve) => setTimeout(resolve, 1000)),
    ]).catch(() => {});
    throw error;
  }

  daemonContext.server.stop();

  const distPath = resolve(import.meta.dir, '../../web/dist');
  log.info(`📦 Serving static files from: ${distPath}`);

  const { createWebSocketHandlers } = await import('@hyperneo/daemon/routes/setup-websocket');
  const wsHandlers = createWebSocketHandlers(daemonContext.transport, daemonContext.sessionManager);

  const app = new Hono();

  app.use('*', async (c, next) => {
    const entry = resolveNeoEntry(new URL(c.req.url));
    if (entry?.kind === 'redirect') {
      c.header('Cache-Control', 'no-cache');
      return c.redirect(entry.location, 308);
    }
    if (entry?.kind === 'entry') {
      const file = Bun.file(resolve(distPath, `.${entry.path}`));
      if (await file.exists()) {
        const html = await file.text();
        return c.html(html, { headers: { 'Cache-Control': 'no-cache' } });
      }
    }
    await next();
  });

  app.use(
    '/*',
    serveStatic({
      root: distPath,
      precompressed: true,
      onFound: (path, c) => {
        if (shouldHaveImmutableCache(path)) {
          c.header('Cache-Control', 'public, max-age=31536000, immutable');
        } else if (isHtmlFile(path)) {
          c.header('Cache-Control', 'no-cache');
        }
      },
    })
  );

  app.get('*', async (c) => {
    const html = await Bun.file(resolve(distPath, 'index.html')).text();
    return c.html(html, {
      headers: {
        'Cache-Control': 'no-cache',
      },
    });
  });

  server = Bun.serve({
    hostname: config.host,
    port: config.port,

    async fetch(req, server) {
      const url = new URL(req.url);
      const refused = await daemonContext.guardRequest(req);
      if (refused) return refused;

      if (req.method === 'OPTIONS') {
        return createCorsPreflightResponse();
      }

      if (url.pathname === '/pair' && req.method === 'POST') return daemonContext.handlePair(req);
      if (url.pathname === '/setup' && (req.method === 'POST' || req.method === 'HEAD'))
        return daemonContext.handleSetup(req);
      const joined = await daemonContext.handleJoin(req, server.requestIP(req)?.address ?? null);
      if (joined) return joined;
      const enrolled = await daemonContext.handleRelayEnroll(
        req,
        server.requestIP(req)?.address ?? null
      );
      if (enrolled) return enrolled;
      if (daemonContext.handlePair2 && url.pathname.startsWith('/pair2/'))
        return daemonContext.handlePair2(req, server.requestIP(req)?.address ?? null);
      const peer = daemonContext.handleNeoPeer(req, url.pathname);
      if (peer) return peer;
      const delivered = daemonContext.handleExtensionRoute(req);
      if (delivered) return delivered;

      if (isWebSocketPath(url.pathname)) {
        const device = await daemonContext.authenticateUpgrade(
          req,
          server.requestIP(req)?.address ?? null
        );
        if (!device)
          return new Response('Device pairing required', {
            status: 401,
            headers: { 'Cache-Control': 'no-store' },
          });
        if (req.headers.get('upgrade')?.toLowerCase() !== 'websocket')
          return new Response(null, { status: 204, headers: { 'Cache-Control': 'no-store' } });
        const upgraded = server.upgrade(req, {
          data: {
            connectionSessionId: 'global',
            device,
          },
        });

        if (upgraded) {
          return;
        }

        return new Response('WebSocket upgrade failed', { status: 500 });
      }

      const markdown = await daemonContext.handleAskMarkdown(
        req,
        server.requestIP(req)?.address ?? null
      );
      if (markdown) return markdown;
      const image = await daemonContext.handleMessageImage(
        req,
        server.requestIP(req)?.address ?? null
      );
      if (image) return image;
      const attachment = await daemonContext.handleAttachmentUpload(
        req,
        server.requestIP(req)?.address ?? null
      );
      if (attachment) return attachment;

      return app.fetch(req);
    },

    websocket: wsHandlers,

    error(error) {
      log.error('Server error:', error);
      return createJsonErrorResponse(error instanceof Error ? error.message : String(error));
    },
  });

  sdkWarmupTimer = setTimeout(warmupSDKCliBinary, 0);

  console.log(`\n✨ Production server running!`);
  printServerUrls(config.port, config.host);
  console.log(`\n📝 Press Ctrl+C to stop\n`);

  return { server, daemonContext };
}
