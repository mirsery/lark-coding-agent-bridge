import type { Command } from 'commander';
import { resolveAppPaths } from '../../config/app-paths';
import { WorklistStore } from '../../knowledge/worklist';
import {
  worklistAdd,
  worklistClear,
  worklistDone,
  worklistShow,
  worklistTarget,
  worklistUpdate,
} from '../../knowledge/worklist-command';
import { resolveSecretProfilePaths } from './secrets';

interface TargetOptions {
  chat?: string;
  profile?: string;
}

/** The chat's store, after checking this run may touch that chat (IM-05). */
async function target(opts: TargetOptions): Promise<{ store: WorklistStore; chatId: string }> {
  const { chatId, profile } = worklistTarget(opts, process.env);
  const appPaths = await resolveSecretProfilePaths({
    rootDir: resolveAppPaths().rootDir,
    ...(profile ? { profile } : {}),
  });
  return { store: WorklistStore.forProfile(appPaths.profileDir), chatId };
}

function withTarget(cmd: Command): Command {
  return cmd
    .option('--chat <chatId>', 'chat whose list to use (defaults to the current bridge run\'s chat)')
    .option('--profile <name>', 'bot profile (defaults to the current bridge run, else the active profile)');
}

/**
 * `lark-channel-bridge worklist …`: the per-chat 在办清单 the agent keeps
 * (IM-05). Inside a bridge run the chat and profile come from the run.
 */
export function registerWorklist(program: Command): void {
  const worklist = program
    .command('worklist')
    .description("Per-chat in-progress list (在办清单) injected into every turn of that chat");

  withTarget(worklist.command('show').description('Print the chat\'s list'))
    .option('--json', 'print JSON')
    .action(async (opts: TargetOptions & { json?: boolean }) => {
      const { store, chatId } = await target(opts);
      console.log(await worklistShow(store, chatId, { json: opts.json }));
    });

  withTarget(worklist.command('add <text...>').description(`Add one line: 事项 — 状态/下一步 (max 8 lines, 100 chars each)`))
    .option('--owner <name>', 'who asked for it')
    .action(async (text: string[], opts: TargetOptions & { owner?: string }) => {
      const { store, chatId } = await target(opts);
      console.log(await worklistAdd(store, chatId, text.join(' '), opts.owner));
    });

  withTarget(worklist.command('update <id> [text...]').description('Rewrite a line when its status changes'))
    .option('--owner <name>', 'who asked for it (empty clears it)')
    .action(async (id: string, text: string[], opts: TargetOptions & { owner?: string }) => {
      const { store, chatId } = await target(opts);
      console.log(await worklistUpdate(store, chatId, id, text.join(' ') || undefined, opts.owner));
    });

  withTarget(worklist.command('done <id>').description('Remove a line once it is delivered'))
    .action(async (id: string, opts: TargetOptions) => {
      const { store, chatId } = await target(opts);
      console.log(await worklistDone(store, chatId, id));
    });

  withTarget(worklist.command('clear').description('Empty the chat\'s list'))
    .action(async (opts: TargetOptions) => {
      const { store, chatId } = await target(opts);
      console.log(await worklistClear(store, chatId));
    });
}
