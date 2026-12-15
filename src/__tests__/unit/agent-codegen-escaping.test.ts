import { describe, expect, it } from 'vitest';
import { generateAgentProject } from '@/lib/services/agents/agentCodegen';

const HOSTILE = 'Support bot\nconsole.log("x");//\u2028injected_marker()\r\n*/ more';

describe('agent code export: user-controlled text stays inside comments and string literals', () => {
  const config: any = {
    kind: 'agent',
    modelKey: 'm1 */ evil();/*',
    systemPrompt: 'be helpful',
    toolBindings: [
      { sourceType: 'tool', sourceKey: 'tool\nevil();//', toolNames: ['a\nb'] },
      { sourceType: 'mcp', sourceKey: 'srv\nevil();//', toolNames: [] },
    ],
  };

  it('never lets an agent name start a new line of code', () => {
    const project = generateAgentProject({ key: 'bot', name: HOSTILE, description: 'd' } as any, config, { target: 'cli' });
    for (const file of project.files) {
      if (!file.path.endsWith('.ts')) continue;
      for (const line of file.contents.split(/\r\n|\r|\n/)) {
        expect(line).not.toMatch(/^\s*console\.log\("x"\)/);
        expect(line).not.toMatch(/^\s*injected_marker\(\)/);
        expect(line).not.toMatch(/^\s*evil\(\);/);
      }
    }
  });

  it('keeps the source agent comment on a single line', () => {
    const project = generateAgentProject({ key: 'bot', name: HOSTILE, description: 'd' } as any, config, { target: 'cli' });
    const model = project.files.find((f) => f.path === 'src/model.ts');
    expect(model?.contents).toBeTruthy();
    const header = model!.contents.split('\n').find((l) => l.startsWith('// Source agent:'));
    expect(header).toContain('Support bot');
    expect(model!.contents).not.toContain('\u2028');
  });

  it('puts the base URL of the env template on one line', () => {
    const project = generateAgentProject({ key: 'bot', name: 'n' } as any, config, {
      target: 'cli',
      consoleBaseUrl: 'https://x.example\nEVIL=1',
    });
    const env = project.files.find((f) => f.path === '.env.example');
    expect(env?.contents.split('\n').some((l) => l === 'EVIL=1')).toBe(false);
  });
});
