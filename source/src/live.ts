// `pg-checkup live`: what the database is doing right now. Running queries, sessions stuck in a transaction, who is
// blocked by whom, and how far along each vacuum, index build, copy or base backup is. Everything comes from
// pg_stat_activity, pg_blocking_pids() and the pg_stat_progress_* views, read in a read-only session on the machine
// running the command. Nothing is saved and nothing is sent anywhere. Query text has its literals masked.
import { maskSql } from "./dsutil.js";
import { openReadOnlySession, TAG } from "./collect.js";
import { roleSql, roleInfo } from "./role.js";
import { profileFor, providerIdFromUrl, type ProviderId } from "./provider.js";

export interface LiveSession { pid: number; user: string; app: string; state: string; waitType: string | null; wait: string | null; secs: number | null; xactSecs: number | null; blockedBy: number[]; kind: string; query: string }
export interface LiveProgress { kind: string; pid: number | null; target: string; phase: string; pct: number | null; secs: number | null; auto: boolean }
export interface LiveSnapshot {
  at: string; version: number;
  connections: { total: number; max: number; byState: Record<string, number> };
  sessions: LiveSession[]; progress: LiveProgress[];
}

const SESSIONS_SQL = `select pid::int as pid, coalesce(usename, '')::text as usr, coalesce(application_name, '')::text as app, coalesce(state, '')::text as state,
    wait_event_type::text as wtype, wait_event::text as wevent, extract(epoch from now() - query_start)::float8 as secs, extract(epoch from now() - xact_start)::float8 as xsecs,
    pg_blocking_pids(pid) as blocked_by, backend_type::text as kind, ${maskSql("query", 200)} as query
  from pg_stat_activity where pid <> pg_backend_pid() and datname = current_database() and backend_type in ('client backend', 'autovacuum worker') and state is distinct from 'idle'
  order by query_start nulls last limit 200`;
const CONNECTIONS_SQL = `select coalesce(state, 'unknown')::text as state, count(*)::int as n, (select setting::int from pg_settings where name = 'max_connections') as max
  from pg_stat_activity where backend_type = 'client backend' group by 1`;

const DB = `(select oid from pg_database where datname = current_database())`;
const act = `left join pg_stat_activity a on a.pid = p.pid`;
const secs = `extract(epoch from now() - a.xact_start)::float8 as secs, coalesce(a.backend_type = 'autovacuum worker', false) as auto`;
/** One query per progress view, each only on the server versions that have it. */
const PROGRESS: { min: number; sql: string }[] = [
  { min: 90600, sql: `select 'vacuum' as kind, p.pid::int as pid, p.relid::regclass::text as target, p.phase::text as phase, case when p.heap_blks_total > 0 then 100.0 * p.heap_blks_scanned / p.heap_blks_total end as pct, ${secs} from pg_stat_progress_vacuum p ${act} where p.datid = ${DB}` },
  { min: 130000, sql: `select 'analyze' as kind, p.pid::int as pid, p.relid::regclass::text as target, p.phase::text as phase, case when p.sample_blks_total > 0 then 100.0 * p.sample_blks_scanned / p.sample_blks_total end as pct, ${secs} from pg_stat_progress_analyze p ${act} where p.datid = ${DB}` },
  { min: 120000, sql: `select lower(p.command)::text as kind, p.pid::int as pid, p.relid::regclass::text as target, p.phase::text as phase, case when p.blocks_total > 0 then 100.0 * p.blocks_done / p.blocks_total when p.tuples_total > 0 then 100.0 * p.tuples_done / p.tuples_total end as pct, ${secs} from pg_stat_progress_create_index p ${act} where p.datid = ${DB}` },
  { min: 120000, sql: `select lower(p.command)::text as kind, p.pid::int as pid, p.relid::regclass::text as target, p.phase::text as phase, case when p.heap_blks_total > 0 then 100.0 * p.heap_blks_scanned / p.heap_blks_total end as pct, ${secs} from pg_stat_progress_cluster p ${act} where p.datid = ${DB}` },
  { min: 140000, sql: `select 'copy' as kind, p.pid::int as pid, coalesce(nullif(p.relid::regclass::text, '-'), 'a query') as target, lower(p.command)::text as phase, case when p.bytes_total > 0 then 100.0 * p.bytes_processed / p.bytes_total end as pct, ${secs} from pg_stat_progress_copy p ${act} where p.datid = ${DB}` },
  { min: 130000, sql: `select 'base backup' as kind, p.pid::int as pid, 'whole cluster' as target, p.phase::text as phase, case when p.backup_total > 0 then 100.0 * p.backup_streamed / p.backup_total end as pct, extract(epoch from now() - a.backend_start)::float8 as secs, false as auto from pg_stat_progress_basebackup p ${act}` },
];

