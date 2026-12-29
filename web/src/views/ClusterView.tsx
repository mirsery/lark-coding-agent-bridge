import { useCallback, useEffect, useState } from "react";
import type { ClusterInfo, ClusterItem } from "@/lib/types";
import { cn } from "@/lib/utils";
import { Card, CardContent } from "@/components/ui/card";
import { ago, Bar, elapsed, ITEM_STATE, PhaseBadge, PrCell, progress, WorkersSection } from "./CodingView";

/** The host contacts every machine at least once a minute; longer than this means it is off or cannot reach us. */
const HOST_LATE_MS = 3 * 60_000;

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(path, init);
  const data = (await res.json().catch(() => ({}))) as { error?: string };
  if (!res.ok) throw new Error(data.error ?? `HTTP ${res.status}`);
  return data as T;
}

const gb = (n: number) => `${(n / 2 ** 30).toFixed(0)}G`;

function Item({ item }: { item: ClusterItem }) {
  return (
    <span className={cn("inline-flex max-w-full items-center gap-1 truncate rounded-md px-2 py-0.5 text-xs font-medium", ITEM_STATE[item.state].tone)}>
      {item.state === "waiting" ? "等确认" : ITEM_STATE[item.state].label} · <span className="font-mono">{item.id}</span> {item.title}
    </span>
  );
}

