export {};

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
} else {
  const [{ parseDaemonArgs, getDaemonHelpText }, { version }] = await Promise.all([
    import('./src/daemon-cli.ts'),
    import('./package.json'),
  ]);

  const { options, error } = parseDaemonArgs(process.argv.slice(2));

  if (error) {
    console.error(`Error: ${error}`);
    if (!options.help) {
      process.exit(1);
    }
  }

  if (options.version) {
    console.log(version);
    process.exit(0);
  }

  if (options.help) {
    console.log(getDaemonHelpText());
    process.exit(0);
  }

  if (options.dataDir) {
    process.env.HYPERNEO_DATA_DIR = options.dataDir;
  }

  const environment = process.env;
  if (environment.NODE_ENV !== 'test') environment.NODE_ENV = 'production';

  const [{ getConfig }, { loadExtensionSettings }, { installProcessFatalLogging }] =
    await Promise.all([
      import('@hyperneo/daemon/config'),
      import('@hyperneo/daemon/lib/space-module-loader'),
      import('@hyperneo/daemon/lib/process-fatal-logger'),
    ]);
  installProcessFatalLogging();

  const { dataDir: _dataDir, ...overrides } = options;
  await loadExtensionSettings();
  const config = getConfig(overrides);

  console.log(`\n🚀 HyperNeo Daemon`);
  console.log(`   Database: ${config.dbPath}\n`);

  try {
    const { startDaemonServer } = await import('./src/daemon-server.ts');
    await startDaemonServer(config);
  } catch (error) {
    console.error('[Fatal] Daemon startup failed:', error);
    process.exit(1);
  }
}