const n = (v: unknown): number | null => (v === null || v === undefined || !Number.isFinite(Number(v)) ? null : Number(v));

type Q = (sql: string) => Promise<Record<string, unknown>[]>;
export async function takeLive(q: Q, version: number): Promise<LiveSnapshot> {
  const [rows, conns] = await Promise.all([q(SESSIONS_SQL), q(CONNECTIONS_SQL)]);
  const byState: Record<string, number> = {};
  for (const r of conns) byState[String(r.state)] = Number(r.n);
  const progress: LiveProgress[] = [];
  for (const p of PROGRESS) {
    if (version < p.min) continue;
    try {
      for (const r of await q(p.sql)) progress.push({ kind: String(r.kind), pid: n(r.pid), target: String(r.target ?? ""), phase: String(r.phase ?? ""), pct: n(r.pct), secs: n(r.secs), auto: r.auto === true });
    } catch { /* a view the login cannot read just shows nothing */ }
  }
  return {
    at: new Date().toISOString(), version,
    connections: { total: Object.values(byState).reduce((a, b) => a + b, 0), max: Number(conns[0]?.max ?? 0), byState },
    sessions: rows.map((r) => ({
      pid: Number(r.pid), user: String(r.usr), app: String(r.app), state: String(r.state), waitType: (r.wtype as string) ?? null, wait: (r.wevent as string) ?? null,
      secs: n(r.secs), xactSecs: n(r.xsecs), blockedBy: Array.isArray(r.blocked_by) ? (r.blocked_by as unknown[]).map(Number) : [], kind: String(r.kind), query: String(r.query ?? ""),
    })),
    progress,
  };
}

export const duration = (s: number | null): string => {
  if (s === null || !Number.isFinite(s)) return "-";
  if (s < 1) return "<1s";
  if (s < 60) return `${Math.floor(s)}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m ${String(Math.floor(s % 60)).padStart(2, "0")}s`;
  return `${Math.floor(s / 3600)}h ${String(Math.floor((s % 3600) / 60)).padStart(2, "0")}m`;
};
const clip = (t: string, w: number) => { const x = t.replace(/\s+/g, " ").trim(); return x.length > w ? x.slice(0, Math.max(1, w - 1)) + "…" : x; };
const bar = (pct: number | null) => (pct === null ? "[??????????]    ?" : `[${"#".repeat(Math.round(pct / 10)).padEnd(10, "-")}] ${String(Math.round(pct)).padStart(3)}%`);

