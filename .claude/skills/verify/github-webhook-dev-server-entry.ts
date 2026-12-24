import { getConfig } from '../../../packages/daemon/src/config.ts';
import { startDevServer } from '../../../packages/cli/src/dev-server.ts';

await startDevServer(getConfig());
