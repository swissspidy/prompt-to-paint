import type { AgentEvent, RunResult } from '../types.ts';
import { spread } from './aggregate.ts';
import { trajectory } from './trajectory.ts';

/**
 * What is a first-render time made of, and how much of the wait was the write
 * tool rather than the model?
 *
 * Two questions the published runs raised and no other report answers.
 *
 * **Is the ranking measuring the model, or how much it wrote?** With the
 * toolchain out of the agent's hands, first render is the moment one file write
 * lands, and a write takes as long as its bytes take to generate. An agent that
 * writes a 17 kB page renders later than one that writes 5 kB even if it
 * generates faster, and a rubric that scores both 1.00 cannot say whether the
 * extra 12 kB bought anything. So the size and the rate are reported apart.
 *
 * **Would a streamed write have shown anything sooner?** A file-write tool
 * hands the file over whole, once the model has finished composing it. The
 * model produced those bytes in order, over the whole wait, and a browser can
 * render a truncated HTML document. So the page the agent wrote is replayed as
 * a growing prefix to find how much of it had to exist before anything was on
 * screen. That fraction is a property of the document. Turning it into seconds
 * needs an assumption about when each byte arrived, which is stated where it is
 * made.
 */

/** One file the agent wrote, or one edit it made, with the bytes that cost. */
export interface FileWrite {
  tMs: number;
  tool: string;
  path: string;
  /** The whole file for a write; null for an edit, which carries a patch. */
  content: string | null;
  bytes: number;
}

/** The harness's own completion marker. Not part of any page. */
const isMarker = (path: string): boolean => /(^|[\\/])\.p2p-done$/.test(path);

const str = (v: unknown): string | null => (typeof v === 'string' ? v : null);

/**
 * Every file write and edit in a run's event stream, in order.
 *
 * Reads the tool call out of the assistant message that carried it, which is
 * where both verified adapters record the arguments: Claude Code as a
 * `tool_use` block with `input`, Pi as a `toolCall` block with `arguments`.
 * Deduplicated by tool id because Claude Code repeats a message as it grows.
 */
export function fileWrites(events: readonly AgentEvent[]): FileWrite[] {
  const out: FileWrite[] = [];
  const seen = new Set<string>();
  for (const e of events) {
    const content = (e.raw as { message?: { content?: unknown } } | undefined)?.message?.content;
    if (!Array.isArray(content)) continue;
    for (const block of content as Array<Record<string, unknown>>) {
      if (block.type !== 'tool_use' && block.type !== 'toolCall') continue;
      const tool = str(block.name);
      const args = (block.input ?? block.arguments) as Record<string, unknown> | undefined;
      if (!tool || !args) continue;
      const path = str(args.file_path) ?? str(args.path);
      if (!path || isMarker(path)) continue;
      const id = str(block.id);
      if (id) {
        if (seen.has(id)) continue;
        seen.add(id);
      }
      const whole = str(args.content);
      if (/^write$/i.test(tool) && whole !== null) {
        out.push({ tMs: e.tMs, tool, path, content: whole, bytes: Buffer.byteLength(whole) });
      } else if (/^(multi)?edit$/i.test(tool)) {
        const edits = Array.isArray(args.edits) ? (args.edits as Array<Record<string, unknown>>) : [args];
        let bytes = 0;
        for (const ed of edits) bytes += Buffer.byteLength(str(ed.new_string) ?? str(ed.newText) ?? '');
        out.push({ tMs: e.tMs, tool, path, content: null, bytes });
      }
    }
  }
  return out;
}

/**
 * When the model started producing a write, as near as the events say.
 *
 * The write's own event is stamped when the finished tool call arrived. The
 * last thing the agent emitted before that is the closest recorded moment to
 * the model starting on it: the end of a thinking block in Claude Code, the
 * start of the assistant message in Pi. Pi's includes any reasoning, so its
 * start is early and a streamed estimate built on it is optimistic by however
 * long the model thought first.
 */
export function writeStartMs(events: readonly AgentEvent[], writeMs: number): number {
  let start = 0;
  for (const e of events) {
    if (e.tMs >= writeMs) break;
    start = e.tMs;
  }
  return start;
}

/** Where in a streamed document each milestone was reached, as a fraction of its bytes. */
export interface PrefixMilestones {
  /** Prefix steps tried; the resolution is 1/steps. */
  steps: number;
  /** First prefix with something visible on screen. */
  render: number | null;
  /** First prefix whose entity coverage reached the brief's reviewable threshold. */
  reviewable: number | null;
  /** First prefix showing every entity the finished page shows. */
  complete: number | null;
}

