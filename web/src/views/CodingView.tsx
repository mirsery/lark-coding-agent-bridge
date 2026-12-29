import { useCallback, useEffect, useMemo, useState } from "react";
import { Activity, ExternalLink, MessageSquare, Pencil, Plus, Trash2 } from "lucide-react";
import { apiGet, apiPost } from "@/lib/api";
import type { CodingBoardInfo, CodingJob, CodingPhase, CodingPr, CodingProject, CodingProjectItem, CodingTask, CodingWorker, CodingWorktree, MonitorInfo, PoolWorker, ProjectItemState, ProjectMode } from "@/lib/types";
import { cn } from "@/lib/utils";
import { Card, CardContent } from "@/components/ui/card";
import { Switch } from "@/components/ui/switch";
import { shownWorkers, useWorkerManager, type WorkerManager } from "./WorkerManage";

/** Sidebar selection sentinel for the coding board (profile names never contain ':'). */
export const CODING_VIEW = "::coding";

const PHASE_ORDER: CodingPhase[] = ["构建中", "构建排队", "门禁失败", "CI 失败", "编码中", "CI 中", "待合并", "等 review", "门禁通过"];

/** One tone per kind of state: running blue, queued amber, failing red, waiting on people violet, moving green. */
const PHASE_TONE: Record<CodingPhase, string> = {
  构建中: "bg-sky-500/15 text-sky-700 dark:text-sky-300",
  构建排队: "bg-amber-500/15 text-amber-700 dark:text-amber-300",
  门禁失败: "bg-red-500/15 text-red-700 dark:text-red-300",
  "CI 失败": "bg-red-500/15 text-red-700 dark:text-red-300",
  编码中: "bg-emerald-500/15 text-emerald-700 dark:text-emerald-300",
  "CI 中": "bg-sky-500/15 text-sky-700 dark:text-sky-300",
  待合并: "bg-emerald-500/15 text-emerald-700 dark:text-emerald-300",
  "等 review": "bg-violet-500/15 text-violet-700 dark:text-violet-300",
  门禁通过: "bg-emerald-500/15 text-emerald-700 dark:text-emerald-300",
  闲置: "bg-muted text-muted-foreground",
  已关闭: "bg-muted text-muted-foreground",
  已合并: "bg-muted text-muted-foreground",
};

const JOB_TONE: Record<CodingJob["state"], string> = {
  running: "bg-sky-500 animate-pulse",
  waiting: "border-2 border-dashed border-amber-500",
  passed: "bg-emerald-500",
  failed: "bg-red-500",
  interrupted: "bg-red-300",
};
const JOB_TEXT: Record<CodingJob["state"], string> = { running: "进行中", waiting: "排队", passed: "通过", failed: "失败", interrupted: "中断" };

