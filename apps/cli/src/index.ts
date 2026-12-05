import readline from 'node:readline/promises';
import { stdin as input, stdout as output } from 'node:process';
import { createWorkforceRuntime } from '@ai-workforce/orchestrator';

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const command = args[0] ?? 'help';

  const rl = readline.createInterface({ input, output });
  const runtime = createWorkforceRuntime({
    cliApprovalCallback: async (req) => {
      const answer = await rl.question(
        `\n[CEO APPROVAL REQUIRED] (${req.riskLevel}) ${req.actionSummary}\nArgs: ${req.argumentsJson}\nApprove? (y/N): `,
      );
      return answer.trim().toLowerCase() === 'y';
    },
  });

  try {
    switch (command) {
      case 'agents': {
        const list = runtime.agentRegistry.list();
        console.table(
          list.map((a) => ({
            id: a.manifest.id,
            name: a.manifest.name,
            role: a.manifest.role,
            status: a.status,
            profile: a.manifest.modelPolicy.primaryProfile,
            tools: a.manifest.allowedTools.join(', '),
          })),
        );
        break;
      }

      case 'submit': {
        const singleIdx = args.indexOf('--agent');
        const singleAgentId = singleIdx >= 0 ? args[singleIdx + 1] : undefined;
        const promptParts = args.slice(1).filter((_, idx) => {
          if (singleIdx < 0) return true;
          return idx + 1 !== singleIdx && idx + 1 !== singleIdx + 1;
        });
        const directiveText = promptParts.join(' ').trim();
        if (!directiveText) {
          console.error('Usage: pnpm dev:cli submit [--agent ai-researcher] "<directive>"');
          process.exitCode = 1;
          break;
        }
        const res = await runtime.orchestrator.submitDirective({
          title: directiveText.slice(0, 80),
          description: directiveText,
          singleAgentId,
        });
        console.log('\n=== DIRECTIVE RESULT ===');
        console.log(`Directive ID: ${res.directiveId} | Status: ${res.status}`);
        console.log('Subtasks:');
        for (const sub of res.subtasks) {
          console.log(`- [${sub.status}] ${sub.title} (${sub.assignedAgentId})`);
        }
        if (res.executiveReport) {
          console.log('\n=== EXECUTIVE REPORT ===\n' + res.executiveReport);
        }
        break;
      }

      case 'tasks': {
        const tasks = await runtime.taskStore.listAll(30);
        console.table(
          tasks.map((t) => ({
            id: t.id,
            key: t.key,
            status: t.status,
            agent: t.assignedAgentId ?? '-',
            title: t.title.slice(0, 40),
          })),
        );
        break;
      }

      case 'audit': {
        const digest = await runtime.auditStore.getDigest();
        console.log('Audit Digest:', JSON.stringify(digest, null, 2));
        break;
      }

      default: {
        console.log(
          [
            'AI Workforce CEO CLI',
            'Commands:',
            '  agents                              List registered AI agents',
            '  submit "<directive>"                Run multi-agent directive',
            '  submit --agent <id> "<task>"        Run single-agent task',
            '  tasks                               List recent tasks',
            '  audit                               Show audit & cost digest',
          ].join('\n'),
        );
      }
    }
  } finally {
    rl.close();
    await runtime.shutdown();
  }
}

void main();
