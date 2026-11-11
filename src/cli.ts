import { parseArgs, promisify, type ParseArgsConfig } from 'node:util';
import { execFile } from 'node:child_process';
import { mkdir, writeFile, readFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadBrief } from './brief.ts';
import { writeJsonAtomic } from './atomic.ts';
import { runBenchmark } from './run.ts';
import {
  ClaudeCodeAdapter, ExecAdapter, ScriptedAdapter, PiAdapter, AntigravityAdapter,
  asksToBypassPermissions, type ClaudeCodeOptions,
} from './adapters/index.ts';
import {
  pickBackend, preflightJudge, NullBackend, DEFAULT_JUDGE, AI_SDK_PROVIDER_NAMES, appliedTemperature,
} from './judge/backends.ts';
import type { JudgeBackend } from './judge/backends.ts';
import { judgeRun } from './judge/judge.ts';
import { judgePairwise } from './judge/pairwise.ts';
import { computeMetrics } from './metrics/curve.ts';
import { renderHtml } from './report/html.ts';
import { renderText } from './report/text.ts';
import { renderCompareText, renderCompareHtml, IncomparableRunsError } from './report/compare.ts';
import { renderLeaderboard, renderLeaderboardText } from './report/leaderboard.ts';
import { renderRace } from './report/race.ts';
import { trajectory, renderTrajectory } from './report/trajectory.ts';
import { describeWrites, styleLast, writeStartMs, writesReport, renderWrites, type RunWrites } from './report/writes.ts';
import {
  buildSegments, inferIntervalMs, renderConcat, ffmpegArgs, resolveShot, writeBlankFrame, timelineSpanMs,
} from './report/video.ts';
import { aggregate, renderAggregate } from './report/aggregate.ts';
import { Progress } from './progress.ts';
import { sampleForRating, ratingSheet, calibrate, type RateItem, type Rating } from './rate.ts';
import { salvageRun } from './salvage.ts';
import { FLOOR_TEMPLATES, floorBrief } from './floor.ts';
import { PortInUseError } from './port.ts';
import type { Adapter, RunResult, ScoredFrame } from './types.ts';

/**
 * Bundled briefs live with the package, not in whatever directory the command
 * was run from, so `p2p briefs` works outside the repository too.
 */
const PKG_ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const BUNDLED_BRIEFS = ['todo-app', 'landing-page', 'static-page', 'ops-dashboard', 'todo-app-scaffolded'];
const bundledBrief = (id: string): string => join(PKG_ROOT, 'briefs', `${id}.json`);

/**
 * Labels end up in path names, and a label is whatever the user typed --
 * `claude-code:claude-opus-5` by default. One definition so a run directory and
 * the aggregate file beside it can never disagree about the spelling.
 */
const slug = (label: string): string => label.replace(/[^\w.-]/g, '_');

/**
 * The file a batch's aggregate is written to, beside its runs.
 *
 * Both parts are slugged: a brief id is only ever checked to be a non-empty
 * string, and `p2p aggregate` reads it back out of result.json unchecked, so
 * neither may be allowed to carry a path separator into a filename.
 */
const aggregateFileName = (brief: string, label: string): string =>
  `aggregate-${slug(brief)}-${slug(label)}.json`;

const USAGE = `
prompt-to-paint -- how long until an agent renders something you can react to

  p2p run      --brief <file> [options]     measure one agent on one brief
  p2p floor    --template <id> [options]    measure the toolchain with no agent
  p2p compare  <result.json...>             rank runs by trajectory and by final score
  p2p aggregate <result.json...>            median and range of repeated runs, grouped
                                            by brief and label -- what --repeat prints,
                                            for runs made in separate invocations
  p2p leaderboard <result.json...>          ranking + every run replayed side by side
  p2p race     <result.json...>             every run as one bar on a shared clock, shaded by score
  p2p video    <runDir> [--out <file>]      replay one run's frames as a real video
  p2p rescore  <runDir> [--judge <provider:model>] [--brief <file>]
                                            re-score saved frames without re-running
  p2p pairwise <runDir...> [--judge <provider:model>]
                                            judge each visible change against the
                                            state it replaced: better, same or worse?
  p2p trajectory <result.json...>           does the curve carry anything that
                                            finalScore and first render do not?
  p2p writes   <result.json...> [--no-replay] [--steps <n>] [--json <file>]
                                            is first render the model's speed or the
                                            size of what it wrote, and what would a
                                            streamed file write have shown sooner?
  p2p rate     <runDir...> [--out <file>]   blinded sheet asking a person which
                                            frames they could give feedback on
  p2p calibrate <ratings.json> <runDir...>  check reviewableThreshold against
                                            those answers, and fit a better one
  p2p salvage  <runDir>                     rebuild result.json for a run whose
                                            process died before it wrote one
  p2p briefs                                list bundled briefs
  p2p floors                                list toolchain-floor templates

Options for run:
  --adapter    claude-code | pi | antigravity | exec | scripted  (default claude-code)
  --model      model passed to the agent
  --label      name for this run in reports      (default: adapter[+model])
  --judge      <provider>:<model> | none         (default ${DEFAULT_JUDGE})
               scored through the AI SDK, e.g. google:gemini-2.5-flash
               (providers: ${AI_SDK_PROVIDER_NAMES.join(' | ')})
  --max-judged cap on model calls per run        (default 60)
               frames beyond it are sampled evenly; the rest forward-fill
  --judge-width  width screenshots are downscaled to before judging (default 1024)
  --out        output directory                  (default runs/)
  --poll       cold-start poll interval in ms    (default 1000)
  --iter-poll  iteration poll interval in ms     (default 250)
  --settle     extra observation after the agent stops, ms (default 15000)
  --command    shell command for --adapter exec; {{PROMPT}} and {{WORKDIR}} are substituted
  --script     JSON timeline file for --adapter scripted
  --no-iterate skip the iteration phase
  --kill-port  free the target port first instead of refusing to run
  --keep-server leave the agent's dev server running after the run
  --quiet-for  end the window after N seconds with nothing changing (default 120, 0 off)
  --stop-after-render  end the window N ms after the app first renders
  --no-render-early    drop the "render something early" clause from the protocol
  --skeleton-first     tell the agent to save a skeleton first, then one section per save
  --headed     show the prober's browser window while the agent works
  --video      record the session to video.webm (Playwright screencast)
  --no-progress  no live status line
  --unsafe     pass --dangerously-skip-permissions to claude-code (non-root sandboxes only)
  --permission-mode <mode>  permission mode for claude-code (default acceptEdits)
  --provider   provider for pi (pi defaults to google)
  --tools      comma-separated tool allowlist for pi
  --effort     low | medium | high, for antigravity
  --print-timeout  agy print timeout (default 30m; agy's own default is 5m)
  --no-add-dir drop the --add-dir that binds the run workdir for antigravity
               (agy works in its own scratch folder without something binding it;
                pair with --agent-arg to try --new-project or --project=<id>)
  --agent-arg  extra argument passed straight through to the agent, repeatable
  --bin        override the agent binary name/path
  --repeat N   run N times and report a median with its full range

Options for floor:
  --template   toolchain template, see "p2p floors"  (default vite-react)
  --port       port the template serves on           (default 5173)
  --horizon    horizon in seconds                    (default 300)
  plus the observation options from run (--out, --poll, --settle, --headed, ...)

Options for rescore:
  --brief      score against this brief   (default: the one the run recorded)
  --judge, --max-judged, --judge-width    as for run

Options for rate:
  --per-run    frames sampled per run, spread across the score range (default 8)
  --out        sheet to write   (default runs/ratings.html)
  --seed       shuffle seed, so a sheet can be rebuilt identically (default 1)

Options for salvage:
  (none) -- reads run.json and frames.ndjson from the run directory. The
  recovered run has the timeline but no latency decomposition, and its scores
  are entity coverage until you follow up with rescore.

Options for video:
  --out        output file; .mp4 or .webm picks the codec (default <runDir>/timeline.mp4)
  --fps        output frame rate                 (default 30)
  --to-horizon hold the last frame to the brief's horizon, so two runs' videos
               are the same length and can be played side by side

Options for race:
  --out        page to write   (default runs/race.html)
  --title      page heading
  --subtitle   one sentence under the heading (default: how many runs were staged)

Options for leaderboard:
  --out        page to write   (default runs/leaderboard.html)
  --title      heading for the page
  --full-horizon  replay and chart the whole horizon, not just the window
               until every run had ended (the AUC covers the horizon either way)

Options for aggregate:
  --out        directory the aggregate-<brief>-<label>.json files go in (default runs/)
`;