const pad2 = (n: number) => String(n).padStart(2, "0");
export function clock(ts: number, now: number): string {
  const d = new Date(ts);
  const hm = `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
  return d.toDateString() === new Date(now).toDateString() ? hm : `${d.getMonth() + 1}-${d.getDate()} ${hm}`;
}
export function ago(ts: number | undefined, now: number): string {
  if (!ts) return "—";
  const m = Math.max(0, Math.floor((now - ts) / 60_000));
  return m < 1 ? "刚刚" : m < 60 ? `${m} 分钟前` : m < 1440 ? `${Math.floor(m / 60)} 小时前` : `${Math.floor(m / 1440)} 天前`;
}
export function elapsed(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  return s < 3600 ? `${Math.floor(s / 60)} 分 ${s % 60} 秒` : `${Math.floor(s / 3600)} 小时 ${Math.floor((s % 3600) / 60)} 分`;
}

export function PhaseBadge({ phase }: { phase: CodingPhase }) {
  return <span className={cn("whitespace-nowrap rounded-md px-2 py-0.5 text-xs font-medium", PHASE_TONE[phase])}>{phase}</span>;
}

function JobDots({ jobs, now }: { jobs: CodingJob[]; now: number }) {
  if (!jobs.length) return <span className="text-muted-foreground">—</span>;
  const last = jobs[jobs.length - 1]!;
  return (
    <span className="flex items-center gap-1">
      {jobs.slice(-4).map((j) => <i key={j.id} title={`${clock(j.startedAt, now)} ${JOB_TEXT[j.state]}`} className={cn("inline-block size-3 rounded-[3px]", JOB_TONE[j.state])} />)}
      <span className="ml-1 text-muted-foreground">{last.state === "waiting" ? `第 ${last.position ?? "?"} 位` : clock(last.startedAt, now)}</span>
    </span>
  );
}

export function PrCell({ pr }: { pr?: Omit<CodingPr, "title" | "branch"> }) {
  if (!pr) return <span className="text-muted-foreground">还没开 PR</span>;
  const state = pr.state === "merged" ? "已合并" : pr.state === "closed" ? "已关闭" : pr.review === "APPROVED" ? "已批准" : pr.review === "CHANGES_REQUESTED" ? "要修改" : "开着";
  const c = pr.state === "open" ? pr.checks : undefined;
  return (
    <span>
      {pr.url ? <a className="font-mono text-primary hover:underline" href={pr.url} target="_blank" rel="noreferrer">#{pr.number}</a> : <span className="font-mono">#{pr.number}</span>}
      {" "}{state}
      {c && <span className={cn("ml-1", c.failed ? "text-red-600" : "text-muted-foreground")}>· CI {c.failed ? `${c.failed} 失败` : c.pending ? `${c.passed}/${c.passed + c.pending}` : `${c.passed}/${c.passed + c.skipped}`}</span>}
    </span>
  );
}

function SessionCell({ w }: { w: CodingWorktree }) {
  if (w.sessions.some((s) => s.running)) return <span className="text-emerald-600 dark:text-emerald-400">● 会话运行中</span>;
  return <span className="text-muted-foreground">{w.sessions.length ? "会话已结束" : "—"}</span>;
}

function TaskRow({ task, now, selected, onSelect }: { task: CodingTask; now: number; selected: boolean; onSelect: () => void }) {
  return (
    <div
      role="button"
      tabIndex={0}
      onClick={onSelect}
      onKeyDown={(e) => { if (e.key === "Enter") onSelect(); }}
      className={cn("cursor-pointer border-b border-border px-4 py-3 last:border-b-0", selected ? "bg-primary/5 shadow-[inset_3px_0_0_var(--primary)]" : "hover:bg-accent/40")}
    >
      <div className="flex items-center gap-3">
        <span className="w-36 shrink-0 truncate font-mono text-[13px] font-semibold" title={task.key}>{task.jira ?? task.key.split("/").pop()}</span>
        <span className="w-24 shrink-0 truncate text-xs text-muted-foreground" title={task.repo}>{task.repo}</span>
        <span className="min-w-0 flex-1 truncate font-medium">{task.title}</span>
        <PhaseBadge phase={task.phase} />
        <span className="w-20 shrink-0 text-right text-xs text-muted-foreground">{ago(task.activityAt, now)}</span>
      </div>
      <div className="mt-1.5 space-y-1">
        {task.worktrees.map((w) => (
          <div key={w.path || w.branch} className="grid grid-cols-[9rem_minmax(0,1fr)_9.5rem_11rem_7.5rem] items-center gap-3 text-[12.5px]">
            <span className="truncate text-muted-foreground">└ {w.name}</span>
            <span className="truncate font-mono text-xs">
              {w.branch ?? "(detached)"}
              {w.dirty ? <span className="text-amber-600"> · {w.dirty} 处改动</span> : null}
            </span>
            <JobDots jobs={w.jobs} now={now} />
            <PrCell pr={w.pr} />
            <SessionCell w={w} />
          </div>
        ))}
      </div>
    </div>
  );
}

function Detail({ task, now }: { task: CodingTask; now: number }) {
  const sessions = task.worktrees.flatMap((w) => w.sessions);
  const chat = sessions.find((s) => s.running && s.chatUrl) ?? sessions.find((s) => s.chatUrl);
  const prUrl = task.worktrees.map((w) => w.pr?.url).find(Boolean);
  const logs = task.worktrees.flatMap((w) => w.jobs.filter((j) => j.logTail?.length).map((j) => ({ w, j })));
  const jobs = task.worktrees.flatMap((w) => w.jobs.map((j) => ({ w, j }))).sort((a, b) => a.j.startedAt - b.j.startedAt);
  const running = jobs.find(({ j }) => j.state === "running");
  return (
    <Card className="self-start">
      <CardContent className="space-y-4 p-4">
        <div>
          <p className="text-xs text-muted-foreground">{task.key} · {task.repo}</p>
          <h3 className="mt-0.5 font-semibold">
            {task.phase}
            {running ? `：持有构建锁 ${elapsed(now - running.j.startedAt)}` : ""}
          </h3>
          <p className="mt-1 text-sm">{task.title}</p>
        </div>
        {task.nextStep && (
          <div>
            <p className="mb-1 text-xs text-muted-foreground">下一步（任务台账）</p>
            <p className="text-sm">{task.nextStep}</p>
          </div>
        )}
        {task.worktrees.filter((w) => w.phase !== "已合并" && w.phase !== "已关闭").map((w) => (
          <dl key={w.path} className="grid grid-cols-[4.5rem_minmax(0,1fr)] gap-x-2 gap-y-1 text-xs">
            <dt className="text-muted-foreground">worktree</dt><dd className="break-all">{w.path}</dd>
            <dt className="text-muted-foreground">分支</dt><dd className="break-all font-mono">{w.branch ?? "(detached)"}</dd>
            {w.jobs.length > 0 && <><dt className="text-muted-foreground">命令</dt><dd className="break-all font-mono">{w.jobs[w.jobs.length - 1]!.cmd}</dd></>}
          </dl>
        ))}
        {logs.map(({ w, j }) => (
          <div key={j.id}>
            <p className="mb-1 text-xs text-muted-foreground">{w.name} 构建日志（{JOB_TEXT[j.state]}，最后 {j.logTail!.length} 行）</p>
            <pre className="whitespace-pre-wrap break-all rounded-lg bg-zinc-900 p-3 font-mono text-[11px] leading-relaxed text-zinc-300">
              {j.logTail!.map((line, i) => <div key={i} className={/ERROR|FAIL/.test(line) ? "text-red-400" : /WARN/.test(line) ? "text-yellow-300" : undefined}>{line}</div>)}
            </pre>
          </div>
        ))}
        {jobs.length > 0 && (
          <div>
            <p className="mb-1 text-xs text-muted-foreground">门禁记录</p>
            <div className="space-y-1 text-xs">
              {jobs.slice(-8).map(({ w, j }) => (
                <div key={j.id} className="flex items-center gap-2">
                  <span className="w-20 shrink-0 text-muted-foreground">{clock(j.startedAt, now)}</span>
                  <i className={cn("inline-block size-3 shrink-0 rounded-[3px]", JOB_TONE[j.state])} />
                  <span className="truncate">{w.name} · {JOB_TEXT[j.state]}{j.exitCode ? `（rc=${j.exitCode}）` : ""}</span>
                </div>
              ))}
            </div>
          </div>
        )}
        <div className="flex flex-wrap gap-2">
          {chat?.chatUrl && (
            <a href={chat.chatUrl} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1.5 rounded-lg bg-primary px-3 py-1.5 text-xs text-primary-foreground">
              <MessageSquare className="size-3.5" aria-hidden />打开飞书会话
            </a>
          )}
          {prUrl && (
            <a href={prUrl} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1.5 rounded-lg border px-3 py-1.5 text-xs">
              <ExternalLink className="size-3.5" aria-hidden />PR
            </a>
          )}
        </div>
      </CardContent>
    </Card>
  );
}

export const ITEM_STATE: Record<ProjectItemState, { label: string; tone: string }> = {
  todo: { label: "待做", tone: "bg-muted text-muted-foreground" },
  doing: { label: "进行中", tone: "bg-sky-500/15 text-sky-700 dark:text-sky-300" },
  waiting: { label: "等你确认", tone: "bg-violet-500/20 text-violet-700 dark:text-violet-300" },
  blocked: { label: "阻塞", tone: "bg-red-500/15 text-red-700 dark:text-red-300" },
  done: { label: "完成", tone: "bg-emerald-500/15 text-emerald-700 dark:text-emerald-300" },
  cut: { label: "砍掉", tone: "bg-muted text-muted-foreground line-through" },
};
const GEARS: { mode: ProjectMode; label: string }[] = [{ mode: "auto", label: "自动挡" }, { mode: "manual", label: "手动挡" }];

/** `done/denominator (percent%)`; cut items leave the denominator, as in the percent. */
export const progress = (c: { done: number; total: number; cut: number; percent: number }) => `${c.done}/${c.total - c.cut}（${c.percent}%）`;
const prHref = (pr: string) => { const m = /^([\w.-]+\/[\w.-]+)#(\d+)$/.exec(pr); return m ? `https://github.com/${m[1]}/pull/${m[2]}` : undefined; };

export function Bar({ percent, className }: { percent: number; className?: string }) {
  return (
    <div className={cn("h-2 overflow-hidden rounded-full bg-muted", className)} role="progressbar" aria-valuenow={percent} aria-valuemin={0} aria-valuemax={100}>
      <div className="h-full rounded-full bg-emerald-500 transition-[width]" style={{ width: `${Math.max(0, Math.min(100, percent))}%` }} />
    </div>
  );
}

function GearToggle({ mode, busy, onChange }: { mode: ProjectMode; busy: boolean; onChange: (mode: ProjectMode) => void }) {
  return (
    <div role="radiogroup" aria-label="挡位" className="inline-flex shrink-0 rounded-lg border bg-muted/40 p-0.5 text-xs">
      {GEARS.map((g) => (
        <button
          key={g.mode}
          role="radio"
          aria-checked={mode === g.mode}
          disabled={busy}
          onClick={() => { if (mode !== g.mode) onChange(g.mode); }}
          className={cn("rounded-md px-2.5 py-1 font-medium transition-colors disabled:opacity-60",
            mode === g.mode ? (g.mode === "manual" ? "bg-amber-500 text-white shadow-sm" : "bg-emerald-600 text-white shadow-sm") : "text-muted-foreground hover:text-foreground")}
        >
          {g.label}
        </button>
      ))}
    </div>
  );
}

function ItemRow({ item }: { item: CodingProjectItem }) {
  const href = item.pr ? prHref(item.pr) : undefined;
  return (
    <div className="grid grid-cols-[4.5rem_minmax(0,1fr)_5rem_4.5rem_5rem] items-start gap-2 py-1 text-xs">
      <span className="truncate font-mono text-muted-foreground" title={item.id}>{item.id}</span>
      <span className="min-w-0">
        <span className={cn(item.state === "cut" && "text-muted-foreground line-through")}>{item.title}</span>
        {item.note && <span className="block text-muted-foreground">{item.note}</span>}
      </span>
      <span className="truncate text-muted-foreground">{item.track ?? ""}</span>
      <span className="text-muted-foreground">{item.due ? item.due.slice(5) : ""}</span>
      <span className="flex flex-col items-start gap-0.5">
        <span className={cn("whitespace-nowrap rounded-md px-1.5 py-0.5 text-[11px] font-medium", ITEM_STATE[item.state].tone)}>{ITEM_STATE[item.state].label}</span>
        {item.pr && (href ? <a className="font-mono text-primary hover:underline" href={href} target="_blank" rel="noreferrer">#{item.pr.split("#")[1]}</a> : <span className="font-mono">{item.pr}</span>)}
      </span>
    </div>
  );
}

function ProjectCard({ project, mode, busy, error, onMode, archiving, onArchive }: {
  project: CodingProject; mode: ProjectMode; busy: boolean; error?: string; onMode: (mode: ProjectMode) => void; archiving: boolean; onArchive: () => void;
}) {
  const [open, setOpen] = useState<string | null>(null);
  if (project.error) {
    return <Card><CardContent className="p-4 text-sm"><span className="font-mono">{project.id}</span> <span className="text-destructive">{project.error}</span></CardContent></Card>;
  }
  const t = project.totals;
  const chip = (state: ProjectItemState, items: CodingProjectItem[]) => items.map((i) => (
    <span key={i.id} title={i.note} className={cn("inline-flex max-w-full items-center gap-1 truncate rounded-md px-2 py-0.5 text-xs font-medium", ITEM_STATE[state].tone, state === "waiting" && "ring-1 ring-violet-500/60")}>
      {ITEM_STATE[state].label} · <span className="font-mono">{i.id}</span> {i.title}
    </span>
  ));
  return (
    <Card>
      <CardContent className="space-y-3 p-4">
        <div className="flex flex-wrap items-center gap-3">
          <div className="min-w-0 flex-1">
            <p className="truncate font-semibold" title={project.repo}>{project.title}</p>
            <p className="text-xs text-muted-foreground">
              {project.due ? `截止 ${project.due}` : "未设截止日期"}
              {project.overdue > 0 && <span className="ml-2 font-medium text-red-600 dark:text-red-400">逾期 {project.overdue} 项</span>}
            </p>
          </div>
          <GearToggle mode={mode} busy={busy} onChange={onMode} />
          <button
            type="button"
            disabled={archiving}
            onClick={onArchive}
            title="从看板隐藏这个项目（命令行 coding-board project unarchive 可恢复）"
            className="rounded-full border border-border px-3 py-1.5 text-sm text-muted-foreground transition-colors hover:bg-accent hover:text-foreground disabled:opacity-60"
          >
            {archiving ? "归档中…" : "归档"}
          </button>
        </div>
        {error && <p className="text-xs text-destructive">{error}</p>}
        <div className="flex items-center gap-3">
          <Bar percent={t.percent} className="h-2.5 flex-1" />
          <span className="shrink-0 text-sm font-medium tabular-nums">{progress(t)}</span>
        </div>
        <div className="flex flex-wrap gap-1.5">
          {chip("waiting", project.current.filter((i) => i.state === "waiting"))}
          {chip("blocked", project.current.filter((i) => i.state === "blocked"))}
          {chip("doing", project.current.filter((i) => i.state === "doing"))}
          {project.next && <span className="text-xs text-muted-foreground">下一项 · <span className="font-mono">{project.next.id}</span> {project.next.title}</span>}
          {!project.current.length && !project.next && <span className="text-xs text-muted-foreground">{t.total ? (project.completedAt ? "全部完成，完成 1 天后自动从看板隐藏" : "全部完成") : "还没有切片"}</span>}
        </div>
        <div className="divide-y divide-border rounded-lg border">
          {project.milestones.map((m) => (
            <div key={m.id}>
              <button onClick={() => setOpen(open === m.id ? null : m.id)} aria-expanded={open === m.id} className="flex w-full items-center gap-3 px-3 py-2 text-left text-xs hover:bg-accent/40">
                <span className="w-10 shrink-0 font-mono font-semibold">{m.id}</span>
                <span className="min-w-0 flex-1 truncate">{m.title}</span>
                <Bar percent={m.percent} className="h-1.5 w-24 shrink-0" />
                <span className="w-24 shrink-0 text-right tabular-nums text-muted-foreground">{progress(m)}</span>
                <span className="w-16 shrink-0 text-right text-muted-foreground">{m.due ? m.due.slice(5) : ""}</span>
              </button>
              {open === m.id && (
                <div className="border-t border-border bg-muted/20 px-3 py-1">
                  {m.items.map((i) => <ItemRow key={i.id} item={i} />)}
                  {!m.items.length && <p className="py-2 text-xs text-muted-foreground">没有切片</p>}
                </div>
              )}
            </div>
          ))}
        </div>
      </CardContent>
    </Card>
  );
}

/** 项目进度: plan projects registered by the dev skill, with the 自动挡 / 手动挡 gear and 归档 (BOARD-02). */
function ProjectsSection({ projects, reload }: { projects: CodingProject[]; reload: () => Promise<void> }) {
  const [pending, setPending] = useState<Record<string, ProjectMode>>({});
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [archiving, setArchiving] = useState<Record<string, boolean>>({});
  if (!projects.length) return null;
  const change = async (id: string, mode: ProjectMode) => {
    setPending((p) => ({ ...p, [id]: mode }));
    setErrors(({ [id]: _, ...rest }) => rest);
    try { await apiPost(`/api/coding/projects/${encodeURIComponent(id)}/mode`, { mode }); }
    catch (e) { setErrors((x) => ({ ...x, [id]: `切换挡位失败：${String((e as Error).message ?? e)}` })); }
    finally {
      await reload();
      setPending(({ [id]: _, ...rest }) => rest);
    }
  };
  const archive = async (p: CodingProject) => {
    if (!p.completedAt && !window.confirm(`「${p.title}」还没全部完成，确定归档并从看板隐藏？`)) return;
    setArchiving((x) => ({ ...x, [p.id]: true }));
    setErrors(({ [p.id]: _, ...rest }) => rest);
    try { await apiPost(`/api/coding/projects/${encodeURIComponent(p.id)}/archive`, { archived: true }); }
    catch (e) { setErrors((x) => ({ ...x, [p.id]: `归档失败：${String((e as Error).message ?? e)}` })); }
    finally {
      await reload();
      setArchiving(({ [p.id]: _, ...rest }) => rest);
    }
  };
  return (
    <section className="space-y-2">
      <h3 className="text-sm font-semibold text-muted-foreground">项目进度</h3>
      <div className="grid gap-3 xl:grid-cols-2">
        {projects.map((p) => (
          <ProjectCard key={p.id} project={p} mode={pending[p.id] ?? p.mode} busy={p.id in pending} error={errors[p.id]} onMode={(m) => void change(p.id, m)}
            archiving={Boolean(archiving[p.id])} onArchive={() => void archive(p)} />
        ))}
      </div>
    </section>
  );
}

const ICON_BUTTON = "cursor-pointer rounded-full p-1 text-muted-foreground transition-colors hover:bg-accent hover:text-foreground";
function ManageButtons({ w, manage }: { w: PoolWorker; manage: WorkerManager }) {
  return (
    <span className="flex shrink-0 items-center">
      <button type="button" className={ICON_BUTTON} aria-label={`检查 ${w.name}`} title="检查环境" onClick={() => manage.onCheck(w.name)}><Activity className="size-3.5" /></button>
      <button type="button" className={ICON_BUTTON} aria-label={`编辑 ${w.name}`} title="编辑" onClick={() => manage.onEdit(w)}><Pencil className="size-3.5" /></button>
      <button type="button" className={ICON_BUTTON} aria-label={`删除 ${w.name}`} title="删除" onClick={() => manage.onRemove(w)}><Trash2 className="size-3.5" /></button>
    </span>
  );
}

/** Build machines: online or not, what they are building, the 接单 switch, the last speed test, and managing them (BOARD-03, BOARD-05, BOARD-07). */
export function WorkersSection({ workers: board, queue, error, now, reload, onSwitch, self, manage }: {
  workers: CodingWorker[]; queue: Pick<CodingBoardInfo["queue"][number], "name" | "state" | "startedAt" | "worker">[]; error?: string; now: number; reload: () => Promise<void>;
  onSwitch?: (name: string, accepting: boolean) => Promise<unknown>;
  /** Set on a build machine's own page (BOARD-06): only its own switch works, and the host is no longer 本机. */
  self?: { name: string; host: string; unconfirmed: boolean };
  /** Only in the console, and only when the queue script can edit its config. */
  manage?: WorkerManager;
}) {
  const { workers, disabled } = shownWorkers(board, manage?.pool);
  const [pending, setPending] = useState<Record<string, boolean>>({});
  const [errors, setErrors] = useState<Record<string, string>>({});
  if (!workers.length && !error) return null;
  const change = async (name: string, accepting: boolean) => {
    setPending((x) => ({ ...x, [name]: accepting }));
    setErrors(({ [name]: _, ...rest }) => rest);
    try { await (onSwitch ? onSwitch(name, accepting) : apiPost(`/api/coding/workers/${encodeURIComponent(name)}/accepting`, { accepting })); }
    catch (e) { setErrors((x) => ({ ...x, [name]: `切换接单失败：${String((e as Error).message ?? e)}` })); }
    finally {
      await reload();
      setPending(({ [name]: _, ...rest }) => rest);
    }
  };
  return (
    <section aria-label="编译机" className="space-y-2">
      <div className="flex items-center gap-2">
        <h3 className="text-sm font-medium">编译机 <span className="text-xs font-normal text-muted-foreground">{workers.filter((w) => w.online).length}/{workers.length} 在线</span></h3>
        {manage && <button type="button" onClick={manage.onAdd} className="ml-auto flex cursor-pointer items-center gap-1 rounded-full border px-2.5 py-0.5 text-xs hover:bg-accent"><Plus className="size-3.5" />新增编译机</button>}
      </div>
      {error && <p className="text-sm text-destructive">{error}</p>}
      <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
        {workers.map((w) => {
          const jobs = queue.filter((q) => q.state === "running" && q.worker === w.name);
          const accepting = pending[w.name] ?? w.accepting;
          const config = manage?.pool.find((x) => x.name === w.name);
          const spec = [w.load !== undefined && w.cores ? `负载 ${w.load.toFixed(1)}/${w.cores} 核` : "", w.memoryGb ? `内存 ${w.memoryGb}G` : ""].filter(Boolean).join(" · ");
          return (
            <Card key={w.name}><CardContent className="space-y-1 p-3">
              <div className="flex items-center gap-2">
                <span aria-hidden className={cn("size-2 rounded-full", w.online === null ? "bg-muted-foreground" : w.online ? "bg-emerald-500" : "bg-red-500")} />
                <span className="min-w-0 truncate text-sm font-medium">{w.type === "local" ? (self ? `主机 ${self.host}` : "本机") : w.name}{self?.name === w.name ? "（这台）" : ""}</span>
                {config && manage && <ManageButtons w={config} manage={manage} />}
                <span className={cn("ml-auto shrink-0 text-xs", w.online === null ? "text-muted-foreground" : w.online ? "text-emerald-600 dark:text-emerald-400" : "text-red-600 dark:text-red-400")}>{w.online === null ? "检测中" : w.online ? "在线" : "离线"}</span>
              </div>
              {w.online === false
                ? <p className="text-xs text-muted-foreground">{w.reason ?? "连不上"} · {w.lastSeenAt ? `最后在线 ${clock(w.lastSeenAt, now)}` : "还没连上过"}</p>
                : <p className="text-xs text-muted-foreground">{[w.online ? (w.busy ? `构建中 ${w.busy}/${w.slots}` : `空闲 ${w.slots} 槽位`) : "", spec].filter(Boolean).join(" · ") || "等待首次探测"}</p>}
              {jobs.map((q) => <p key={q.name} className="truncate text-xs text-sky-600 dark:text-sky-400">▶ {q.name}{q.startedAt ? ` ${elapsed(now - q.startedAt)}` : ""}</p>)}
              {w.network && <p className="text-xs text-muted-foreground">网络 <span className={w.network.state === "fast" ? "text-emerald-600 dark:text-emerald-400" : "text-amber-600 dark:text-amber-400"}>{w.network.state === "fast" ? "正常" : "太慢"}</span> · {w.network.detail} · {clock(w.network.checkedAt, now)} 测</p>}
              {accepting !== undefined && (
                <label className="flex items-center gap-2 pt-1 text-xs">
                  {(!self || self.name === w.name) && <Switch aria-label={`${w.name} 接单`} checked={accepting} disabled={w.name in pending} onCheckedChange={(on) => void change(w.name, on)} />}
                  {w.name in pending
                    ? <span className="text-muted-foreground">切换中…</span>
                    : self?.name === w.name && self.unconfirmed
                    ? <span className="text-amber-600 dark:text-amber-400">{accepting ? "接单" : "拒绝接单"}：已记下，等主机确认</span>
                    : accepting
                    ? <span>接单</span>
                    : <span className="text-amber-600 dark:text-amber-400">拒绝接单{w.pausedUntil ? `，到 ${clock(w.pausedUntil, now)}` : ""} · {w.busy ? `还有 ${w.busy} 个在跑，跑完就空了` : "已排空"}</span>}
                </label>
              )}
              {accepting !== false && w.downUntil && <p className="text-xs text-amber-600 dark:text-amber-400">{clock(w.downUntil, now)} 前不派活</p>}
              {w.web && <p className={cn("text-xs", w.web.ok ? "text-muted-foreground" : "text-amber-600 dark:text-amber-400")}>{w.web.ok ? `在那台机器上打开 localhost:${w.web.port} 可看集群` : `它的集群页没更新：${w.web.reason ?? "原因不明"}`}</p>}
              {errors[w.name] && <p role="alert" className="text-xs text-destructive">{errors[w.name]}</p>}
            </CardContent></Card>
          );
        })}
        {manage && disabled.map((w) => (
          <Card key={w.name} className="opacity-60"><CardContent className="space-y-1 p-3">
            <div className="flex items-center gap-2">
              <span aria-hidden className="size-2 rounded-full bg-muted-foreground" />
              <span className="min-w-0 truncate text-sm font-medium">{w.name}</span>
              <ManageButtons w={w} manage={manage} />
              <span className="ml-auto shrink-0 text-xs text-muted-foreground">已停用</span>
            </div>
            <p className="text-xs text-muted-foreground">不派活、不探测；点编辑可以重新启用</p>
          </CardContent></Card>
        ))}
      </div>
    </section>
  );
}

/** 编码任务: discovered worktrees, builds, PRs and sessions, grouped by Jira key. */
export function CodingView() {
  const [info, setInfo] = useState<MonitorInfo | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const [phase, setPhase] = useState<CodingPhase | "">("");
  const [query, setQuery] = useState("");
  const [selected, setSelected] = useState<string | null>(null);

  const load = useCallback(async () => {
    try { setInfo(await apiGet<MonitorInfo>("/api/monitor")); setError(null); }
    catch (e) { setError(String((e as Error).message ?? e)); }
  }, []);
  useEffect(() => {
    void load();
    const poll = setInterval(load, 5000);
    const tick = setInterval(() => setNow(Date.now()), 1000);
    return () => { clearInterval(poll); clearInterval(tick); };
  }, [load]);

  const board = info?.codingBoard;
  const { manager, dialogs } = useWorkerManager((board?.workers ?? []).map((w) => w.name).join("\n"), load);
  const tasks = useMemo(() => (board?.tasks ?? []).filter((t) =>
    (!phase || t.phase === phase)
    && `${t.key} ${t.title} ${t.worktrees.map((w) => `${w.branch ?? ""} ${w.name}`).join(" ")}`.toLowerCase().includes(query.trim().toLowerCase())), [board, phase, query]);
  const current = tasks.find((t) => t.key === selected) ?? tasks[0];
  const count = (...p: CodingPhase[]) => p.reduce((n, x) => n + (board?.counts[x] ?? 0), 0);
  const review = (board?.tasks ?? []).filter((t) => t.phase === "等 review");
  const oldest = review.length ? Math.max(...review.map((t) => now - (t.activityAt ?? now))) : 0;
  const running = board?.queue.filter((q) => q.state === "running").length ?? 0;
  const waiting = board?.queue.filter((q) => q.state === "waiting").length ?? 0;

  return (
    <div className="space-y-4">
      <div className="flex items-baseline justify-between">
        <h2 className="text-xl font-semibold tracking-tight">编码任务</h2>
        <p className="text-xs text-muted-foreground">
          {board ? `${new Date(board.observedAt).toLocaleTimeString()} 更新 · 每 5 秒刷新` : ""}
        </p>
      </div>
      {error && <p className="text-sm text-destructive">加载失败：{error}</p>}
      {!info ? (
        <p className="py-8 text-center text-sm text-muted-foreground">加载中…</p>
      ) : !board ? (
        <p className="py-8 text-center text-sm text-muted-foreground">这个 bridge 版本没有编码任务数据</p>
      ) : (
        <>
          {board.error && <p className="text-sm text-destructive">{board.error}</p>}
          {board.loading && <p className="text-sm text-muted-foreground">首次扫描仓库中，稍后自动刷新…</p>}
          <ProjectsSection projects={board.projects ?? []} reload={load} />
          <WorkersSection workers={board.workers ?? []} queue={board.queue} error={board.workersError} now={now} reload={load} manage={manager} />
          {dialogs}
          <div className="grid grid-cols-2 gap-3 md:grid-cols-5">
            {[
              { n: board.tasks.length, label: "进行中任务", tone: "" },
              { n: `${running} / ${waiting}`, label: "构建：持锁 / 排队", tone: "text-sky-600 dark:text-sky-400" },
              { n: count("门禁失败", "CI 失败"), label: "门禁或 CI 失败", tone: "text-red-600 dark:text-red-400" },
              { n: review.length, label: review.length ? `PR 等 review（最久 ${Math.floor(oldest / 86_400_000)} 天）` : "PR 等 review", tone: "text-violet-600 dark:text-violet-400" },
              { n: board.merged.length, label: "已合并、worktree 待清理", tone: "text-muted-foreground" },
            ].map((s) => (
              <Card key={s.label}><CardContent className="p-3">
                <p className={cn("text-2xl font-semibold", s.tone)}>{s.n}</p>
                <p className="text-xs text-muted-foreground">{s.label}</p>
              </CardContent></Card>
            ))}
          </div>
          <div className="grid gap-4 xl:grid-cols-[minmax(0,1fr)_380px]">
            <Card className="overflow-hidden">
              <div className="flex flex-wrap items-center gap-2 border-b border-border px-4 py-3">
                <button onClick={() => setPhase("")} className={cn("rounded-full border px-2.5 py-0.5 text-xs", !phase ? "border-foreground bg-foreground text-background" : "text-muted-foreground")}>全部 {board.tasks.length}</button>
                {PHASE_ORDER.filter((p) => board.counts[p]).map((p) => (
                  <button key={p} onClick={() => setPhase(p)} className={cn("rounded-full border px-2.5 py-0.5 text-xs", phase === p ? "border-foreground bg-foreground text-background" : "text-muted-foreground")}>{p} {board.counts[p]}</button>
                ))}
                <input aria-label="筛选编码任务" value={query} onChange={(e) => setQuery(e.target.value)} placeholder="搜 Jira 号 / 分支 / 标题" className="ml-auto w-52 rounded-lg border bg-background px-2.5 py-1 text-xs" />
              </div>
              {board.queue.length > 0 && (
                <div className="space-y-1 border-b border-border bg-muted/40 px-4 py-2 text-xs">
                  {board.queue.map((q, i) => (
                    <div key={i} className="flex items-center gap-2">
                      <span className={q.state === "running" ? "text-sky-600" : "text-amber-600"}>{q.state === "running" ? "▶ 持锁" : q.sameTask ? "◌ 等同任务" : `◌ 排队第 ${q.position ?? "?"} 位`}</span>
                      <span className="font-medium">{q.name}{q.label && q.label !== q.name ? ` · ${q.label}` : ""}</span>
                      {q.worker && q.worker !== "local" && <span className="rounded border px-1 text-muted-foreground">{q.worker}</span>}
                      <span className="min-w-0 flex-1 truncate font-mono text-muted-foreground">{q.cmd}</span>
                      {q.state === "running" && q.startedAt && <span className="text-sky-600">{elapsed(now - q.startedAt)}</span>}
                    </div>
                  ))}
                </div>
              )}
              {tasks.map((t) => <TaskRow key={t.key} task={t} now={now} selected={current?.key === t.key} onSelect={() => setSelected(t.key)} />)}
              {!tasks.length && <p className="px-4 py-8 text-center text-sm text-muted-foreground">{board.tasks.length ? "没有符合筛选的任务" : "没有进行中的编码任务"}</p>}
              {board.merged.length > 0 && (
                <p className="border-t border-border bg-muted/30 px-4 py-2.5 text-xs text-muted-foreground">
                  ▸ 已合并 {board.merged.length} 个：{board.merged.map((m) => m.key.replace(/^[A-Z][A-Z0-9]+-(\d+)$/, "$1").replace(/^.*\//, "")).join(" · ")}，worktree 还在，可用 <code className="rounded bg-muted px-1 font-mono">worktree-clean</code> 清理
                  {board.idle ? `；另有 ${board.idle} 个闲置 worktree 未显示` : ""}
                </p>
              )}
            </Card>
            {current && <Detail task={current} now={now} />}
          </div>
        </>
      )}
    </div>
  );
}
