import { isSessionCommand } from './src/session-cli-commands.ts';

if (process.argv[2] === '--hyperneo-embedding-process') {
  await import('@hyperneo/daemon/embedding-process');
} else if (process.argv[2] === '--hyperneo-relay-handshake-check') {
  const { runRelayHandshakeCheck } = await import(
    '@hyperneo/daemon/lib/relay/relay-handshake-check'
  );
  await runRelayHandshakeCheck();
  console.log('PASS: Relay handshake completed');
  process.exit(0);
} else if (process.argv[2] === '--hyperneo-sdk-runtime-check') {
  const { runSdkRuntimeCheck } = await import('@hyperneo/daemon/lib/agent/sdk-runtime-check');
  await runSdkRuntimeCheck();
  process.exit(0);
} else if (isSessionCommand(process.argv[2])) {
  const { runSessionCommand } = await import('./src/session-cli.ts');
  const code = await runSessionCommand(process.argv.slice(2));
  if (process.argv[2] === 'desktop-mcp') process.exitCode = code;
  else process.exit(code);
} else {
  const [
    { getConfig },
    { loadExtensionSettings },
    { parseArgs, getHelpText },
    { startProdServer },
    { version },
  ] = await Promise.all([
    import('@hyperneo/daemon/config'),
    import('@hyperneo/daemon/lib/space-module-loader'),
    import('./src/cli-utils.ts'),
    import('./src/prod-server-embedded.ts'),
    import('./package.json'),
  ]);

  const { installProcessFatalLogging } = await import('@hyperneo/daemon/lib/process-fatal-logger');
  installProcessFatalLogging();

  const { options: cliOptions, error } = parseArgs(process.argv.slice(2));

  if (error) {
    console.error(`Error: ${error}`);
    if (!cliOptions.help) {
      process.exit(1);
    }
  }

  if (cliOptions.version) {
    console.log(version);
    process.exit(0);
  }

  if (cliOptions.help) {
    console.log(getHelpText());
    process.exit(0);
  }

  const environment = process.env;
  if (environment.NODE_ENV !== 'test') environment.NODE_ENV = 'production';

  await loadExtensionSettings();
  const config = getConfig(cliOptions);

  console.log(`\n🚀 HyperNeo Production Server`);
  console.log(`   Database: ${config.dbPath}\n`);

  try {
    await startProdServer(config);
  } catch (error) {
    console.error('[Fatal] Server startup failed:', error);
    process.exit(1);
  }
}
