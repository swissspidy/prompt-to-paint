import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  fileWrites, writeStartMs, styleLast, streamedAtMs, describeWrites, correlation,
  writesReport, renderWrites, isSizeLed, type RunWrites, type PrefixMilestones,
} from '../src/report/writes.ts';
import type { AgentEvent, RunResult, ScoredFrame } from '../src/types.ts';

/** A Claude Code assistant message carrying one tool call. */
const cc = (tMs: number, id: string, name: string, input: Record<string, unknown>): AgentEvent => ({
  tMs, type: 'assistant',
  raw: { type: 'assistant', message: { content: [{ type: 'tool_use', id, name, input }] } },
});

/** A Pi message_end carrying one tool call. */
const pi = (tMs: number, id: string, name: string, args: Record<string, unknown>): AgentEvent => ({
  tMs, type: 'assistant',
  raw: { type: 'message_end', message: { role: 'assistant', content: [{ type: 'toolCall', id, name, arguments: args }] } },
});

const PAGE = '<!doctype html><html><head><style>h1{color:red}</style></head><body><h1>Northwind</h1><p>Rotterdam</p></body></html>';

test('writes are read from both adapters\' tool calls, and the done marker is not one', () => {
  const ws = fileWrites([
    cc(1000, 'a', 'Write', { file_path: '/w/index.html', content: PAGE }),
    cc(1100, 'b', 'Write', { file_path: '/w/.p2p-done', content: '' }),
    pi(2000, 'c', 'write', { path: 'index.html', content: 'héllo' }),
    pi(2100, 'd', 'write', { path: '.p2p-done', content: '' }),
    cc(3000, 'e', 'Bash', { command: 'ls' }),
  ]);
  assert.deepEqual(ws.map((w) => [w.tMs, w.path]), [[1000, '/w/index.html'], [2000, 'index.html']]);
  assert.equal(ws[0]!.bytes, PAGE.length);
  // Bytes, not characters: a write takes as long as its bytes take to produce.
  assert.equal(ws[1]!.bytes, 6);
});

test('an edit is charged for the text it adds, in either adapter\'s spelling', () => {
  const ws = fileWrites([
    cc(1000, 'a', 'Edit', { file_path: 'a.html', old_string: 'x', new_string: '12345' }),
    pi(2000, 'b', 'edit', { path: 'a.html', edits: [{ oldText: 'x', newText: '123' }, { oldText: 'y', newText: '4567' }] }),
  ]);
  assert.deepEqual(ws.map((w) => [w.bytes, w.content]), [[5, null], [7, null]]);
});

test('a message Claude Code repeats as it grows is one write, not two', () => {
  const again = cc(1000, 'same', 'Write', { file_path: 'index.html', content: PAGE });
  assert.equal(fileWrites([again, { ...again, tMs: 1001 }]).length, 1);
});

test('a write starts at the last thing the agent emitted before it landed', () => {
  const events: AgentEvent[] = [
    { tMs: 1500, type: 'system' }, { tMs: 4400, type: 'assistant' },
    cc(17_000, 'a', 'Write', { file_path: 'index.html', content: PAGE }),
    { tMs: 17_000, type: 'tool_use' }, { tMs: 18_000, type: 'tool_result' },
  ];
  assert.equal(writeStartMs(events, 17_000), 4400);
  assert.equal(writeStartMs([], 17_000), 0);
});

test('moving the stylesheet last keeps every byte of content and style', () => {
  const moved = styleLast(PAGE)!;
  assert.ok(moved.indexOf('<h1>') < moved.indexOf('<style>'), 'content comes first');
  assert.ok(moved.indexOf('</style>') < moved.indexOf('</body>'), 'the stylesheet is still inside the body');
  assert.equal(moved.length, PAGE.length + 1);
  assert.equal(moved.match(/<style>/g)!.length, 1);
});