/** Pure page body, so tests can render any state without a server. */
export function ClusterPage({ info, now, reload }: { info: ClusterInfo; now: number; reload: () => Promise<void> }) {
  const { self, board } = info;
  if (!self || !board) return <p className="py-16 text-center text-sm text-muted-foreground">主机还没把状态传过来，稍等一会儿会自动刷新</p>;
  const hostAt = self.hostAt * 1000;
  const late = now - hostAt > HOST_LATE_MS;
  const unconfirmed = Boolean(info.request && info.request.id !== self.ack);
  // The switch is as fresh as the last contact, the board can be a few minutes older.
  const workers = board.workers.map((w) => {
    const { pausedAt: _at, pausedUntil: _until, ...rest } = w;
    const mine = w.name === self.name;
    const seen = mine
      ? { ...rest, online: true, busy: self.busy, accepting: unconfirmed ? info.request!.accepting : self.accepting, ...(self.pausedUntil ? { pausedUntil: self.pausedUntil * 1000 } : {}) }
      : w;
    return late && !mine ? { ...seen, online: null } : seen;
  });
  const { host } = board;
  const running = board.queue.filter((q) => q.state === "running").length;
  const load = [`负载 ${host.load.toFixed(1)}/${host.cores} 核`, host.cpuPercent !== undefined ? `CPU ${host.cpuPercent.toFixed(0)}%` : "",
    host.memoryUsed !== undefined && host.memoryTotal ? `内存 ${gb(host.memoryUsed)}/${gb(host.memoryTotal)}` : ""].filter(Boolean).join(" · ");
  return (
    <div className="space-y-5">
      <header className="flex flex-wrap items-baseline justify-between gap-2">
        <h1 className="text-xl font-semibold tracking-tight">编译集群</h1>
        <p className="text-xs text-muted-foreground">这台是 {self.name} · 主机 {host.name} {ago(hostAt, now)}联系过 · 任务状态 {ago(board.observedAt, now)}更新</p>
      </header>
      {late && <p role="alert" className="rounded-lg border border-amber-500/50 bg-amber-500/10 px-3 py-2 text-sm">主机 {elapsed(now - hostAt)}没更新，下面是最后一次的状态。主机可能关机、断网，或 bridge 没在运行。</p>}
      <p className="text-sm text-muted-foreground">主机 {host.name}：{load}</p>
      <WorkersSection workers={workers} queue={board.queue} error={board.workersError} now={now} reload={reload}
        self={{ name: self.name, host: host.name, unconfirmed }}
        onSwitch={(_name, accepting) => request("/api/accepting", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ accepting }) })} />
      <section aria-label="构建队列" className="space-y-2">
        <h3 className="text-sm font-medium">构建 <span className="text-xs font-normal text-muted-foreground">{running} 个在跑，{board.queue.length - running} 个排队</span></h3>
        <Card><CardContent className="space-y-1.5 p-3 text-xs">
          {board.queue.map((q, i) => (
            <div key={i} className="flex items-center gap-2">
              <span className={cn("w-24 shrink-0", q.state === "running" ? "text-sky-600 dark:text-sky-400" : "text-amber-600 dark:text-amber-400")}>{q.state === "running" ? "▶ 在跑" : q.sameTask ? "◌ 等同任务" : `◌ 排队第 ${q.position ?? "?"} 位`}</span>
              <span className="min-w-0 flex-1 truncate font-medium">{q.name}</span>
              {q.worker && <span className="rounded border px-1 text-muted-foreground">{q.worker === "local" ? `主机 ${host.name}` : q.worker}</span>}
              {q.state === "running" && q.startedAt && <span className="w-24 shrink-0 text-right text-muted-foreground">{elapsed(now - q.startedAt)}</span>}
            </div>
          ))}
          {!board.queue.length && <p className="text-muted-foreground">没有构建在跑</p>}
        </CardContent></Card>
      </section>
      <section aria-label="编码任务" className="space-y-2">
        <h3 className="text-sm font-medium">编码任务 <span className="text-xs font-normal text-muted-foreground">{board.tasks.length} 个</span></h3>
        <Card className="overflow-hidden">
          {board.tasks.map((t) => (
            <div key={t.key} className="flex flex-wrap items-center gap-x-3 gap-y-1 border-b border-border px-4 py-2.5 text-sm last:border-b-0">
              <span className="w-36 shrink-0 truncate font-mono text-[13px] font-semibold" title={t.key}>{t.key.split("/").pop()}</span>
              <span className="w-24 shrink-0 truncate text-xs text-muted-foreground" title={t.repo}>{t.repo}</span>
              <span className="min-w-40 flex-1 truncate" title={t.title}>{t.title}</span>
              <span className="flex flex-wrap gap-x-3 text-xs">{t.prs.map((pr) => <PrCell key={pr.number} pr={pr} />)}</span>
              <PhaseBadge phase={t.phase} />
              <span className="w-20 shrink-0 text-right text-xs text-muted-foreground">{ago(t.activityAt, now)}</span>
            </div>
          ))}
          {!board.tasks.length && <p className="px-4 py-6 text-center text-sm text-muted-foreground">没有进行中的编码任务</p>}
        </Card>
      </section>
      {board.projects.length > 0 && (
        <section aria-label="项目进度" className="space-y-2">
          <h3 className="text-sm font-medium">项目进度</h3>
          <div className="grid gap-3 lg:grid-cols-2">
            {board.projects.map((p) => (
              <Card key={p.id}><CardContent className="space-y-2 p-4">
                <p className="truncate font-semibold">{p.title}</p>
                <p className="text-xs text-muted-foreground">{p.due ? `截止 ${p.due}` : "未设截止日期"}{p.overdue > 0 && <span className="ml-2 font-medium text-red-600 dark:text-red-400">逾期 {p.overdue} 项</span>}</p>
                <div className="flex items-center gap-3"><Bar percent={p.totals.percent} className="flex-1" /><span className="shrink-0 text-xs tabular-nums">{progress(p.totals)}</span></div>
                <div className="flex flex-wrap gap-1.5">
                  {p.current.map((i) => <Item key={i.id} item={i} />)}
                  {p.next && <span className="max-w-full truncate text-xs text-muted-foreground">下一项 · <span className="font-mono">{p.next.id}</span> {p.next.title}</span>}
                </div>
              </CardContent></Card>
            ))}
          </div>
        </section>
      )}
    </div>
  );
}

/** The page a build machine serves on its own localhost: read-only except for its own 接单 switch (BOARD-06). */
export function ClusterView() {
  const [info, setInfo] = useState<ClusterInfo | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const load = useCallback(async () => {
    try { setInfo(await request<ClusterInfo>("/api/cluster")); setError(null); }
    catch (e) { setError(String((e as Error).message ?? e)); }
  }, []);
  useEffect(() => {
    void load();
    const poll = setInterval(load, 5000);
    const tick = setInterval(() => setNow(Date.now()), 1000);
    return () => { clearInterval(poll); clearInterval(tick); };
  }, [load]);
  return (
    <main className="mx-auto max-w-6xl px-5 py-6">
      {error && <p role="alert" className="mb-3 text-sm text-destructive">这台机器上的网页服务连不上：{error}</p>}
      {info ? <ClusterPage info={info} now={now} reload={load} /> : !error && <p className="py-16 text-center text-sm text-muted-foreground">加载中…</p>}
    </main>
  );
}
