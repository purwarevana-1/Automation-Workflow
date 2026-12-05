import { createLogger } from '@ai-workforce/shared';
import { createWorkforceRuntime } from '@ai-workforce/orchestrator';
import { buildApiServer } from './app.js';

export { buildApiServer } from './app.js';

async function start(): Promise<void> {
  const logger = createLogger('api-server');
  const runtime = createWorkforceRuntime();
  const app = await buildApiServer(runtime);

  await app.listen({
    host: runtime.config.API_HOST,
    port: runtime.config.API_PORT,
  });

  logger.info(
    { host: runtime.config.API_HOST, port: runtime.config.API_PORT },
    'AI Workforce API Server listening',
  );

  const shutdown = async () => {
    await app.close();
    await runtime.shutdown();
    process.exit(0);
  };
  process.on('SIGINT', () => void shutdown());
  process.on('SIGTERM', () => void shutdown());
}

if (import.meta.url === `file://${process.argv[1]}` || process.argv[1]?.endsWith('main.ts') || process.argv[1]?.endsWith('main.js')) {
  void start();
}