/** One screenful of plain text. Pure, so it is tested without a database. */
export function renderLive(s: LiveSnapshot, o: { width?: number; interval?: number } = {}): string {
  const W = Math.max(60, Math.min(o.width ?? 100, 140));
  const L: string[] = [];
  const bs = s.connections.byState;
  const active = s.sessions.filter((x) => x.state === "active" && x.kind === "client backend");
  const idleTx = s.sessions.filter((x) => x.state.startsWith("idle in transaction"));
  const blocked = s.sessions.filter((x) => x.blockedBy.length);
  L.push(`pg-checkup live  ${s.at.slice(11, 19)} UTC${o.interval ? `  every ${o.interval} s, Ctrl-C to stop` : ""}`);
  L.push(`Connections ${s.connections.total}${s.connections.max ? ` of ${s.connections.max}` : ""}: ${bs.active ?? 0} active, ${Object.entries(bs).filter(([k]) => k.startsWith("idle in transaction")).reduce((a, [, v]) => a + v, 0)} idle in transaction, ${bs.idle ?? 0} idle`);

  if (blocked.length) {
    L.push("", `BLOCKED  ${blocked.length}`);
    const by = new Map(s.sessions.map((x) => [x.pid, x]));
    for (const b of blocked.sort((x, y) => (y.secs ?? 0) - (x.secs ?? 0)).slice(0, 8)) {
      const holder = by.get(b.blockedBy[0]);
      L.push(`  pid ${b.pid} has waited ${duration(b.secs)} for pid ${b.blockedBy.join(", ")}${b.wait ? ` (${b.waitType}: ${b.wait})` : ""}`);
      L.push(`    waiting:  ${clip(b.query, W - 14)}`);
      if (holder) L.push(`    holding:  ${clip(`${holder.state}, ${duration(holder.xactSecs)} in transaction. ${holder.query}`, W - 14)}`);
      else L.push(`    holding:  pid ${b.blockedBy[0]} (another database or a background process)`);
    }
  }

  const running = active.filter((x) => !x.blockedBy.length).sort((a, b) => (b.secs ?? 0) - (a.secs ?? 0)).slice(0, 10);
  L.push("", `RUNNING NOW  ${running.length}${running.length < active.length - blocked.length ? ` of ${active.length - blocked.length}` : ""}`);
  if (!running.length) L.push("  Nothing is running right now.");
  else {
    L.push(`  ${"pid".padEnd(7)}${"for".padEnd(9)}${"waiting on".padEnd(20)}query`);
    for (const r of running) L.push(`  ${String(r.pid).padEnd(7)}${duration(r.secs).padEnd(9)}${(r.wait ? `${r.waitType}:${r.wait}` : "-").slice(0, 18).padEnd(20)}${clip(r.query, W - 38)}`);
  }

  if (idleTx.length) {
    L.push("", `IDLE IN TRANSACTION  ${idleTx.length}   (they hold locks and stop vacuum)`);
    for (const r of idleTx.sort((a, b) => (b.xactSecs ?? 0) - (a.xactSecs ?? 0)).slice(0, 5)) L.push(`  ${String(r.pid).padEnd(7)}${duration(r.xactSecs).padEnd(9)}${(r.user || "-").slice(0, 18).padEnd(20)}${clip(r.query, W - 38)}`);
  }

  if (s.progress.length) {
    L.push("", `IN PROGRESS  ${s.progress.length}`);
    for (const p of s.progress) L.push(`  ${bar(p.pct)}  ${p.kind}${p.auto ? " (autovacuum)" : ""} ${p.target}, ${p.phase || "starting"}${p.secs !== null ? `, ${duration(p.secs)}` : ""}`);
  }
  return L.join("\n");
}

export interface LiveOptions {
  provider?: ProviderId; interval?: number; once?: boolean; signal?: AbortSignal;
  checkRole?: (role: ReturnType<typeof roleInfo>) => void | Promise<void>;
  onFrame: (s: LiveSnapshot) => void;
}
export async function runLive(connection: string, o: LiveOptions): Promise<void> {
  const interval = o.interval ?? 2;
  if (!Number.isFinite(interval) || interval < 1 || interval > 60) throw new Error("The refresh interval is 1 to 60 seconds.");
  const { db } = await openReadOnlySession(connection);
  try {
    const q: Q = async (sql) => (await db.query(`${TAG} ${sql}`)).rows;
    const provider = o.provider ?? providerIdFromUrl(connection);
    if (o.checkRole) await o.checkRole(roleInfo((await q(roleSql(profileFor(provider))))[0]));
    const version = Number((await q("select current_setting('server_version_num')::int as v"))[0].v);
    do {
      o.onFrame(await takeLive(q, version));
      if (o.once || o.signal?.aborted) break;
      await new Promise<void>((resolve) => { const t = setTimeout(resolve, interval * 1000); o.signal?.addEventListener("abort", () => { clearTimeout(t); resolve(); }, { once: true }); });
    } while (!o.signal?.aborted);
  } finally { await db.end(); }
}
