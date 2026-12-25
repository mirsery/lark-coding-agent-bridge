import { useCallback, useEffect, useState } from "react";
import { apiGet, apiPost } from "@/lib/api";
import type { CodingWorker, PoolWorker } from "@/lib/types";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";

/** What the 编译机 section needs to offer 新增 / 编辑 / 检查 / 删除. Absent on a build machine's own page. */
export interface WorkerManager {
  pool: PoolWorker[];
  onAdd(): void;
  onEdit(w: PoolWorker): void;
  onCheck(name: string): void;
  onRemove(w: PoolWorker): void;
}

/**
 * The board's probe can be a minute behind the config. The config decides which
 * machines exist: a removed one goes at once, a new one shows as 检测中 until probed.
 */
export function shownWorkers(board: CodingWorker[], pool?: PoolWorker[]): { workers: CodingWorker[]; disabled: PoolWorker[] } {
  if (!pool) return { workers: board, disabled: [] };
  const known = new Map(board.map((w) => [w.name, w]));
  const enabled = pool.filter((w) => w.enabled !== false);
  return {
    workers: [
      ...enabled.map((w): CodingWorker => known.get(w.name) ?? { name: w.name, type: "ssh", online: null, slots: w.slots ?? 1, busy: 0 }),
      ...board.filter((w) => w.type === "local"),
    ],
    disabled: pool.filter((w) => w.enabled === false),
  };
}

export interface WorkerForm { name: string; host: string; slots: string; dir: string; paths: string; envFile: string; enabled: boolean; web: boolean; webPort: string }

export const toForm = (w?: Partial<PoolWorker>): WorkerForm => ({
  name: w?.name ?? "", host: w?.host ?? "", slots: String(w?.slots ?? 1), dir: w?.dir ?? "", paths: (w?.paths ?? []).join("\n"),
  envFile: w?.envFile ?? "", enabled: w?.enabled !== false, web: w?.web !== false, webPort: w?.webPort ? String(w.webPort) : "",
});

/** Only what differs from the config, so an edit never overwrites a change made elsewhere. null: back to the default. */
export function formChanges(form: WorkerForm, original?: PoolWorker): Record<string, unknown> {
  const before = toForm(original);
  // Not a number: send the text, so the script explains what is wrong instead of saving a guess.
  const number = (s: string) => (/^\d+$/.test(s.trim()) ? Number(s.trim()) : s.trim() || null);
  const paths = (s: string) => s.split("\n").map((l) => l.trim()).filter(Boolean);
  const out: Record<string, unknown> = {};
  if (!original) out.name = form.name.trim();
  if (!original || form.host.trim() !== before.host) out.host = form.host.trim();
  if (form.slots.trim() !== before.slots) out.slots = number(form.slots);
  if (form.dir.trim() !== before.dir) out.dir = form.dir.trim() || null;
  if (paths(form.paths).join("\n") !== paths(before.paths).join("\n")) out.paths = paths(form.paths).length ? paths(form.paths) : null;
  if (form.envFile.trim() !== before.envFile) out.envFile = form.envFile.trim() || null;
  if (form.enabled !== before.enabled) out.enabled = form.enabled ? null : false;
  if (form.web !== before.web) out.web = form.web ? null : false;
  if (form.webPort.trim() !== before.webPort) out.webPort = number(form.webPort);
  // A new machine has nothing to reset.
  if (!original) for (const [k, v] of Object.entries(out)) if (v === null) delete out[k];
  return out;
}

const message = (e: unknown) => String((e as Error).message ?? e);

function Field({ id, label, hint, children }: { id: string; label: string; hint?: string; children: React.ReactNode }) {
  return (
    <div className="space-y-1">
      <Label htmlFor={id}>{label}</Label>
      {children}
      {hint && <p className="text-xs text-muted-foreground">{hint}</p>}
    </div>
  );
}