test('a page with no stylesheet ahead of its body has nothing to move', () => {
  assert.equal(styleLast('<html><body><h1>Hi</h1><style>h1{}</style></body></html>'), null);
  assert.equal(styleLast('<h1>Hi</h1>'), null);
});

test('a streamed milestone sits on the line between the write starting and landing', () => {
  assert.equal(streamedAtMs(0.5, 4000, 20_000), 12_000);
  assert.equal(streamedAtMs(1, 4000, 20_000), 20_000);
  assert.equal(streamedAtMs(null, 4000, 20_000), null);
});

const frame = (tMs: number, score: number, cls: ScoredFrame['class'] = 'render'): ScoredFrame => ({
  index: tMs, tMs, class: cls, reason: '',
  screenshotPath: `/f${tMs}.png`, dhash: null, colorSig: null, inkRatio: score,
  text: '', offscreenTextChars: 0, title: '', favicon: null, tabSignal: false,
  httpStatus: 200, consoleErrors: [], entityCoverage: score, entitiesFound: [],
  domSignature: '', captureMs: 1, score, scoreSource: 'judge', phase: 'cold',
});

const run = (over: {
  events: AgentEvent[]; ttfr: number | null; frames?: ScoredFrame[]; label?: string;
  protocol?: RunResult['protocol'];
}): RunResult => ({
  schema: 1, runId: 'r', brief: 'ops-dashboard', briefPath: '', adapter: 'claude-code',
  model: 'm', label: over.label ?? 'l', startedAt: '', t0Epoch: 0, wallMs: 60_000, url: '',
  curve: {
    horizonMs: 300_000, auc: 0.9, ttfnbrMs: over.ttfr, ttfrrMs: over.ttfr,
    finalScore: 1, peakScore: 1, timeToPeakMs: 0, regression: 0, heldToHorizon: true, runEndMs: 60_000,
  },
  decomposition: {
    wallMs: 1000,
    buckets: { model: 1000, tool_overhead: 0, install: 0, build: 0, devserver_boot: 0, first_paint: 0, residual: 0 },
    coverage: 1, crossCheck: { reportedApiMs: null, attributedModelMs: 0, deltaMs: null }, notes: [],
  },
  iterations: [],
  frames: over.frames ?? (over.ttfr === null ? [frame(0, 0, 'blank')] : [frame(0, 0, 'blank'), frame(over.ttfr, 1)]),
  phases: [], agentEvents: over.events,
  judge: { backend: 'ai', model: 'j', framesJudged: 1, degraded: false, temperature: 0 },
  viewport: { width: 1280, height: 800 }, agentFailure: null, endReason: 'signal',
  protocol: over.protocol ?? { renderEarly: true }, warnings: [],
});

test('a single-write run is charged its bytes over the whole wait, and is replayable', () => {
  const w = describeWrites(run({
    ttfr: 20_000,
    events: [
      { tMs: 4000, type: 'assistant' },
      cc(19_500, 'a', 'Write', { file_path: '/w/index.html', content: 'x'.repeat(6000) }),
      // An edit after the first render is a follow-up, not part of the wait.
      cc(40_000, 'b', 'Edit', { file_path: '/w/index.html', old_string: 'x', new_string: 'yyyy' }),
    ],
  }));
  assert.equal(w.bytesToRender, 6000);
  assert.equal(w.rate, 300);
  assert.equal(w.writesToRender, 1);
  assert.equal(w.noReplay, null);
  assert.equal(w.page?.tMs, 19_500);
});