/**
 * parseArgs, reporting an unknown or malformed flag as a usage error.
 *
 * Its TypeError carries a stack trace into the terminal and buries the one
 * sentence that matters, which is the name of the flag that was not understood
 * -- exactly when the reader is already looking for the spelling.
 */
function parse<T extends ParseArgsConfig>(config: T): ReturnType<typeof parseArgs<T>> {
  try {
    return parseArgs(config);
  } catch (e) {
    fail(`${(e as Error).message}\n  Run "p2p help" for the options each command takes.`);
  }
}

/** Quote an argument for a command line a person is meant to paste and run. */
const shellQuote = (a: string): string =>
  /^[\w.,:=/-]+$/.test(a) ? a : `'${a.replace(/'/g, "'\\''")}'`;

/**
 * Check the encoded video is as long as the timeline it was built from.
 *
 * A dropped segment does not make ffmpeg fail. The concat demuxer skips inputs
 * whose stream parameters do not match the first one and says nothing, so the
 * video comes out short and every timestamp after the gap is wrong -- which is
 * unnoticeable in a file nobody has measured. The timeline span is known
 * exactly, so this compares against it rather than trusting the encode.
 */
async function assertVideoSpan(
  sh: (f: string, a: string[]) => Promise<{ stdout: string }>,
  out: string,
  spanMs: number,
  fps: number,
): Promise<void> {
  let seconds: number;
  try {
    const { stdout } = await sh('ffprobe', [
      '-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', out,
    ]);
    seconds = Number(stdout.trim());
  } catch {
    // ffprobe usually ships with ffmpeg, but the check is a safety net rather
    // than the job; not having it is not a reason to withhold the video.
    console.log('  note: ffprobe not available, so the video length was not verified.');
    return;
  }
  if (!Number.isFinite(seconds)) return;
  // Rounding to whole output frames is expected; a missing segment is not.
  const slackMs = (2000 / fps) + 250;
  const driftMs = Math.abs(seconds * 1000 - spanMs);
  if (driftMs > slackMs)
    fail(
      `the encoded video is ${seconds.toFixed(2)}s but the timeline is ${(spanMs / 1000).toFixed(2)}s.\n` +
        `  ffmpeg dropped ${(driftMs / 1000).toFixed(2)}s, so every timestamp after the gap is wrong.\n` +
        `  This is usually a frame whose pixel format differs from the rest; compare them with\n` +
        `  ffprobe -show_entries stream=pix_fmt,width,height on the files in the concat script.`,
    );
}

/** Print a usage error and exit, without a stack trace the user cannot act on. */
function fail(msg: string): never {
  console.error(`\n  error: ${msg}\n`);
  process.exit(1);
}

/**
 * Resolve --judge, reporting a bad one as a usage error.
 *
 * pickBackend throws for a judge it cannot serve -- an unqualified model, a
 * missing key -- and every one of those is something the user types, not a bug
 * they can act on a stack trace for.
 */
function judgeBackendFor(judge: string | undefined): JudgeBackend {
  try {
    return pickBackend(judge);
  } catch (e) {
    fail((e as Error).message);
  }
}

/**
 * Prove the judge answers before committing to a run.
 *
 * `pickBackend` can only check what was typed: a provider it knows, a key in
 * the environment. Whether the model id behind it exists is something only the
 * provider can say, and it says it in milliseconds. Without this, a judge named
 * `google:gemini-3.5-flash-low` -- a plausible-looking id that no provider
 * serves -- is accepted, the agent works for fifteen minutes, and the scoring
 * pass then fails on every frame. The run is not lost, but the answer to "is
 * this judge real" arrives about as late as it possibly could.
 */
async function assertJudgeUsable(backend: JudgeBackend): Promise<void> {
  if (!backend.model) return;
  const problem = await preflightJudge(backend);
  if (!problem) return;
  fail(
    `the judge "${backend.model}" did not answer a test request.\n\n` +
      `  ${problem.split('\n').join('\n  ')}\n\n` +
      `  The provider was sent that model id exactly as written, so a typo, a model that has\n` +
      `  been renamed, and one your key cannot reach all look like this. Check the id against\n` +
      `  the provider's model list, or pass --judge none to measure without scoring.`,
  );
}