/** Pure form body, so tests can render it without a dialog portal. */
export function WorkerFields({ form, set, original }: { form: WorkerForm; set: (patch: Partial<WorkerForm>) => void; original?: PoolWorker }) {
  return (
    <div className="space-y-3">
      <div className="grid gap-3 sm:grid-cols-[1fr_1.6fr_5rem]">
        <Field id="worker-name" label="名字"><Input id="worker-name" value={form.name} disabled={Boolean(original)} placeholder="linux-1" onChange={(e) => set({ name: e.target.value })} /></Field>
        <Field id="worker-host" label="SSH 地址"><Input id="worker-host" value={form.host} placeholder="用户名@地址" onChange={(e) => set({ host: e.target.value })} /></Field>
        <Field id="worker-slots" label="槽位"><Input id="worker-slots" type="number" min={1} max={8} value={form.slots} onChange={(e) => set({ slots: e.target.value })} /></Field>
      </div>
      <Field id="worker-paths" label="接哪些项目" hint="主机上的目录，每行一个，可用 * 通配。留空表示什么项目都接。">
        <textarea id="worker-paths" rows={4} value={form.paths} placeholder="~/workspace/antelope*" onChange={(e) => set({ paths: e.target.value })}
          className="w-full rounded-xl border border-input bg-background/40 px-3.5 py-2 font-mono text-xs focus-visible:border-ring focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40" />
      </Field>
      <div className="grid gap-3 sm:grid-cols-2">
        <Field id="worker-dir" label="工作目录" hint="在编译机上，默认是家目录下的 cc-build。"><Input id="worker-dir" value={form.dir} placeholder="cc-build" onChange={(e) => set({ dir: e.target.value })} /></Field>
        <Field id="worker-env" label="环境变量文件" hint="在编译机上，构建前先加载，可不填。"><Input id="worker-env" value={form.envFile} placeholder="~/cc-build/env" onChange={(e) => set({ envFile: e.target.value })} /></Field>
      </div>
      <div className="flex flex-wrap items-center gap-x-6 gap-y-2 text-sm">
        <label className="flex items-center gap-2"><Switch aria-label="集群页" checked={form.web} onCheckedChange={(web) => set({ web })} />在它的 localhost 开集群页</label>
        {form.web && <label className="flex items-center gap-2">端口<Input aria-label="集群页端口" className="w-24" type="number" value={form.webPort} placeholder="27483" onChange={(e) => set({ webPort: e.target.value })} /></label>}
        {original && <label className="flex items-center gap-2"><Switch aria-label="启用" checked={form.enabled} onCheckedChange={(enabled) => set({ enabled })} />启用</label>}
      </div>
      {original?.custom?.length ? <p className="text-xs text-muted-foreground">这台还手写了 {original.custom.join("、")}，这里不能改，保存时会原样保留。</p> : null}
    </div>
  );
}

type Open = { kind: "add" } | { kind: "edit"; worker: PoolWorker } | { kind: "remove"; worker: PoolWorker } | { kind: "check"; name: string; added?: boolean };