export interface StreamReplay {
  path: string;
  bytes: number;
  startMs: number;
  writeMs: number;
  /** The document exactly as the agent wrote it. */
  asWritten: PrefixMilestones;
  /** The same bytes with every stylesheet moved to the end of the body. */
  styleLast: PrefixMilestones | null;
}

export interface RunWrites {
  label: string;
  model: string | null;
  brief: string;
  /** What the agent was told, since runs told different things are not one group. */
  protocol: string;
  ttfrMs: number | null;
  /** Bytes written and edited up to the first render. */
  bytesToRender: number | null;
  /** Those bytes over the whole wait for the first render, in bytes per second. */
  rate: number | null;
  /** Writes and edits that landed before the first render. */
  writesToRender: number;
  /** The single HTML write a replay would stream, when the run has one. */
  page: FileWrite | null;
  /** Why there is nothing to replay, when there is not. */
  noReplay: string | null;
  replay: StreamReplay | null;
}

/** The instructions a run was given, in the words the other reports use. */
export function protocolName(run: RunResult): string {
  if (run.protocol?.skeletonFirst) return 'skeleton first';
  return run.protocol?.renderEarly === false ? 'not told' : 'told';
}

/**
 * The write that put the finished page on screen in one step, if one did.
 *
 * Only a run whose curve is a step has such a write. A run that built its page
 * in stages already shows what its early bytes looked like, and replaying its
 * first write would describe a page it never meant to be the whole of.
 */
export function describeWrites(run: RunResult): RunWrites {
  const writes = fileWrites(run.agentEvents);
  const ttfrMs = run.curve.ttfnbrMs;
  const before = ttfrMs === null ? [] : writes.filter((w) => w.tMs <= ttfrMs);
  const bytesToRender = before.length ? before.reduce((n, w) => n + w.bytes, 0) : null;
  const base = {
    label: run.label,
    model: run.model ?? null,
    brief: run.brief,
    protocol: protocolName(run),
    ttfrMs,
    bytesToRender,
    rate: bytesToRender !== null && ttfrMs ? bytesToRender / (ttfrMs / 1000) : null,
    writesToRender: before.length,
    replay: null,
  };
  const none = (noReplay: string): RunWrites => ({ ...base, page: null, noReplay });

  if (ttfrMs === null) return none('never rendered');
  if (!before.length) return none('no file write recorded before the first render');
  if (trajectory([run]).runs[0]?.progressive) return none('built in stages already');
  const page = before[before.length - 1]!;
  if (page.content === null) return none('first render came from an edit, not a whole-file write');
  if (!/\.html?$/i.test(page.path)) {
    return none(`${page.path.split(/[\\/]/).pop()} is not HTML, and a truncated source file does not build`);
  }
  return { ...base, page, noReplay: null };
}

/**
 * The same document with its stylesheets moved to the end of the body.
 *
 * A single-file page conventionally opens with its whole stylesheet, and
 * nothing can paint until the browser has passed it. Moving it last changes no
 * byte of the content or the styling and nothing about the finished page. It
 * only changes the order the bytes arrive in. Returns null when there is no
 * stylesheet ahead of the body to move.
 */
export function styleLast(html: string): string | null {
  const bodyAt = html.search(/<body[\s>]/i);
  const head = bodyAt < 0 ? html : html.slice(0, bodyAt);
  const blocks = head.match(/<style[\s>][\s\S]*?<\/style>/gi);
  if (!blocks) return null;
  let stripped = head;
  for (const b of blocks) stripped = stripped.replace(b, '');
  const rest = bodyAt < 0 ? '' : html.slice(bodyAt);
  const moved = blocks.join('\n');
  const closeAt = rest.search(/<\/body>/i);
  return closeAt < 0
    ? stripped + rest + '\n' + moved
    : stripped + rest.slice(0, closeAt) + moved + '\n' + rest.slice(closeAt);
}

/**
 * When a streamed write would have reached a fraction of its bytes.
 *
 * Assumes the bytes arrived at a constant rate between the model starting on
 * the write and the write landing. That is the one modelled step in this
 * report. On a live write traced delta by delta, the bytes were never more than
 * 7% of the write's duration away from that line (docs/FINDINGS.md).
 */
export function streamedAtMs(fraction: number | null, startMs: number, writeMs: number): number | null {
  return fraction === null ? null : startMs + fraction * (writeMs - startMs);
}

// ---------------------------------------------------------------------------
// The report
// ---------------------------------------------------------------------------

