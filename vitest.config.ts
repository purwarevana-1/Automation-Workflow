import { defineConfig } from 'vitest/config';
import path from 'node:path';

const pkgSrc = (name: string) =>
  path.resolve(__dirname, `packages/${name}/src/index.ts`);

export default defineConfig({
  resolve: {
    alias: {
      '@ai-workforce/shared': pkgSrc('shared'),
      '@ai-workforce/audit-log': pkgSrc('audit-log'),
      '@ai-workforce/ai-provider': pkgSrc('ai-provider'),
      '@ai-workforce/agent-registry': pkgSrc('agent-registry'),
      '@ai-workforce/permission-system': pkgSrc('permission-system'),
      '@ai-workforce/tool-registry': pkgSrc('tool-registry'),
      '@ai-workforce/memory-system': pkgSrc('memory-system'),
      '@ai-workforce/task-manager': pkgSrc('task-manager'),
      '@ai-workforce/execution-engine': pkgSrc('execution-engine'),
      '@ai-workforce/review-system': pkgSrc('review-system'),
      '@ai-workforce/orchestrator': pkgSrc('orchestrator'),
    },
  },
  test: {
    environment: 'node',
    include: ['tests/**/*.test.ts'],
    testTimeout: 15000,
  },
});
