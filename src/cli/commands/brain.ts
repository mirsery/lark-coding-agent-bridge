import type { Command } from 'commander';
import { defaultBrainDir, inspectBrainTool, upgradeBrainTool } from '../../knowledge/brain-tool';

interface BrainOptions {
  brain: string;
}

function withBrain(cmd: Command): Command {
  return cmd.option('--brain <path>', 'brain repo to look at', defaultBrainDir());
}

/**
 * `lark-channel-bridge brain …`: the copy of the `brain` tool a brain repo
 * holds, against the one this bridge ships (KNOW-06). Owner-only inside a
 * bridge run, like every bridge command except `worklist`.
 */
export function registerBrain(program: Command): void {
  const brain = program.command('brain').description("Check or update a brain repo's copy of the brain tool");

  withBrain(brain.command('version').description('Print the shipped version and the version of the repo\'s copy')).action(
    async (opts: BrainOptions) => {
      const info = await inspectBrainTool(opts.brain);
      const copy = info.state === 'missing' ? '没有找到大脑仓库' : (info.version ?? '没有版本号');
      console.log(`bridge 自带：${info.shipped}\n大脑仓库（${opts.brain}）：${copy}`);
    },
  );

  withBrain(brain.command('check').description('Tell whether the copy is current, outdated or hand-edited (exit 1 unless current)'))
    .option('--json', 'print JSON')
    .action(async (opts: BrainOptions & { json?: boolean }) => {
      const info = await inspectBrainTool(opts.brain);
      console.log(opts.json ? JSON.stringify(info) : info.message);
      if (info.state !== 'current') process.exitCode = 1;
    });

  withBrain(brain.command('upgrade').description('Open a draft PR that updates the copy; the local clone is left alone'))
    .option('-n, --dry-run', 'only say what would change')
    .option('--force', 'overwrite hand edits to the copy')
    .action(async (opts: BrainOptions & { dryRun?: boolean; force?: boolean }) => {
      const res = await upgradeBrainTool(opts);
      if ('error' in res) {
        console.error(res.error);
        process.exitCode = 1;
        return;
      }
      console.log(res.message);
    });
}