/** Pearson's r, or null when either side has no variance to correlate. */
export function correlation(xs: readonly number[], ys: readonly number[]): number | null {
  const n = Math.min(xs.length, ys.length);
  if (n < 3) return null;
  const mx = xs.reduce((a, b) => a + b, 0) / n;
  const my = ys.reduce((a, b) => a + b, 0) / n;
  let sxy = 0;
  let sxx = 0;
  let syy = 0;
  for (let i = 0; i < n; i++) {
    sxy += (xs[i]! - mx) * (ys[i]! - my);
    sxx += (xs[i]! - mx) ** 2;
    syy += (ys[i]! - my) ** 2;
  }
  return sxx === 0 || syy === 0 ? null : sxy / Math.sqrt(sxx * syy);
}

export interface WritesGroup {
  brief: string;
  protocol: string;
  label: string;
  n: number;
  ttfrMs: number | null;
  bytes: number | null;
  rate: number | null;
  /** Runs in this group that were replayed. */
  replayed: number;
  render: number | null;
  reviewable: number | null;
  styleLastRender: number | null;
  styleLastReviewable: number | null;
  streamedRenderMs: number | null;
  streamedReviewableMs: number | null;
  styleLastRenderMs: number | null;
  styleLastReviewableMs: number | null;
}

export interface WritesBrief {
  brief: string;
  protocol: string;
  runs: number;
  /** First render against bytes written: is the ranking the size of the page? */
  ttfrVsBytes: number | null;
  /** First render against seconds per byte: is it how fast the agent writes? */
  ttfrVsSlowness: number | null;
}

export interface WritesReport {
  runs: RunWrites[];
  groups: WritesGroup[];
  briefs: WritesBrief[];
}

const median = (xs: Array<number | null>): number | null => spread(xs).median;

export function writesReport(runs: readonly RunWrites[]): WritesReport {
  const byGroup = new Map<string, RunWrites[]>();
  const byBrief = new Map<string, RunWrites[]>();
  for (const r of runs) {
    const b = `${r.brief}\u0000${r.protocol}`;
    const k = `${b}\u0000${r.label}`;
    byGroup.set(k, [...(byGroup.get(k) ?? []), r]);
    byBrief.set(b, [...(byBrief.get(b) ?? []), r]);
  }

  const groups: WritesGroup[] = [];
  for (const rs of byGroup.values()) {
    const rep = rs.filter((r) => r.replay);
    const at = (pick: (m: StreamReplay) => number | null): Array<number | null> =>
      rep.map((r) => streamedAtMs(pick(r.replay!), r.replay!.startMs, r.replay!.writeMs));
    groups.push({
      brief: rs[0]!.brief,
      protocol: rs[0]!.protocol,
      label: rs[0]!.label,
      n: rs.length,
      ttfrMs: median(rs.map((r) => r.ttfrMs)),
      bytes: median(rs.map((r) => r.bytesToRender)),
      rate: median(rs.map((r) => r.rate)),
      replayed: rep.length,
      render: median(rep.map((r) => r.replay!.asWritten.render)),
      reviewable: median(rep.map((r) => r.replay!.asWritten.reviewable)),
      styleLastRender: median(rep.map((r) => r.replay!.styleLast?.render ?? null)),
      styleLastReviewable: median(rep.map((r) => r.replay!.styleLast?.reviewable ?? null)),
      streamedRenderMs: median(at((m) => m.asWritten.render)),
      streamedReviewableMs: median(at((m) => m.asWritten.reviewable)),
      styleLastRenderMs: median(at((m) => m.styleLast?.render ?? null)),
      styleLastReviewableMs: median(at((m) => m.styleLast?.reviewable ?? null)),
    });
  }
  groups.sort(
    (a, b) =>
      a.brief.localeCompare(b.brief) ||
      a.protocol.localeCompare(b.protocol) ||
      (a.ttfrMs ?? Infinity) - (b.ttfrMs ?? Infinity),
  );

  const briefs: WritesBrief[] = [];
  for (const rs of byBrief.values()) {
    const ok = rs.filter((r) => r.ttfrMs !== null && r.bytesToRender);
    const t = ok.map((r) => r.ttfrMs!);
    briefs.push({
      brief: rs[0]!.brief,
      protocol: rs[0]!.protocol,
      runs: ok.length,
      ttfrVsBytes: correlation(t, ok.map((r) => r.bytesToRender!)),
      ttfrVsSlowness: correlation(t, ok.map((r) => 1 / r.rate!)),
    });
  }
  return { runs: [...runs], groups, briefs };
}