/**
 * A numeric flag, or a usage error naming it.
 *
 * `Number(undefined)` is NaN and NaN flows through every comparison as false,
 * so a mistyped `--max-judged` used to disable the cap rather than complain.
 */
function num(name: string, raw: string | undefined, min = 1): number | undefined {
  if (raw === undefined) return undefined;
  const v = Number(raw);
  if (!Number.isInteger(v) || v < min)
    fail(`--${name} must be a whole number of at least ${min}, got "${raw}"`);
  return v;
}

/**
 * Read a run's result.json, or say what to do instead.
 *
 * A missing result.json used to surface as an ENOENT on a path, which says
 * nothing about the two quite different situations behind it: a directory that
 * was never a run, and a run whose process died before it could write itself
 * out. The second is recoverable, and the frame log sitting right beside the
 * missing file is how you can tell.
 */
async function readResultOrExplain(runDir: string): Promise<string> {
  const resultPath = join(runDir, 'result.json');
  try {
    return await readFile(resultPath, 'utf8');
  } catch (e) {
    if (existsSync(join(runDir, 'frames.ndjson')))
      fail(
        `${resultPath} does not exist, but this run's frame log does.\n` +
          `  The run was interrupted before it wrote its result. Recover the timeline with:\n` +
          `    p2p salvage ${runDir}`,
      );
    fail(
      `could not read ${resultPath}: ${(e as Error).message}\n` +
        `  This command takes a run directory, the one holding result.json and frames/.`,
    );
  }
}

