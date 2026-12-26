#!/usr/bin/env bun
import { isSessionCommand } from './src/session-cli-commands.ts';

if (isSessionCommand(process.argv[2])) {
  const { runSessionCommand } = await import('./src/session-cli.ts');
  const code = await runSessionCommand(process.argv.slice(2));
  if (process.argv[2] === 'desktop-mcp') process.exitCode = code;
  else process.exit(code);
} else {
  const [{ getConfig }, { loadExtensionSettings }, { parseArgs, getHelpText }] = await Promise.all([
    import('@hyperneo/daemon/config'),
    import('@hyperneo/daemon/lib/space-module-loader'),
    import('./src/cli-utils.ts'),
  ]);
  const { options: cliOptions, error } = parseArgs(process.argv.slice(2));

  if (error) {
    console.error(`Error: ${error}`);
    if (!cliOptions.help) {
      process.exit(1);
    }
  }

  if (cliOptions.version) {
    const pkg = await import('./package.json');
    console.log(pkg.version);
    process.exit(0);
  }

  if (cliOptions.help) {
    console.log(getHelpText());
    process.exit(0);
  }

  const nodeEnv = process.env.NODE_ENV || 'development';
  const isDev = nodeEnv === 'development';
  const isTest = nodeEnv === 'test';

  await loadExtensionSettings();
  const config = getConfig(cliOptions);

  const serverMode = isDev ? 'Development' : isTest ? 'Test' : 'Production';
  console.log(`\n🚀 HyperNeo ${serverMode} Server`);
  console.log(`   Mode: ${config.nodeEnv}`);
  console.log(`   Model: ${config.defaultModel}`);
  console.log(`   Database: ${config.dbPath}\n`);

  if (isDev) {
    const { startDevServer } = await import('./src/dev-server.ts');
    await startDevServer(config);
  } else {
    const { startProdServer } = await import('./src/prod-server.ts');
    await startProdServer(config);
  }
}