/**
 * Is a ranking on first render mostly a ranking on output length?
 *
 * A strong correlation with size on its own is not enough: slow writers of long
 * pages would show one too. It has to beat the correlation with slowness by a
 * clear margin before the report says so.
 */
export function isSizeLed(b: WritesBrief): boolean {
  return b.ttfrVsBytes !== null && b.ttfrVsBytes > 0.7 && (b.ttfrVsSlowness ?? 0) < b.ttfrVsBytes - 0.3;
}

const secs = (ms: number | null): string => (ms === null ? '--' : `${(ms / 1000).toFixed(1)}s`).padStart(7);
const pct = (f: number | null): string => (f === null ? '--' : `${Math.round(f * 100)}%`).padStart(5);
const kb = (b: number | null): string => (b === null ? '--' : `${(b / 1000).toFixed(1)} kB`).padStart(8);
const r2 = (r: number | null): string => (r === null ? '  --' : (r >= 0 ? '+' : '−') + Math.abs(r).toFixed(2));

export function renderWrites(rep: WritesReport): string {
  const L: string[] = [];
  const n = rep.runs.length;
  L.push('', `  What a first render is made of  (${n} run${n === 1 ? '' : 's'}, medians per agent)`);
  L.push('  ' + '-'.repeat(76));
  L.push('  agent                        runs  first render   written  bytes/s of wait');
  let heading = '';
  for (const g of rep.groups) {
    const h = `${g.brief}, ${g.protocol}`;
    if (h !== heading) {
      heading = h;
      L.push(`  ${h}`);
    }
    L.push(
      `    ${g.label.slice(0, 26).padEnd(27)}${String(g.n).padStart(4)}       ${secs(g.ttfrMs)}  ${kb(g.bytes)}` +
        `  ${g.rate === null ? '--'.padStart(15) : Math.round(g.rate).toString().padStart(15)}`,
    );
  }
  L.push('');
  let sizeLed = false;
  for (const b of rep.briefs) {
    if (b.ttfrVsBytes === null) continue;
    L.push(`    ${b.brief}, ${b.protocol}: first render correlates ${r2(b.ttfrVsBytes)} with bytes written and ` +
      `${r2(b.ttfrVsSlowness)} with seconds per byte  (${b.runs} runs)`);
    if (isSizeLed(b)) sizeLed = true;
  }
  if (sizeLed) {
    L.push('');
    L.push('  ! Where first render tracks bytes written and not seconds per byte, the order');
    L.push('    is mostly how much each agent wrote, not how fast it wrote it. Unless the');
    L.push('    score can tell the longer pages from the shorter ones, that ranking rewards');
    L.push('    writing less.');
  }

  const replayed = rep.groups.filter((g) => g.replayed);
  if (replayed.length) {
    L.push('', '  The same bytes, streamed to disk as the model produced them');
    L.push('  ' + '-'.repeat(76));
    L.push('                                 share of the file before     estimated time, constant rate');
    L.push('  agent                  order   first render  reviewable     first render  reviewable   measured');
    for (const g of replayed) {
      const name = (g.protocol === 'told' ? g.label : `${g.label}, ${g.protocol}`).slice(0, 22).padEnd(23);
      L.push(`  ${name}as written     ${pct(g.render)}       ${pct(g.reviewable)}          ${secs(g.streamedRenderMs)}     ${secs(g.streamedReviewableMs)}    ${secs(g.ttfrMs)}`);
      if (g.styleLastRender !== null) {
        L.push(`  ${' '.repeat(23)}style last     ${pct(g.styleLastRender)}       ${pct(g.styleLastReviewable)}          ${secs(g.styleLastRenderMs)}     ${secs(g.styleLastReviewableMs)}`);
      }
    }
    L.push('');
    L.push('    Shares are measured: the page each agent wrote, cut at that many bytes and');
    L.push('    rendered. Times are estimated, assuming the write\'s bytes arrived at a');
    L.push('    constant rate from the last event before it. "Style last" is the same file');
    L.push('    with its stylesheet moved to the end of the body.');
  }

  const skipped = rep.runs.filter((r) => r.noReplay);
  if (skipped.length) {
    const reasons = new Map<string, number>();
    for (const r of skipped) reasons.set(r.noReplay!, (reasons.get(r.noReplay!) ?? 0) + 1);
    L.push('', `  Not replayed (${skipped.length}):`);
    for (const [why, c] of reasons) L.push(`    ${String(c).padStart(3)}  ${why}`);
  }
  L.push('');
  return L.join('\n');
}