/** Parse argv, dispatch the subcommand, and write whatever reports it produces. */
async function main(): Promise<void> {
  const cmd = process.argv[2];
  const argv = process.argv.slice(3);
  if (!cmd || cmd === '--help' || cmd === '-h' || cmd === 'help') {
    console.log(USAGE);
    return;
  }

  if (cmd === 'briefs') {
    for (const id of BUNDLED_BRIEFS) {
      const b = await loadBrief(bundledBrief(id));
      console.log(`  ${id.padEnd(16)} ${b.title}  (horizon ${b.horizonSec}s, ${b.rubric.length} criteria)`);
    }
    return;
  }
  if (cmd === 'floors') {
    for (const t of Object.values(FLOOR_TEMPLATES)) console.log(`  ${t.id.padEnd(14)} ${t.description}`);
    return;
  }

  if (cmd === 'compare') {
    const files = argv.filter((a) => !a.startsWith('-'));
    if (!files.length) fail('compare needs at least one result.json');
    const runs: RunResult[] = [];
    for (const f of files) runs.push(JSON.parse(await readFile(f, 'utf8')) as RunResult);
    console.log(renderCompareText(runs));
    const out = resolve('runs', 'compare.html');
    await mkdir(resolve('runs'), { recursive: true });
    await writeFile(out, renderCompareHtml(runs));
    console.log(`  comparison page: ${out}\n`);
    return;
  }

  if (cmd === 'aggregate') {
    // The same summary `--repeat` prints, for runs that did not come from one
    // invocation. A measurement worth publishing is more repeats than one
    // sitting produces, spread over days and machines, and until now the only
    // way to get a median and range over them was to have run them all at once.
    const { values: flags, positionals: files } = parse({
      args: argv,
      allowPositionals: true,
      options: { out: { type: 'string' } },
    });
    if (!files.length) fail('aggregate needs at least one result.json');
    // Grouped by brief and label, which is what one `--repeat` holds constant.
    // Two labels are two agents, and a median across them is a number about
    // nothing; `p2p compare` is the command that puts them side by side.
    const groups = new Map<string, RunResult[]>();
    for (const f of files) {
      const r = JSON.parse(await readFile(f, 'utf8')) as RunResult;
      const key = `${r.brief}\u0000${r.label}`;
      groups.set(key, [...(groups.get(key) ?? []), r]);
    }
    const outRoot = resolve(flags.out ?? 'runs');
    await mkdir(outRoot, { recursive: true });
    // Named before anything is written. The brief id and the label both come
    // out of result.json unchecked, so each is reduced to a filename-safe slug
    // -- a brief called `x/../y` must not name a path -- and a slug is lossy:
    // two labels that differ only in characters it strips would take the same
    // file, and the second group would silently overwrite the first.
    const named = [...groups.values()].map((runs) => {
      const agg = aggregate(runs);
      return { agg, path: join(outRoot, aggregateFileName(agg.brief, agg.label)) };
    });
    const byPath = new Map<string, string[]>();
    for (const { agg, path } of named) byPath.set(path, [...(byPath.get(path) ?? []), agg.label]);
    for (const [path, labels] of byPath) {
      if (labels.length > 1)
        fail(
          `labels ${labels.map((l) => `"${l}"`).join(' and ')} would both be written to ${path}: they differ ` +
            'only in characters a filename cannot carry. Re-label one of them (p2p rescore keeps the label; ' +
            'edit "label" in its result.json).',
        );
    }
    for (const { agg, path } of named) {
      await writeJsonAtomic(path, agg);
      console.log(renderAggregate(agg));
      console.log(`  aggregate: ${path}\n`);
    }
    if (groups.size > 1)
      console.log(
        `  ${groups.size} groups: runs were pooled by brief and label, never across them.\n` +
          '  To rank the groups against each other, use p2p compare.\n',
      );
    return;
  }

  if (cmd === 'leaderboard') {
    // Positionals, not "every argument that does not start with a dash": the
    // latter also collects option *values*, so `--title "Two agents"` was read
    // as three more result files.
    const { values: flags, positionals: files } = parse({
      args: argv,
      allowPositionals: true,
      options: { out: { type: 'string' }, title: { type: 'string' }, 'full-horizon': { type: 'boolean' } },
    });
    if (!files.length) fail('leaderboard needs at least one result.json');
    const runs: RunResult[] = [];
    const runDirs: string[] = [];
    for (const f of files) {
      runs.push(JSON.parse(await readFile(f, 'utf8')) as RunResult);
      // Frames and report.html sit beside the result they belong to, and the
      // page links to both relatively, so it keeps working when the whole
      // runs/ directory is copied somewhere else.
      runDirs.push(dirname(resolve(f)));
    }
    console.log(renderLeaderboardText(runs));
    const out = resolve(flags.out ?? join('runs', 'leaderboard.html'));
    await mkdir(dirname(out), { recursive: true });
    await writeFile(out, renderLeaderboard(runs, out, { title: flags.title, runDirs, fullHorizon: flags['full-horizon'] }));
    console.log(`  leaderboard: ${out}\n`);
    return;
  }

  if (cmd === 'race') {
    const { values: flags, positionals: files } = parse({
      args: argv,
      allowPositionals: true,
      options: { out: { type: 'string' }, title: { type: 'string' }, subtitle: { type: 'string' } },
    });
    if (!files.length) fail('race needs at least one result.json');
    const runs: RunResult[] = [];
    for (const f of files) runs.push(JSON.parse(await readFile(f, 'utf8')) as RunResult);
    const out = resolve(flags.out ?? join('runs', 'race.html'));
    await mkdir(dirname(out), { recursive: true });
    await writeFile(out, renderRace(runs, { title: flags.title, subtitle: flags.subtitle }));
    console.log(`  race: ${out}\n`);
    return;
  }

  if (cmd === 'trajectory') {
    // The metric's self-check: a curve is only worth integrating if it has a
    // shape the endpoints do not already give you.
    const files = argv.filter((a) => !a.startsWith('-'));
    if (!files.length) fail('trajectory needs at least one result.json');
    const runs: RunResult[] = [];
    for (const file of files) runs.push(JSON.parse(await readFile(file, 'utf8')) as RunResult);
    console.log(renderTrajectory(trajectory(runs)));
    return;
  }

  if (cmd === 'writes') {
    // What a first render is made of: how much the agent wrote, how fast, and
    // how much of that file had to exist before a browser could show anything.
    const { values: flags, positionals: files } = parse({
      args: argv,
      allowPositionals: true,
      options: {
        brief: { type: 'string' },
        steps: { type: 'string' },
        json: { type: 'string' },
        'no-replay': { type: 'boolean' },
      },
    });
    if (!files.length) fail('writes needs at least one result.json');
    const steps = Number(flags.steps ?? 100);
    if (!Number.isInteger(steps) || steps < 2 || steps > 1000) fail('--steps must be a whole number from 2 to 1000');
    const described: Array<{ run: RunResult; w: RunWrites }> = [];
    for (const file of files) {
      const run = JSON.parse(await readFile(file, 'utf8')) as RunResult;
      described.push({ run, w: describeWrites(run) });
    }
    const toReplay = flags['no-replay'] ? [] : described.filter((d) => d.w.page);
    if (toReplay.length) {
      const { chromium } = await import('playwright');
      const { findChromium } = await import('./probe/browser.ts');
      const { replayPrefixes } = await import('./probe/replay.ts');
      const browser = await chromium.launch({ executablePath: findChromium() });
      try {
        let done = 0;
        for (const { run, w } of toReplay) {
          process.stderr.write(`\r  replaying ${++done}/${toReplay.length}`);
          const briefPath = flags.brief || run.briefPath || bundledBrief(run.brief);
          let brief;
          try {
            brief = await loadBrief(existsSync(briefPath) ? briefPath : bundledBrief(run.brief));
          } catch (e) {
            w.noReplay = `could not load its brief (${(e as Error).message.split('\n')[0]}); pass --brief`;
            w.page = null;
            continue;
          }
          const page = await browser.newPage({ viewport: run.viewport });
          try {
            const html = w.page!.content!;
            const reordered = styleLast(html);
            w.replay = {
              path: w.page!.path,
              bytes: w.page!.bytes,
              startMs: writeStartMs(run.agentEvents, w.page!.tMs),
              writeMs: w.page!.tMs,
              asWritten: await replayPrefixes(page, html, brief.entities, brief.reviewableThreshold, steps),
              styleLast: reordered === null
                ? null
                : await replayPrefixes(page, reordered, brief.entities, brief.reviewableThreshold, steps),
            };
          } finally {
            await page.close();
          }
        }
        process.stderr.write('\r' + ' '.repeat(40) + '\r');
      } finally {
        await browser.close();
      }
    }
    const report = writesReport(described.map((d) => d.w));
    console.log(renderWrites(report));
    if (flags.json) {
      // The page source is in result.json already; a second copy per run here
      // would be most of the file.
      const lean = { ...report, runs: report.runs.map((r) => ({ ...r, page: r.page ? { ...r.page, content: null } : null })) };
      await writeJsonAtomic(resolve(flags.json), lean);
      console.log(`  writes: ${resolve(flags.json)}\n`);
    }
    return;
  }

  if (cmd === 'rate') {
    // Builds the instrument that checks `reviewableThreshold` against people.
    // The sheet is blinded: no scores, no labels, no timestamps reach it.
    const { values: flags, positionals: dirs } = parse({
      args: argv,
      allowPositionals: true,
      options: { out: { type: 'string' }, 'per-run': { type: 'string' }, seed: { type: 'string' } },
    });
    if (!dirs.length) fail('rate needs at least one run directory');
    const perRun = Number(flags['per-run'] ?? 8);
    if (!Number.isFinite(perRun) || perRun < 2) fail('--per-run must be at least 2');
    const items: RateItem[] = [];
    let briefPrompt = '';
    const briefs = new Set<string>();
    for (const d of dirs) {
      const r = JSON.parse(await readFile(join(d, 'result.json'), 'utf8')) as RunResult;
      briefs.add(r.brief);
      if (!briefPrompt && r.briefPath) {
        // Best effort: a run whose brief has since moved still rates fine, the
        // sheet just cannot show the rater what was asked for.
        try {
          briefPrompt = (await loadBrief(r.briefPath)).prompt;
        } catch { /* fall through to the note below */ }
      }
      for (const f of sampleForRating(r, perRun)) {
        items.push({
          runId: r.runId,
          index: f.index,
          tMs: f.tMs,
          dataUri: `data:image/png;base64,${(await readFile(f.screenshotPath!)).toString('base64')}`,
        });
      }
    }
    // One sheet shows one brief at the top and asks whether each frame meets
    // it. Frames from a second brief would be judged against requirements they
    // were never given, and the answers would look exactly like real ones --
    // the same failure `p2p compare` refuses for rankings. `runs/*/` is the
    // natural way to type this, so it has to be caught rather than documented.
    if (briefs.size > 1) {
      fail(
        `cannot build one rating sheet from runs of different briefs (${[...briefs].join(', ')}): the sheet ` +
          'shows a rater one brief and asks whether each frame meets it, so frames from another brief would ' +
          'be rated against requirements nobody showed them. Build one sheet per brief.',
      );
    }
    if (!items.length) fail('no frames with screenshots in those runs');
    const out = resolve(flags.out ?? join('runs', 'ratings.html'));
    await mkdir(dirname(out), { recursive: true });
    await writeFile(out, ratingSheet(items, briefPrompt || '(the brief could not be loaded from this run)', Number(flags.seed ?? 1)));
    console.log(`\n  rating sheet: ${out}`);
    console.log(`  ${items.length} frames from ${dirs.length} run(s), blinded and shuffled.`);
    console.log('  Send it to a person, get ratings.json back, then:\n');
    console.log(`    npm run p2p -- calibrate ratings.json ${dirs.join(' ')}\n`);
    return;
  }

  if (cmd === 'calibrate') {
    const { positionals } = parse({ args: argv, allowPositionals: true, options: {} });
    const [ratingsPath, ...dirs] = positionals;
    if (!ratingsPath || !dirs.length) fail('calibrate needs <ratings.json> and at least one run directory');
    const ratings = JSON.parse(await readFile(ratingsPath, 'utf8')) as Rating[];
    const frames = new Map<string, ScoredFrame>();
    const briefs = new Set<string>();
    let threshold: number | null = null;
    for (const d of dirs) {
      const r = JSON.parse(await readFile(join(d, 'result.json'), 'utf8')) as RunResult;
      briefs.add(r.brief);
      for (const f of r.frames) frames.set(`${r.runId}:${f.index}`, f);
      if (threshold === null && r.briefPath) {
        try {
          threshold = (await loadBrief(r.briefPath)).reviewableThreshold;
        } catch { /* reported as unknown below */ }
      }
    }
    // `reviewableThreshold` belongs to a brief. Fitting one number across
    // several fits it to none of them, and the agreement rate would average
    // scores that were never on one scale -- the brief's own rubric decides
    // what a 0.6 means.
    if (briefs.size > 1) {
      fail(
        `cannot calibrate across runs of different briefs (${[...briefs].join(', ')}): reviewableThreshold is ` +
          'a property of one brief and its rubric, so a threshold fitted across several describes none of ' +
          'them. Calibrate one brief at a time.',
      );
    }
    if (threshold === null) fail('could not load the brief from any of those runs, so there is no threshold to check');
    const c = calibrate(ratings, frames, threshold);
    if (!c.n) fail('none of those ratings matched a frame in those runs');
    const pct = (x: number): string => `${(x * 100).toFixed(0)}%`;
    console.log(`\n  Human validation of "reviewable"  (${c.n} rated frames)`);
    console.log('  ----------------------------------------------------------------');
    console.log(`    called reviewable by a person     ${pct(c.humanRate)}`);
    console.log(`    threshold in the brief            ${c.currentThreshold.toFixed(2)}  ->  agrees ${pct(c.currentAgreement)}`);
    console.log(`    best threshold for this data      ${c.bestThreshold.toFixed(2)}  ->  agrees ${pct(c.bestAgreement)}`);
    if (c.unmatched) console.log(`    ! ${c.unmatched} rating(s) matched no frame and were dropped`);
    if (c.n < 30) {
      console.log('\n    ! Too few ratings to fit a threshold on. This is the shape of the');
      console.log('      answer, not the answer: a best threshold read off a handful of');
      console.log('      frames is fitted to those frames.');
    }
    console.log('');
    return;
  }

  if (cmd === 'salvage') {
    const { positionals } = parse({ args: argv, allowPositionals: true, options: {} });
    const dir = positionals[0];
    if (!dir) fail('salvage needs a run directory');
    const runDir = resolve(dir);
    const resultPath = join(runDir, 'result.json');
    if (existsSync(resultPath))
      fail(
        `${resultPath} already exists, so this run wrote itself out and there is nothing to salvage.\n` +
          `  To re-score it instead, run: p2p rescore ${dir}`,
      );
    let out;
    try {
      out = await salvageRun(runDir);
    } catch (e) {
      fail((e as Error).message);
    }
    await writeJsonAtomic(resultPath, out.result);
    await writeFile(join(runDir, 'report.html'), renderHtml(out.result, runDir));
    console.log(renderText(out.result));
    console.log(`  recovered ${out.frameCount} frames into ${resultPath}`);
    console.log(`  report: ${join(runDir, 'report.html')}`);
    console.log(`  next:   p2p rescore ${dir}   (to score these frames with a judge)\n`);
    return;
  }

  if (cmd === 'video') {
    const { values: flags, positionals } = parse({
      args: argv,
      allowPositionals: true,
      options: { out: { type: 'string' }, fps: { type: 'string' }, 'to-horizon': { type: 'boolean' } },
    });
    const dir = positionals[0];
    if (!dir) fail('video needs a run directory');
    const runDir = resolve(dir);
    const result = JSON.parse(await readResultOrExplain(runDir)) as RunResult;

    const fps = Number(flags.fps ?? 30);
    if (!Number.isFinite(fps) || fps <= 0) fail(`--fps must be a positive number, got "${flags.fps}"`);

    // A screenshot that is not where the result says it is becomes a blank
    // frame, which is indistinguishable from a deliberately blank one, so it is
    // counted rather than quietly substituted.
    let missing = 0;
    const segments = buildSegments(result.frames, {
      tailMs: inferIntervalMs(result.frames),
      holdToMs: flags['to-horizon'] ? result.curve.horizonMs : null,
    }).map((seg) => {
      if (!seg.src) return seg;
      const found = resolveShot(runDir, seg.src);
      if (!found) missing++;
      return { ...seg, src: found };
    });

    if (!segments.length) fail(`no frames recorded in ${join(runDir, 'result.json')}`);
    const anyShot = segments.find((seg) => seg.src)?.src;
    if (!anyShot)
      fail(
        `none of this run's screenshots are on disk. result.json records absolute paths, so\n` +
          `  moving runs/ breaks them; frames/ must sit beside result.json.`,
      );
    if (missing)
      console.log(`  ! ${missing} of ${segments.length} segments have no screenshot on disk; they show blank.`);

    const blankPath = join(runDir, 'timeline-blank.png');
    if (segments.some((seg) => !seg.src)) await writeBlankFrame(blankPath, anyShot);
    const concatPath = join(runDir, 'timeline.concat');
    await writeFile(concatPath, renderConcat(segments, blankPath));

    const out = resolve(flags.out ?? join(runDir, 'timeline.mp4'));
    await mkdir(dirname(out), { recursive: true });
    const args = ffmpegArgs(concatPath, out, fps);
    const spanMs = timelineSpanMs(segments);
    console.log(
      `  ${result.frames.length} observations over ${(spanMs / 1000).toFixed(1)}s -> ${segments.length} segments`,
    );

    const sh = promisify(execFile);
    try {
      await sh('ffmpeg', ['-version']);
    } catch {
      // The timeline is the hard part and it is already written, so say exactly
      // how to finish rather than throwing the work away.
      console.error(
        `\n  error: ffmpeg is not on PATH, so nothing was encoded.\n` +
          `  The timeline is written; finish it with:\n\n` +
          `    ffmpeg ${args.map(shellQuote).join(' ')}\n`,
      );
      process.exit(1);
    }
    try {
      await sh('ffmpeg', args, { maxBuffer: 1 << 24 });
    } catch (e) {
      const err = e as { stderr?: string };
      fail(`ffmpeg failed:\n${(err.stderr ?? String(e)).trim().split('\n').slice(-8).join('\n')}`);
    }
    await assertVideoSpan(sh, out, spanMs, fps);
    console.log(`  video: ${out}\n`);
    return;
  }

  const { values, positionals } = parse({
    args: argv,
    allowPositionals: true,
    options: {
      brief: { type: 'string' }, adapter: { type: 'string' }, model: { type: 'string' },
      label: { type: 'string' }, judge: { type: 'string' },
      out: { type: 'string' }, poll: { type: 'string' }, 'iter-poll': { type: 'string' },
      settle: { type: 'string' }, command: { type: 'string' }, script: { type: 'string' },
      template: { type: 'string' }, port: { type: 'string' }, horizon: { type: 'string' },
      'no-iterate': { type: 'boolean' }, unsafe: { type: 'boolean' },
      'kill-port': { type: 'boolean' }, 'keep-server': { type: 'boolean' },
      repeat: { type: 'string' }, 'permission-mode': { type: 'string' },
      provider: { type: 'string' }, tools: { type: 'string' }, effort: { type: 'string' },
      'print-timeout': { type: 'string' }, bin: { type: 'string' },
      'no-add-dir': { type: 'boolean' }, 'agent-arg': { type: 'string', multiple: true },
      'max-judged': { type: 'string' }, 'judge-width': { type: 'string' },
      'quiet-for': { type: 'string' }, 'stop-after-render': { type: 'string' },
      'no-render-early': { type: 'boolean' }, 'skeleton-first': { type: 'boolean' }, headed: { type: 'boolean' },
      video: { type: 'boolean' }, 'no-progress': { type: 'boolean' },
      title: { type: 'string' },
    },
  });

  if (cmd === 'pairwise') {
    // Every run directory given, each judged on its own: the comparisons are
    // within a run, so there is nothing to pool and no reason to refuse a set.
    if (!positionals.length) fail('pairwise needs at least one run directory');
    const backend = judgeBackendFor(values.judge);
    await assertJudgeUsable(backend);
    for (const dir of positionals) {
      const prev = JSON.parse(await readResultOrExplain(dir)) as RunResult;
      const briefPath = values.brief || prev.briefPath || bundledBrief(prev.brief);
      const brief = await loadBrief(briefPath);
      const pairwise = await judgePairwise(prev, brief, {
        backend,
        maxImageWidth: num('judge-width', values['judge-width'], 256),
      });
      await writeJsonAtomic(join(dir, 'result.json'), { ...prev, pairwise });
      const n = (v: string): number => pairwise.steps.filter((s) => s.verdict === v).length;
      const flips = pairwise.steps.filter((s) => s.inconsistent).length;
      console.log(
        `  ${prev.label || prev.adapter}  ${pairwise.steps.length} change(s) after first render: ` +
          `${n('better')} better, ${n('same')} same, ${n('worse')} worse` +
          (flips ? `  (${flips} flipped with the order shown, counted as same)` : '') +
          `   ${dir}`,
      );
      for (const w of pairwise.warnings) console.log(`    ! ${w}`);
    }
    return;
  }

  if (cmd === 'rescore') {
    // Positionals, not "the first argument without a dash": that one also
    // matches option *values*, so `rescore --judge google:gemini-2.5-flash
    // runs/x` read the judge as the run directory and went looking for
    // `google:gemini-2.5-flash/result.json`. The same mistake was fixed in
    // `leaderboard` above; this is the one that was missed, and re-scoring with
    // a second judge is the main reason to run this command at all.
    const dir = positionals[0];
    if (!dir) fail('rescore needs a run directory');
    const resultPath = join(dir, 'result.json');
    const prev = JSON.parse(await readResultOrExplain(dir)) as RunResult;
    // Prefer an explicit --brief, then the path the run recorded, then the
    // bundled brief of that id.
    //
    // `||`, not `??`: a result records an empty briefPath when the run had none
    // to record -- every `p2p floor` run, and anything driving runBenchmark
    // directly -- and `??` only falls through null, so rescoring one of those
    // called loadBrief('') and died on an ENOENT for the empty path.
    const briefPath = values.brief || prev.briefPath || bundledBrief(prev.brief);
    let brief;
    try {
      brief = await loadBrief(briefPath);
    } catch (e) {
      fail(
        `could not load the brief at ${briefPath}: ${(e as Error).message}\n` +
          `  This run does not record a brief path, and "${prev.brief}" is not bundled.\n` +
          `  Pass --brief <file> to say what to score it against.`,
      );
    }
    const backend = judgeBackendFor(values.judge);
    await assertJudgeUsable(backend);
    // Only the cold-start frames are scored, exactly as during the run. A
    // result written before phases existed has none tagged, so fall back to the
    // window the curve recorded; without that, rescoring an old run would judge
    // its iteration frames against the cold-start rubric and quietly move AUC.
    const isCold = (f: ScoredFrame): boolean =>
      f.phase ? f.phase === 'cold' : f.tMs <= prev.curve.runEndMs;
    const judged = await judgeRun(prev.frames.filter(isCold), brief, {
      backend,
      maxJudged: num('max-judged', values['max-judged'], 2),
      maxImageWidth: num('judge-width', values['judge-width'], 256),
    });
    const next: RunResult = {
      ...prev,
      // Spreading prev would keep the old brief id and path, so the report
      // would name the wrong rubric and a later rescore would reload the brief
      // this one just replaced.
      brief: brief.id,
      briefPath,
      // Warnings from the previous scoring pass are stale; keep the ones about
      // the run itself. Without this a rescore silently inherits the old
      // judge's verdict about itself and hides fresh failures.
      warnings: [...prev.warnings.filter((w) => !w.startsWith('judge:')), ...judged.warnings],
      // Re-scored cold frames, then the iteration frames untouched: they were
      // never judged, and dropping them here would undo the run's own record of
      // what happened after the window closed.
      frames: [
        ...judged.frames.map((f): ScoredFrame => ({ ...f, phase: 'cold' })),
        ...prev.frames.filter((f) => !isCold(f)).map((f): ScoredFrame => ({ ...f, phase: 'iteration' })),
      ],
      judge: {
        backend: backend.name,
        model: backend.model,
        framesJudged: judged.framesJudged,
        degraded: judged.degraded,
        temperature: appliedTemperature(backend),
      },
      curve: computeMetrics(judged.frames, {
        horizonMs: brief.horizonSec * 1000,
        runEndMs: prev.curve.runEndMs,
        reviewableThreshold: brief.reviewableThreshold,
      }),
    };
    await writeJsonAtomic(resultPath, next);
    await writeFile(join(dir, 'report.html'), renderHtml(next, dir));
    console.log(renderText(next));
    return;
  }

  let brief;
  let makeAdapter: () => Adapter;
  let label = values.label ?? '';
  let floorTemplateId = '';

  if (cmd === 'floor') {
    const t = FLOOR_TEMPLATES[values.template ?? 'vite-react'];
    if (!t) fail(`unknown floor template "${values.template}". Try: ${Object.keys(FLOOR_TEMPLATES).join(', ')}`);
    const port = Number(values.port ?? 5173);
    brief = floorBrief(t, port, Number(values.horizon ?? 300));
    makeAdapter = () => new ExecAdapter({ command: t.script.replaceAll('{{PORT}}', String(port)) });
    label ||= `floor:${t.id}`;
    floorTemplateId = t.id;
  } else if (cmd === 'run') {
    if (!values.brief) fail('run needs --brief <file>');
    if (values['skeleton-first'] && values['no-render-early'])
      fail('--skeleton-first already replaces the render-early clause; drop --no-render-early');
    brief = await loadBrief(values.brief);
    const kind = values.adapter ?? 'claude-code';
    if (kind === 'claude-code') {
      // The CLI refuses to bypass permissions when running as root, and the
      // resulting failure is opaque: the agent exits instantly and the run
      // looks like an agent that simply built nothing.
      //
      // `--permission-mode bypassPermissions` is the same request by another
      // name, as is either spelling forwarded through `--agent-arg`, and the
      // binary refuses all of them by the same check. Verified as root: it
      // prints the --dangerously-skip-permissions refusal and exits 1 in under
      // a second, having built nothing, whichever one asked for it.
      //
      // Built once and handed to both the guard and the adapter, so what is
      // checked is exactly what is run.
      const claudeOpts: ClaudeCodeOptions = {
        // `--bin` and `--agent-arg` are documented for every agent and were
        // wired only to antigravity, so both were accepted here and silently
        // dropped. A flag that does nothing is worse than one that errors: the
        // run it was meant to configure happens anyway, looks ordinary, and
        // answers a question nobody asked.
        bin: values.bin,
        model: values.model,
        skipPermissions: values.unsafe,
        permissionMode: values['permission-mode'],
        extraArgs: values['agent-arg'],
      };
      if (asksToBypassPermissions(claudeOpts) && process.getuid?.() === 0) {
        fail(
          'the Claude Code CLI refuses --dangerously-skip-permissions as root.\n' +
            '  Run the harness as a non-root user in your sandbox, or pass\n' +
            '  --permission-mode acceptEdits for briefs that only need file writes\n' +
            '  (an agent that must run shell commands will stall on approval).\n' +
            '  Passing it through --agent-arg reaches the same check in the agent.',
        );
      }
      makeAdapter = () => new ClaudeCodeAdapter(claudeOpts);
      label ||= values.model ? `claude-code:${values.model}` : 'claude-code';
      if (!values.unsafe && !values['permission-mode'])
        console.log('  note: running with --permission-mode acceptEdits. An agent that needs to run\n' +
                    '        commands will stall on approval. Use --unsafe in a non-root sandbox.');
    } else if (kind === 'pi') {
      makeAdapter = () => new PiAdapter({
        bin: values.bin,
        provider: values.provider,
        model: values.model,
        tools: values.tools,
        extraArgs: values['agent-arg'],
      });
      label ||= values.model ? `pi:${values.model}` : 'pi';
      if (!values.model)
        console.log('  note: pi defaults to the google provider. Pass --provider and --model\n' +
                    '        for a reproducible run.');
    } else if (kind === 'antigravity') {
      makeAdapter = () => new AntigravityAdapter({
        bin: values.bin,
        model: values.model,
        effort: values.effort,
        skipPermissions: values.unsafe,
        printTimeout: values['print-timeout'],
        addDir: !values['no-add-dir'],
        extraArgs: values['agent-arg'],
      });
      label ||= values.model ? `antigravity:${values.model}` : 'antigravity';
      if (!values.unsafe)
        console.log('  note: agy soft-denies tools needing approval. Without --unsafe the agent\n' +
                    '        cannot write files or run commands.');
      if (values['no-add-dir'] && !values['agent-arg']?.length)
        console.log('  note: --no-add-dir with no --agent-arg leaves the workdir unbound, so agy will\n' +
                    '        work in its own scratch folder and the run directory will be empty.');
    } else if (kind === 'exec') {
      if (!values.command) fail('--adapter exec needs --command');
      // Captured outside the closure: the narrowing from fail() (which returns
      // never) does not survive into a deferred factory.
      const command = values.command;
      makeAdapter = () => new ExecAdapter({ command });
      label ||= 'exec';
    } else if (kind === 'scripted') {
      if (!values.script) fail('--adapter scripted needs --script <timeline.json>');
      const spec = JSON.parse(await readFile(values.script, 'utf8'));
      makeAdapter = () => new ScriptedAdapter(spec);
      label ||= 'scripted';
    } else {
      fail(`unknown adapter "${kind}"`);
    }
  } else {
    fail(`unknown command "${cmd}". Run "p2p help".`);
  }

  const judgeBackend = cmd === 'floor'
    ? new NullBackend()
    : judgeBackendFor(values.judge);

  // Before the run, not after it. A judge is minutes of agent work away from
  // being called for the first time, and every reason it might not work is
  // knowable now.
  await assertJudgeUsable(judgeBackend);
  if (judgeBackend.model) console.log(`  judge:   ${judgeBackend.model} (answered a test request)`);

  const outRoot = values.out ?? 'runs';
  const repeats = Math.max(1, num('repeat', values.repeat) ?? 1);
  const results: RunResult[] = [];
  // Repeats that threw before they produced a result, with why.
  //
  // A run can fail to *start* -- the port is taken, the browser will not
  // launch, the run directory cannot be written -- and that used to end the
  // whole batch: repeat 3 of 10 threw, the process exited, and the two results
  // already on disk never got their aggregate while the seven still to run
  // never happened. One bad repeat is one lost data point, not seven.
  const failedRepeats: Array<{ run: number; error: string }> = [];

  for (let i = 0; i < repeats; i++) {
    const runDir = resolve(
      outRoot,
      `${brief.id}-${slug(label)}-${Date.now().toString(36)}${repeats > 1 ? `-r${i + 1}` : ''}`,
    );
    await mkdir(runDir, { recursive: true });
    if (repeats > 1) console.log(`\n  === run ${i + 1} of ${repeats} ===`);
    console.log(`  run dir: ${runDir}`);

    // A run is minutes of an agent working somewhere else. Without this the CLI
    // printed nothing until it was over, and the only way to tell a run in
    // progress from a hung one was to tail agent.log in another terminal.
    const progress = values['no-progress'] ? null : new Progress(brief.horizonSec * 1000);
    progress?.start();

    let result: RunResult;
    try {
      result = await runBenchmark({
        brief,
        briefPath: cmd === 'run' ? values.brief : undefined,
        // Recorded on the result so a run stays attributable after `--label`
        // has renamed it to whatever the caller found convenient that day.
        model: values.model ?? null,
        // A fresh instance per repeat: adapters accumulate per-run state (the
        // Antigravity one records what it learned about the stream), and reusing
        // one would let an earlier repeat decide a later repeat's fidelity.
        adapter: makeAdapter(),
        runDir,
        label,
        judgeBackend,
        pollMs: values.poll ? Number(values.poll) : undefined,
        iterationPollMs: values['iter-poll'] ? Number(values['iter-poll']) : undefined,
        settleMs: values.settle ? Number(values.settle) : undefined,
        skipIterations: values['no-iterate'] || cmd === 'floor',
        // The `static` floor template writes one HTML file and serves it with
        // python: it is the no-toolchain control, so it has no install phase to
        // miss. Every other template is a package manager by definition.
        expectsToolchain: cmd === 'floor' ? floorTemplateId !== 'static' : undefined,
        killPort: values['kill-port'],
        // A control run has no agent turn to wait for: its dev server runs forever.
        stopAfterRenderMs:
          values['stop-after-render'] !== undefined
            ? Number(values['stop-after-render'])
            : cmd === 'floor' ? Number(values.settle ?? 8000) : undefined,
        // A floor script exits on its own and has no agent to fall silent, so
        // quiescence could only ever cut it short.
        quietForMs:
          cmd === 'floor' ? 0
            : values['quiet-for'] !== undefined ? Number(values['quiet-for']) * 1000
            : undefined,
        noRenderEarly: values['no-render-early'],
        skeletonFirst: values['skeleton-first'],
        headed: values.headed,
        videoPath: values.video ? join(runDir, 'video.webm') : undefined,
        keepServer: values['keep-server'],
        maxJudged: num('max-judged', values['max-judged'], 2),
        maxImageWidth: num('judge-width', values['judge-width'], 256),
        onLog: (m) => (progress ? progress.log(m) : console.log(`  · ${m}`)),
        onFrame: (f) => progress?.onFrame(f),
        onAgentEvent: (e) => progress?.onAgentEvent(e),
      });
    } catch (e) {
      // A single run keeps its exception: the message, or the stack for
      // anything unexpected, is the whole output. Inside a batch it is one
      // entry in a list that is printed once the rest have run.
      if (repeats === 1) throw e;
      // A port clash says what to do about itself; anything else keeps its
      // trace, since a batch that swallowed one would leave nothing to debug.
      const error =
        e instanceof PortInUseError ? e.message : e instanceof Error ? (e.stack ?? e.message) : String(e);
      failedRepeats.push({ run: i + 1, error });
      progress?.stop();
      console.error(`\n  ! run ${i + 1} of ${repeats} failed before it produced a result:\n    ${error.split('\n').join('\n    ')}\n`);
      continue;
    } finally {
      // The status line owns the last terminal row; the report must not be
      // printed over the top of it.
      progress?.stop();
    }

    await writeFile(join(runDir, 'report.html'), renderHtml(result, runDir));
    console.log(renderText(result));
    console.log(`  report: ${join(runDir, 'report.html')}`);
    if (result.artifacts?.videoPath) console.log(`  video:  ${result.artifacts.videoPath}`);
    console.log('');
    results.push(result);
  }

  // Whenever a batch was asked for, whatever came back: a batch of three in
  // which two failed still owes the one it measured its aggregate, since that
  // is where the failed repeats are counted beside it.
  if (repeats > 1 && results.length > 0) {
    const agg = aggregate(results);
    await mkdir(resolve(outRoot), { recursive: true });
    const aggPath = resolve(outRoot, aggregateFileName(brief.id, label));
    await writeJsonAtomic(aggPath, agg);
    console.log(renderAggregate(agg));
    console.log(`  aggregate: ${aggPath}\n`);
  }
  if (failedRepeats.length) {
    // Said last, after the aggregate, so it is the thing left on screen: a
    // median over seven runs that was asked for over ten is a different claim.
    console.error(
      `  ! ${failedRepeats.length} of ${repeats} repeats failed before producing a result and are not in ` +
        `the numbers above${results.length > 0 ? `, which summarise the ${results.length} that ran` : ''}:`,
    );
    for (const f of failedRepeats) console.error(`    run ${f.run}: ${f.error.split('\n')[0]}`);
    console.error('');
    if (!results.length) process.exit(1);
  }
}

main().catch((e) => {
  // A set of runs that cannot be ranked together is something the caller chose
  // by naming those runs, not a bug they can act on a stack trace for, and a
  // port that is already serving something is the same kind of thing: the
  // message names the fix. Anything else is unexpected and keeps its trace,
  // which is the only thing that makes it debuggable.
  if (e instanceof IncomparableRunsError || e instanceof PortInUseError) fail(e.message);
  console.error(e);
  process.exit(1);
});