/** Reads the machine config and owns the dialogs. `names` is what the board shows: a change there means the file changed. */
export function useWorkerManager(names: string, reload: () => Promise<void>): { manager?: WorkerManager; dialogs: React.ReactNode } {
  const [pool, setPool] = useState<PoolWorker[] | undefined>();
  const [open, setOpen] = useState<Open | null>(null);
  const [form, setForm] = useState<WorkerForm>(toForm());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [result, setResult] = useState<{ ok: boolean; output: string } | null>(null);

  const refresh = useCallback(async () => {
    // Unreadable config: the board already says so. Without the list there is nothing to edit.
    try { const r = await apiGet<{ supported: boolean; workers: PoolWorker[] }>("/api/coding/workers"); setPool(r.supported ? r.workers : undefined); }
    catch { setPool(undefined); }
  }, []);
  useEffect(() => { void refresh(); }, [refresh, names]);

  const show = (next: Open | null) => { setOpen(next); setError(""); setResult(null); };
  const check = async (name: string, added = false) => {
    show({ kind: "check", name, added });
    setBusy(true);
    try { setResult(await apiPost<{ ok: boolean; output: string }>(`/api/coding/workers/${encodeURIComponent(name)}/check`, {})); }
    catch (e) { setError(message(e)); }
    finally { setBusy(false); }
  };
  const submit = async () => {
    if (open?.kind !== "add" && open?.kind !== "edit") return;
    const original = open.kind === "edit" ? open.worker : undefined;
    const changes = formChanges(form, original);
    if (!Object.keys(changes).length) return show(null);
    setBusy(true); setError("");
    try { await apiPost(original ? `/api/coding/workers/${encodeURIComponent(original.name)}` : "/api/coding/workers", changes); }
    catch (e) { setError(message(e)); setBusy(false); return; }
    await refresh(); void reload();
    setBusy(false);
    if (original) show(null); else void check(String(changes.name), true);
  };
  const remove = async (w: PoolWorker) => {
    setBusy(true); setError("");
    try { await apiPost(`/api/coding/workers/${encodeURIComponent(w.name)}/remove`, {}); }
    catch (e) { setError(message(e)); setBusy(false); return; }
    await refresh(); void reload();
    setBusy(false); show(null);
  };

  const manager: WorkerManager | undefined = pool && {
    pool,
    // Another machine usually takes the same projects as the first one.
    onAdd: () => { setForm(toForm({ paths: pool[0]?.paths })); show({ kind: "add" }); },
    onEdit: (worker) => { setForm(toForm(worker)); show({ kind: "edit", worker }); },
    onCheck: (name) => void check(name),
    onRemove: (worker) => show({ kind: "remove", worker }),
  };
  const editing = open?.kind === "edit" ? open.worker : undefined;
  const dialogs = (
    <Dialog open={Boolean(open)} onOpenChange={(on) => { if (!on && (!busy || open?.kind === "check")) show(null); }}>
      <DialogContent className="max-h-[90vh] max-w-2xl overflow-y-auto">
        {(open?.kind === "add" || editing) && (
          <form className="space-y-4" onSubmit={(e) => { e.preventDefault(); void submit(); }}>
            <DialogHeader>
              <DialogTitle>{editing ? `编辑编译机 ${editing.name}` : "新增编译机"}</DialogTitle>
              <DialogDescription>{editing ? "保存后对之后的构建生效。" : "先确认主机能用 SSH 公钥登录那台机器，并且连过一次、认过它的指纹。加好后默认不接单，会自动检查一遍环境。"}</DialogDescription>
            </DialogHeader>
            <WorkerFields form={form} set={(patch) => setForm((f) => ({ ...f, ...patch }))} original={editing} />
            {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
            <DialogFooter>
              <Button type="button" variant="outline" disabled={busy} onClick={() => show(null)}>取消</Button>
              <Button type="submit" disabled={busy || !form.name.trim() || !form.host.trim()}>{busy ? "保存中…" : editing ? "保存" : "添加并检查"}</Button>
            </DialogFooter>
          </form>
        )}
        {open?.kind === "remove" && <>
          <DialogHeader>
            <DialogTitle>删除编译机 {open.worker.name}？</DialogTitle>
            <DialogDescription>只从主机的配置里拿掉，以后不再派活给它；那台机器上的代码、缓存和数据库都不动。以后还要用的话，改成停用更方便。</DialogDescription>
          </DialogHeader>
          {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
          <DialogFooter>
            <Button variant="outline" disabled={busy} onClick={() => show(null)}>取消</Button>
            <Button variant="destructive" disabled={busy} onClick={() => void remove(open.worker)}>{busy ? "删除中…" : "删除"}</Button>
          </DialogFooter>
        </>}
        {open?.kind === "check" && <>
          <DialogHeader>
            <DialogTitle>{open.added ? `已添加 ${open.name}，` : `${open.name} `}{busy ? "正在检查环境…" : error ? "没检查成" : result?.ok ? "能连上" : "连不上"}</DialogTitle>
            <DialogDescription>{open.added ? "它现在不接单。确认下面没有缺构建要用的工具，再到卡片上打开「接单」。" : "列出这台机器上构建常用的工具，标「缺」的是没找到。"}</DialogDescription>
          </DialogHeader>
          {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
          {result && <pre className="max-h-72 overflow-auto whitespace-pre-wrap break-all rounded-xl bg-neutral-900 p-3 text-xs text-neutral-100">{result.output}</pre>}
          <DialogFooter>
            <Button variant="outline" disabled={busy} onClick={() => void check(open.name, open.added)}>重新检查</Button>
            <Button onClick={() => show(null)}>关闭</Button>
          </DialogFooter>
        </>}
      </DialogContent>
    </Dialog>
  );
  return { manager, dialogs };
}
