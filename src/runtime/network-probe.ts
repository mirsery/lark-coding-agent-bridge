import { execFile } from 'node:child_process';

/** The API host each provider's CLI talks to, for checking the network is back. */
const PROVIDER_API: Record<string, { url: string; baseUrlEnv?: string }> = {
  anthropic: { url: 'https://api.anthropic.com', baseUrlEnv: 'ANTHROPIC_BASE_URL' },
  openai: { url: 'https://api.openai.com', baseUrlEnv: 'OPENAI_BASE_URL' },
  google: { url: 'https://generativelanguage.googleapis.com' },
};

/** The URL to probe for `provider`, or undefined when we don't know its API. */
export function probeUrlFor(provider: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
  const api = PROVIDER_API[provider];
  if (!api) return undefined;
  const override = api.baseUrlEnv ? env[api.baseUrlEnv]?.trim() : undefined;
  return override || api.url;
}

export type ProbeRunner = (url: string, timeoutMs: number) => Promise<boolean>;

/**
 * Whether `url` answers at all: any HTTP status counts (a 404 still means the
 * host is reachable). Uses curl, which honours HTTPS_PROXY / NO_PROXY the
 * same way the agent CLIs do, so the probe takes the agent's route.
 */
export const curlProbe: ProbeRunner = (url, timeoutMs) =>
  new Promise((resolve) => {
    const seconds = String(Math.max(1, Math.ceil(timeoutMs / 1000)));
    execFile(
      'curl',
      ['-sS', '-o', '/dev/null', '-I', '--max-time', seconds, '-w', '%{http_code}', url],
      { timeout: timeoutMs + 2_000 },
      (err, stdout) => resolve(!err && /^[1-5]\d\d$/.test(String(stdout).trim())),
    );
  });

/**
 * Whether the agent's API can be reached again. An unknown provider counts as
 * reachable: the resume then simply tries, bounded by its attempt limit.
 */
export async function isAgentApiReachable(
  provider: string,
  opts: { run?: ProbeRunner; timeoutMs?: number; env?: NodeJS.ProcessEnv } = {},
): Promise<boolean> {
  const url = probeUrlFor(provider, opts.env);
  if (!url) return true;
  return (opts.run ?? curlProbe)(url, opts.timeoutMs ?? 10_000);
}
