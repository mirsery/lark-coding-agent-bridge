import { mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { BrainTools, mergeBrokerTools, parseBrainTools } from '../../../src/runtime/brain-tools';

const cc = { profile: 'claude', appId: 'cli_cc', botName: 'CC' };
const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe('brain tools.yaml', () => {
  it('takes entries as declared, keeps runOn to this bot and anchors repo scripts at the repo root', () => {
    const text = `tools:
  - name: efk-query
    command: ~/workspace/skills/efk-query.sh
    interpreter: bash
    secretFiles: [~/workspace/.secrets/efk.env]
    timeoutSec: 600
  - name: ledger
    command: bin/write-ledger
    adminOnly: true
    runOn: [CC, Poki]
  - name: poki-only
    command: /usr/local/bin/x
    runOn: codex
`;
    const result = parseBrainTools(text, cc, '/brain');
    expect(result.errors).toEqual([]);
    expect(result.otherBots).toBe(1);
    expect(result.tools).toEqual([
      {
        name: 'efk-query',
        command: '~/workspace/skills/efk-query.sh',
        interpreter: 'bash',
        secretFiles: ['~/workspace/.secrets/efk.env'],
        timeoutSec: 600,
      },
      { name: 'ledger', command: '/brain/bin/write-ledger', adminOnly: true },
    ]);
  });

  it('skips broken entries with a reason and keeps the rest', () => {
    const text = `tools:
  - name: "bad name"
    command: x
  - name: nocmd
  - name: ok
    command: /bin/echo
  - name: ok
    command: /bin/true
  - name: badrun
    command: /bin/echo
    runOn: 3
`;
    const result = parseBrainTools(text, cc, '/brain');
    expect(result.tools.map((t) => t.name)).toEqual(['ok']);
    expect(result.errors).toHaveLength(4);
    expect(result.errors[2]).toContain('重复');
    expect(result.errors[3]).toContain('runOn');
    expect(parseBrainTools('tools: [', cc, '/b').errors[0]).toContain('YAML');
    expect(parseBrainTools('', cc, '/b')).toEqual({ tools: [], errors: [], otherBots: 0 });
  });

  it('lets a brain tool replace the profile tool of the same name', () => {
    const merged = mergeBrokerTools(
      [
        { name: 'lark-cli', command: '/old/lark-cli' },
        { name: 'local-only', command: '/x' },
      ],
      [{ name: 'lark-cli', command: '/new/lark-cli', deniedArgs: ['^auth$'] }],
    );
    expect(merged).toEqual([
      { name: 'local-only', command: '/x' },
      { name: 'lark-cli', command: '/new/lark-cli', deniedArgs: ['^auth$'] },
    ]);
  });

  it('re-reads the file only when it changed, and has nothing without one', () => {
    const root = mkdtempSync(join(tmpdir(), 'brain-tools-'));
    dirs.push(root);
    const tools = new BrainTools(root, () => cc);
    expect(tools.current()).toEqual([]);
    const file = join(root, 'tools.yaml');
    writeFileSync(file, 'tools:\n  - name: a\n    command: /bin/a\n');
    expect(tools.current().map((t) => t.name)).toEqual(['a']);
    expect(tools.current()).toBe(tools.current());
    writeFileSync(file, 'tools:\n  - name: a\n    command: /bin/a\n  - name: b\n    command: /bin/b\n');
    utimesSync(file, new Date(), new Date(Date.now() + 5000));
    expect(tools.current().map((t) => t.name)).toEqual(['a', 'b']);
    rmSync(file);
    expect(tools.current()).toEqual([]);
  });
});
