import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { brainEntryFile, parseBrainStamp, readBrainVersion } from '../../../src/agent/brain-version';
import { renderCard } from '../../../src/card/run-renderer';
import { initialState, reduce } from '../../../src/card/run-state';

const STAMP = '<!-- 由 brain install 生成，勿手改。改大脑仓库里的源文件后重跑 brain install。brain 2026.12.11-2 · f276342 -->\n\n## 身份\n';

describe('brain version stamp', () => {
  it('reads the version brain install wrote into the entry file', () => {
    expect(parseBrainStamp(STAMP)).toBe('2026.12.11-2');
  });

  it('ignores an entry file brain install did not write', () => {
    expect(parseBrainStamp('# my own CLAUDE.md\nbrain 1.0 · abc')).toBeUndefined();
    expect(parseBrainStamp('')).toBeUndefined();
  });

  it('finds the entry file each agent loads', () => {
    const env = { CLAUDE_CONFIG_DIR: '/c', CODEX_HOME: '/x' };
    expect(brainEntryFile({ agentKind: 'claude' }, env, '/home')).toBe('/c/CLAUDE.md');
    expect(brainEntryFile({ agentKind: 'claude' }, {}, '/home')).toBe('/home/.claude/CLAUDE.md');
    expect(brainEntryFile({ agentKind: 'codex' }, env, '/home')).toBe('/x/AGENTS.md');
    expect(brainEntryFile({ agentKind: 'codex', codex: { codexHome: '/p' } as never }, env, '/home')).toBe('/p/AGENTS.md');
    expect(brainEntryFile({ agentKind: 'agy' }, env, '/home')).toBeUndefined();
  });

  it('resolves to undefined when the entry file is missing', async () => {
    const home = mkdtempSync(join(tmpdir(), 'brain-'));
    expect(await readBrainVersion({ agentKind: 'claude' }, {}, home)).toBeUndefined();
    mkdirSync(join(home, '.claude'));
    writeFileSync(join(home, '.claude', 'CLAUDE.md'), STAMP);
    expect(await readBrainVersion({ agentKind: 'claude' }, {}, home)).toBe('2026.12.11-2');
  });
});

describe('run card byline brain version', () => {
  const finished = reduce(reduce(initialState, { type: 'text', delta: 'answer' }), {
    type: 'done',
    terminationReason: 'normal',
  });

  it('shows the brain version after the model', () => {
    const card = JSON.stringify(
      renderCard(finished, { meta: { title: 'CC', agent: 'claude', model: 'opus', brain: '2026.12.11-2' } }),
    );
    expect(card).toContain('Agent: claude | Model: opus | Brain: 2026.12.11-2');
  });

  it('leaves the byline unchanged without a brain', () => {
    const card = JSON.stringify(renderCard(finished, { meta: { title: 'CC', agent: 'claude' } }));
    expect(card).not.toContain('Brain:');
  });
});