test('runs with nothing to stream say why instead of being replayed anyway', () => {
  const html = cc(5000, 'a', 'Write', { file_path: 'index.html', content: PAGE });
  assert.match(describeWrites(run({ ttfr: null, events: [html] })).noReplay!, /never rendered/);
  assert.match(describeWrites(run({ ttfr: 6000, events: [] })).noReplay!, /no file write/);
  assert.match(
    describeWrites(run({ ttfr: 6000, events: [cc(5000, 'a', 'Write', { file_path: 'src/App.jsx', content: 'export default 1' })] })).noReplay!,
    /App\.jsx is not HTML/,
  );
  // A page built in stages has a first write that was never meant to be all of it.
  const staged = run({
    ttfr: 6000, events: [html, cc(9000, 'b', 'Edit', { file_path: 'index.html', old_string: 'a', new_string: 'b' })],
    frames: [frame(0, 0, 'blank'), frame(6000, 0.3), frame(10_000, 1)], protocol: { renderEarly: true, skeletonFirst: true },
  });
  const d = describeWrites(staged);
  assert.match(d.noReplay!, /stages/);
  assert.equal(d.protocol, 'skeleton first');
});

test('correlation is null without variance or with too few points', () => {
  assert.equal(correlation([1, 2], [1, 2]), null);
  assert.equal(correlation([1, 1, 1], [1, 2, 3]), null);
  assert.ok(Math.abs(correlation([1, 2, 3, 4], [2, 4, 6, 8])! - 1) < 1e-12);
  assert.ok(Math.abs(correlation([1, 2, 3, 4], [8, 6, 4, 2])! + 1) < 1e-12);
});

const milestones = (render: number, reviewable: number): PrefixMilestones => ({ steps: 100, render, reviewable, complete: 1 });

const described = (label: string, ttfrMs: number, bytes: number, replay = true): RunWrites => ({
  label, model: label, brief: 'ops-dashboard', protocol: 'told', ttfrMs, bytesToRender: bytes,
  rate: bytes / (ttfrMs / 1000), writesToRender: 1,
  page: null, noReplay: replay ? null : 'built in stages already',
  replay: replay
    ? { path: 'index.html', bytes, startMs: 4000, writeMs: ttfrMs, asWritten: milestones(0.5, 0.75), styleLast: milestones(0.05, 0.25) }
    : null,
});

test('a ranking that is the size of the page is called one', () => {
  // The fast writer writes three times as much and renders last: the shape the
  // published dashboard runs have.
  const rep = writesReport([
    described('terse', 18_000, 5400), described('terse', 19_000, 5700), described('terse', 20_000, 6000),
    described('mid', 30_000, 10_500), described('mid', 31_000, 11_200),
    described('verbose', 40_000, 16_000), described('verbose', 45_000, 18_000),
  ]);
  const b = rep.briefs[0]!;
  assert.ok(b.ttfrVsBytes! > 0.95);
  assert.ok(b.ttfrVsSlowness! < 0);
  assert.equal(isSizeLed(b), true);
  assert.deepEqual(rep.groups.map((g) => g.label), ['terse', 'mid', 'verbose']);
  const g = rep.groups[0]!;
  assert.equal(g.bytes, 5700);
  assert.equal(g.rate, 300);
  // Half of a write that ran from 4s to 19s.
  assert.equal(g.streamedRenderMs, 11_500);
  assert.equal(g.styleLastRenderMs, 4750);
  const text = renderWrites(rep);
  assert.match(text, /rewards\s+writing less/);
  assert.match(text, /style last/);
});

test('slow writers of equal pages are not blamed on size', () => {
  const rep = writesReport([
    described('fast', 10_000, 6000), described('fast', 11_000, 6100),
    described('slow', 30_000, 6050), described('slow', 31_000, 5950),
  ]);
  assert.equal(isSizeLed(rep.briefs[0]!), false);
  assert.doesNotMatch(renderWrites(rep), /writing less/);
});

test('runs told different things are never pooled into one group', () => {
  const skeleton = { ...described('a', 7000, 600, false), protocol: 'skeleton first' };
  const rep = writesReport([described('a', 20_000, 6000), skeleton]);
  assert.equal(rep.groups.length, 2);
  assert.equal(rep.briefs.length, 2);
  assert.match(renderWrites(rep), /Not replayed \(1\)/);
});
