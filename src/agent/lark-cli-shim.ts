import { existsSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { bridgeRoot } from '../policy/owner-guard';

/**
 * The directory holding the `lark-cli` shim (`bin/lark-cli-shim/`, IM-04).
 * Agent runs get it first on PATH, so their message sends carry an
 * idempotency key and a re-run send is not posted twice.
 */
export function larkCliShimDir(root: string = bridgeRoot()): string {
  return join(root, 'bin', 'lark-cli-shim');
}

/**
 * `env` with the shim directory first on PATH. Applied to the final, merged
 * env of an agent process so a PATH from `codex.env` or the host keeps its
 * order behind the shim. Leaves `env` alone when the shim is missing (a
 * stripped install) or already first.
 */
export function withLarkCliShim(
  env: NodeJS.ProcessEnv,
  shimDir: string = larkCliShimDir(),
  nodeBinary: string = process.execPath,
): NodeJS.ProcessEnv {
  if (!existsSync(join(shimDir, 'lark-cli'))) return env;
  const key = Object.keys(env).find((k) => k.toUpperCase() === 'PATH') ?? 'PATH';
  const entries = (env[key] ?? '').split(delimiter).filter((dir) => dir && dir !== shimDir);
  return {
    ...env,
    [key]: [shimDir, ...entries].join(delimiter),
    // The shim runs on the bridge's node: a sandboxed guest run's PATH
    // (`broker-bin:/usr/bin:/bin`) has none.
    LARK_CHANNEL_NODE: nodeBinary,
  };
}
