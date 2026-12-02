import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { createCommissionServer } from './src/server.mjs';
import {
  CommissionError,
  CommissionProject,
  adjudicate,
  buildConflict,
  buildReport,
  drawForLevel,
  findIsolationTests,
  formatTextReport,
  loadCase,
  matchSceneObservations,
  planScene,
  trustedContacts,
} from './commission.mjs';

const root = fileURLToPath(new URL('./', import.meta.url));
const entry = fileURLToPath(new URL('./commission.mjs', import.meta.url));
const caseUrl = new URL('./inputs/case.json', import.meta.url);
const caseData = JSON.parse(await readFile(caseUrl, 'utf8'));

function runCli(args, { cwd = tmpdir(), state } = {}) {
  const full = [...args];
  if (state && !full.includes('--state')) full.push('--state', state);
  return spawnSync(process.execPath, [entry, ...full], { cwd, encoding: 'utf8' });
}

function cliJson(args, options) {
  const got = runCli(args, options);
  assert.equal(got.status, 0, `CLI 失败: ${args.join(' ')}\n${got.stderr}`);
  return JSON.parse(got.stdout);
}

// ---------- 纯分析内核 ----------

test('电流合成刻度：单段 1 档=4、2 档=6，共用按段累加', () => {
  assert.equal(drawForLevel(1), 4);
  assert.equal(drawForLevel(2), 6);
});

test('环境光偏差：ambient 读数不被当作灯带亮态，只有 contact 可信', () => {
  const obs1 = caseData.result[0]; // t=1, ambient=changed, R 为 ambient/1
  assert.equal(obs1.ambient, 'changed');
  const { trusted, excluded } = trustedContacts(obs1);
  assert.deepEqual(trusted, { L: 1 });
  assert.equal(excluded.length, 1);
  assert.equal(excluded[0].light, 'R');
  assert.match(excluded[0].reason, /光线偏差/);
});

test('不同亮度的命令是不同观测，场景匹配按档精确、不累加', () => {
  const adj = adjudicate(caseData);
  assert.equal(adj.observations.length, 5);
  const o1 = adj.observations.find((o) => o.id === 'obs-2');
  const o4 = adj.observations.find((o) => o.id === 'obs-4');
  assert.equal(o1.level, 1);
  assert.equal(o4.level, 2);
  // read = L2/R0 只可能匹配 level2 的 obs-4
  const readMatches = matchSceneObservations(caseData, { L: 2, R: 0 });
  assert.deepEqual(readMatches.map((m) => m.observationId), ['obs-4']);
  // all = L1/R1 只匹配 obs-2（不把 obs-1 的 ambient R 算进来）
  const allMatches = matchSceneObservations(caseData, { L: 1, R: 1 });
  assert.deepEqual(allMatches.map((m) => m.observationId), ['obs-2']);
});

test('按装配代次裁决候选连线：m1 只剩 together，m2 只剩 separate', () => {
  const adj = adjudicate(caseData);
  assert.equal(adj.currentMount, 2);
  assert.equal(adj.historicalMount, 1);
  assert.equal(adj.currentProvenRouteId, 'separate');
  assert.equal(adj.historicalProvenRouteId, 'together');

  const m1 = adj.generations.find((g) => g.mount === 1);
  const m2 = adj.generations.find((g) => g.mount === 2);
  assert.deepEqual(m1.survivingRoutes, ['together']);
  assert.deepEqual(m2.survivingRoutes, ['separate']);

  const sepM1 = m1.routes.find((r) => r.routeId === 'separate');
  assert.equal(sepM1.survives, false);
  assert.ok(sepM1.contradictionDetails.some((c) => c.observationId === 'obs-2' && /R/.test(c.detail)));

  const togM2 = m2.routes.find((r) => r.routeId === 'together');
  assert.equal(togM2.survives, false);
  assert.ok(togM2.contradictionDetails.some((c) => c.observationId === 'obs-3' && /o2/.test(c.detail)));
  assert.ok(togM2.contradictionDetails.some((c) => c.observationId === 'obs-4' && /电流/.test(c.detail)));

  // 独立回路 X/o3 在两张候选图中关系一致，obs-5 对两者都站得住
  for (const routeId of ['together', 'separate']) {
    const route = caseData.routes.find((r) => r.id === routeId);
    const check = adjudicate(caseData).generations
      .find((g) => g.mount === 1).routes.find((r) => r.routeId === routeId).checks
      .find((c) => c.observationId === 'obs-5');
    assert.equal(check.consistent, true);
  }
});

test('场景可行性：read 在共用连线下不可能，在独立连线下命令明确', () => {
  const together = caseData.routes.find((r) => r.id === 'together');
  const separate = caseData.routes.find((r) => r.id === 'separate');

  const readTogether = planScene(caseData, together, { L: 2, R: 0 });
  assert.equal(readTogether.feasible, false);
  assert.ok(readTogether.conflicts.some((c) => c.type === 'shared-lead-differential' && c.out === 'o1'));

  const readSeparate = planScene(caseData, separate, { L: 2, R: 0 });
  assert.equal(readSeparate.feasible, true);
  assert.deepEqual(readSeparate.commands, { o1: 2, o2: 0 });

  for (const route of [together, separate]) {
    assert.equal(planScene(caseData, route, { L: 1, R: 1 }).feasible, true);
    assert.equal(planScene(caseData, route, { X: 1 }).feasible, true);
  }

  // 老灯带 R 只有 0/1 档：要求 R=2 属于型号不支持
  const bad = planScene(caseData, separate, { R: 2 });
  assert.equal(bad.feasible, false);
  assert.ok(bad.conflicts.some((c) => c.type === 'mode-unsupported' && c.light === 'R'));
});

test('同代次单端分别试亮确认隔离端：obs-3/obs-4 互为 L/R 隔离证据', () => {
  const isolations = findIsolationTests(caseData);
  const byId = Object.fromEntries(isolations.map((i) => [i.observationId, i]));
  assert.deepEqual(byId['obs-3'].controlled, ['R']);
  assert.deepEqual(byId['obs-3'].unaffected, ['L']);
  assert.deepEqual(byId['obs-4'].controlled, ['L']);
  assert.deepEqual(byId['obs-4'].unaffected, ['R']);
  assert.equal(byId['obs-3'].mount, 2);
  assert.equal(byId['obs-4'].mount, 2);
});

test('原冲突记录保留来源链、降级选项与换线解决路径', () => {
  const adj = adjudicate(caseData);
  const conflict = buildConflict(caseData, { panelId: 'owner', sceneId: 'read', mount: 1, adjudication: adj });
  assert.ok(conflict);
  assert.equal(conflict.id, 'conflict-owner-read@mount1');
  assert.equal(conflict.routeId, 'together');
  assert.equal(conflict.retained, true);
  assert.equal(conflict.universallyImpossible, false);

  const topology = conflict.sources.find((s) => s.kind === 'wiring-topology');
  assert.deepEqual(topology.evidenceRefs.sort(), ['obs-1', 'obs-2']);
  assert.ok(conflict.sources.some((s) => s.kind === 'scene-demand' && /L=2/.test(s.statement)));

  const degradedIds = conflict.degraded.map((d) => d.id);
  assert.ok(degradedIds.includes('degraded-scene-all'));
  assert.ok(degradedIds.includes('degraded-off'));
  const allOption = conflict.degraded.find((d) => d.id === 'degraded-scene-all');
  assert.deepEqual(allOption.evidenceRefs, ['obs-2']);
  // 别的面板（study/X）不能冒充 owner/read 的降级项
  assert.ok(!conflict.degraded.some((d) => d.scene === 'study'));

  assert.equal(conflict.resolution.routeId, 'separate');
  assert.deepEqual(conflict.resolution.isolationRefs.sort(), ['obs-3', 'obs-4']);
});

test('资料入口可接受目录参数（复用检查器约定）', async () => {
  const { caseData: fromDir } = await loadCase(root + 'inputs');
  assert.equal(fromDir.lights.L.modes.length, 3);
  await assert.rejects(() => loadCase(join(tmpdir(), 'does-not-exist-case.json')), /资料不存在/);
});

// ---------- 动作流重放与交还门禁 ----------

test('重放动作流：all 已完整交付，read 亮态已证但缺写入回执，study 仅 offer', () => {
  const project = CommissionProject.fromCase(caseData);
  const kAll = project.state.keys['owner::all'];
  const kRead = project.state.keys['owner::read'];
  const kStudy = project.state.keys['study::study'];

  assert.equal(kAll.writeAck.t, 3);
  assert.equal(kAll.lightAck.t, 4);
  assert.deepEqual(kAll.lightAck.matched.map((m) => m.observationId), ['obs-2']);
  assert.equal(kAll.handover.t, 5);

  assert.equal(kRead.offered, null); // read 由 requestTrial/try 建立，没有 offer 动作
  assert.equal(kRead.writeAck, null);
  assert.equal(kRead.lightAck.t, 8);
  assert.deepEqual(kRead.lightAck.matched.map((m) => m.observationId), ['obs-4']);

  assert.ok(kStudy.offered);
  assert.equal(typeof kStudy.offered.seq, 'number');
  assert.equal(kStudy.writeAck, null);
  assert.equal(kStudy.lightAck, null);

  const report = buildReport(project);
  assert.deepEqual(report.delivery.handedOver, ['owner::all']);
  const readVerdict = report.keys.find((k) => k.keyId === 'owner::read');
  assert.equal(readVerdict.status, 'light-confirmed');
  assert.equal(readVerdict.engineering.engineeringDeliverable, true);
  assert.equal(readVerdict.canHandover, false);
  assert.deepEqual(readVerdict.blockers.map((b) => b.code), ['missing-write-ack']);
  const studyVerdict = report.keys.find((k) => k.keyId === 'study::study');
  assert.equal(studyVerdict.engineering.engineeringDeliverable, true);
  assert.ok(studyVerdict.engineering.evidence.some((e) => e.observationId === 'obs-5' && e.compatibleWithCurrent));
});

test('交还门禁：写入回执 alone 不能签字，必须有写入后的匹配亮态', () => {
  const project = CommissionProject.fromCase(caseData);
  // read 在脚本里只有亮态、没有写入 -> 不能交还
  assert.throws(() => project.cmdHandover('owner', 'read', 12), /暂不能交还/);

  project.cmdWrite('owner', 'read', 10);
  // 旧 lightAck@8 早于写入@10 -> 时序不满足，仍拒绝
  assert.throws(() => project.cmdHandover('owner', 'read', 12), /暂不能交还/);

  project.cmdLight('owner', 'read', 11);
  const event = project.cmdHandover('owner', 'read', 12);
  assert.deepEqual(event.keys, ['owner::read']);
  assert.equal(project.state.keys['owner::read'].handover.t, 12);

  // 重复交还已签字键：没有待签字候选，门禁命令按失败处理（CLI 退出码 1）
  assert.throws(() => project.cmdHandover('owner', 'read', 13), /暂不能交还/);
  assert.equal(project.state.keys['owner::read'].handover.t, 12);
});

test('试亮安全：已交还且无窗口授权的格子不得点亮；窗口内放行', () => {
  const project = CommissionProject.fromCase(caseData);
  // owner 面板 t=5 已交还；窗口 [7,9]。t=6 的单端 o1@1 在旧连线 m1 下带动 L+R
  const blocked = project.planRawTrial({ out: 'o1', level: 1, at: 6 });
  assert.equal(blocked.allowed, false);
  assert.deepEqual(blocked.energized.map((e) => e.light).sort(), ['L', 'R']);
  assert.equal(blocked.violations.length, 2);
  assert.ok(blocked.violations.every((v) => /试亮窗口/.test(v.reason)));

  // t=8 在窗口内，且当前代次 separate 下 o1@2 只带动 L
  const allowed = project.planRawTrial({ out: 'o1', level: 2, at: 8 });
  assert.equal(allowed.allowed, true);
  assert.deepEqual(allowed.energized.map((e) => e.light), ['L']);
  assert.equal(allowed.grants[0].windowId, 'window-1');

  // 脚本中的 try read@8 场景规划被窗口授权，证据指向 obs-4
  const plan = project.planTrial('read', 8, { persist: false });
  assert.equal(plan.allowed, true);
  assert.deepEqual(plan.energized.map((e) => e.light), ['L']);
  assert.deepEqual(plan.evidenceMatches.map((m) => m.observationId), ['obs-4']);
});

test('多场景逐个验证：每个场景独立做安全规划，不互相累加', () => {
  const project = CommissionProject.fromCase(caseData);
  const plans = project.planTrialSequence(['read', 'all', 'study'], 8);
  assert.equal(plans.length, 3);
  const byScene = Object.fromEntries(plans.map((p) => [p.scene, p]));
  assert.equal(byScene.read.allowed, true);
  assert.deepEqual(byScene.read.energized.map((e) => e.light), ['L']);
  assert.equal(byScene.all.allowed, true);
  assert.deepEqual(byScene.all.energized.map((e) => e.light).sort(), ['L', 'R']);
  assert.deepEqual(byScene.study.energized.map((e) => e.light), ['X']);
});

test('合成最小项目：无窗口时多场景试亮全部拦下受保护格子，开窗后放行', () => {
  const mini = {
    lights: { A: { modes: [0, 1] }, B: { modes: [0, 1] } },
    panels: { p: ['A', 'B'] },
    routes: [
      { id: 'shared', leads: { o1: ['A', 'B'] } },
      { id: 'split', leads: { o1: ['A'], o2: ['B'] } },
    ],
    result: [
      { t: 1, out: 'o1', level: 1, mount: 1, current: 4, ambient: 'steady', seen: { A: { type: 'contact', value: 1 }, B: { type: 'contact', value: 0 } } },
      { t: 2, out: 'o2', level: 1, mount: 1, current: 4, ambient: 'steady', seen: { A: { type: 'contact', value: 0 }, B: { type: 'contact', value: 1 } } },
    ],
    scenes: { diff: { A: 1, B: 0 }, both: { A: 1, B: 1 } },
    actions: [['handover', 'p', 5]],
    control: { replayMount: 1 },
  };
  const project = CommissionProject.fromCase(mini);
  assert.equal(project.adjudication().currentProvenRouteId, 'split');

  const before = project.planTrialSequence(['diff', 'both'], 6);
  for (const p of before) {
    assert.equal(p.allowed, false);
    assert.ok(p.violations.length >= 1);
  }
  assert.deepEqual(before[1].energized.map((e) => e.light).sort(), ['A', 'B']);

  project.cmdWindow('p', 7, 9);
  const after = project.planTrial('diff', 8, { persist: false });
  assert.equal(after.allowed, true);
  assert.deepEqual(after.grants.map((g) => g.light), ['A']);
});

test('换线只影响实际供电关系：旧键交还履历与冲突记录都保留', () => {
  const project = CommissionProject.fromCase(caseData);
  const beforeHandover = project.state.keys['owner::all'].handover;
  const conflictBefore = project.state.conflicts.find((c) => c.id === 'conflict-owner-read@mount1');
  assert.ok(beforeHandover && conflictBefore);

  project.cmdRewire('R', 3, 20);
  assert.equal(project.state.keys['owner::all'].handover.t, beforeHandover.t);
  assert.ok(project.state.conflicts.some((c) => c.id === 'conflict-owner-read@mount1'));
  assert.equal(project.state.mounts.at(-1).mount, 3);
  // 早已证实的独立回路 study 仍可交付
  const report = buildReport(project);
  const study = report.keys.find((k) => k.keyId === 'study::study');
  assert.equal(study.engineering.engineeringDeliverable, true);
});

test('增加柜体/面板/场景与反馈后，项目仍可查询某键能否交还并持久化', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'commission-project-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const statePath = join(dir, 'project.json');

  const project = CommissionProject.fromCase(caseData);
  project.cmdAddLight('C', [0, 1]);
  project.cmdAddPanel('kitchen', ['C']);
  project.cmdAddScene('kitchen-on', { C: 1 });
  project.cmdFeedback('kitchen', '业主希望厨房灯默认一档', { scene: 'kitchen-on', at: 20 });
  await project.save(statePath);

  const loaded = await CommissionProject.load(statePath);
  assert.deepEqual(loaded.state.lights.C.modes, [0, 1]);
  assert.deepEqual(loaded.state.panels.kitchen, ['C']);
  assert.equal(loaded.state.feedback[0].text, '业主希望厨房灯默认一档');

  const report = buildReport(loaded);
  const key = report.keys.find((k) => k.keyId === 'kitchen::kitchen-on');
  assert.ok(key);
  assert.equal(key.engineering.engineeringDeliverable, false);
  assert.ok(key.blockers.some((b) => b.code === 'scene-infeasible'));
  assert.ok(key.engineering.currentPlan.conflicts.some((c) => c.type === 'unwired-light'));
  assert.equal(report.feedback.length, 1);
});

test('文本报告包含冲突来源、降级选项与安全阻止信息', () => {
  const project = CommissionProject.fromCase(caseData);
  const text = formatTextReport(buildReport(project));
  for (const fragment of ['联调报告', 'conflict-owner-read@mount1', '共用', '降级', 'obs-3', 'window-1', 'handover-1']) {
    assert.match(text, new RegExp(fragment.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  }
});

test('两套场景引用同一格子时，相反操作以隔离端确认为前提', () => {
  const project = CommissionProject.fromCase(caseData);
  const report = buildReport(project);
  const contrast = report.analysis.contrastChecks.find((c) => c.panel === 'owner');
  assert.ok(contrast);
  assert.deepEqual(contrast.scenes.sort(), ['all', 'read']);
  assert.equal(contrast.isolationConfirmed, true);
  assert.deepEqual(contrast.isolationRefs.sort(), ['obs-3', 'obs-4']);
  const read = report.keys.find((k) => k.keyId === 'owner::read');
  assert.equal(read.engineering.isolationConfirmed, true);
  const study = report.keys.find((k) => k.keyId === 'study::study');
  assert.equal(study.engineering.isolationConfirmed, true); // o3→X 关系跨代次未变，沿用 obs-5
  assert.match(formatTextReport(report), /相反操作判定 owner.*已由隔离端确认/);
});

test('所有候选连线都做不到一格亮一格暗时，冲突标记 universallyImpossible 并给降级', () => {
  const impossibleCase = {
    lights: { A: { modes: [0, 1, 2] }, B: { modes: [0, 1] } },
    panels: { p: ['A', 'B'] },
    routes: [{ id: 'shared-only', leads: { o1: ['A', 'B'] } }],
    result: [
      { t: 1, out: 'o1', level: 1, mount: 1, current: 8, ambient: 'steady', seen: { A: { type: 'contact', value: 1 }, B: { type: 'contact', value: 1 } } },
    ],
    scenes: { read: { A: 2, B: 0 }, all: { A: 1, B: 1 }, off: { A: 0, B: 0 } },
    actions: [],
    control: { replayMount: 1 },
  };
  const adj = adjudicate(impossibleCase);
  assert.equal(adj.historicalProvenRouteId, 'shared-only');
  const conflict = buildConflict(impossibleCase, { panelId: 'p', sceneId: 'read', mount: 1, adjudication: adj });
  assert.ok(conflict);
  assert.equal(conflict.universallyImpossible, true);
  assert.match(conflict.conclusion, /所有候选连线/);
  const ids = conflict.degraded.map((d) => d.id);
  assert.ok(ids.includes('degraded-scene-all'));
  assert.ok(ids.includes('degraded-off'));
  assert.equal(conflict.resolution, null);
  // 工具仍能据此生成报告且该键不可交付
  const project = CommissionProject.fromCase(impossibleCase);
  const report = buildReport(project);
  const key = report.keys.find((k) => k.keyId === 'p::read');
  assert.equal(key.engineering.engineeringDeliverable, false);
  assert.ok(key.blockers.some((b) => b.code === 'scene-infeasible'));
});

// ---------- CLI 黑盒 ----------

test('CLI 无参数输出完整 JSON 报告，且不改动 inputs/case.json', () => {
  const before = readFile(caseUrl);
  const got = runCli([]);
  assert.equal(got.status, 0, got.stderr);
  const report = JSON.parse(got.stdout);
  assert.deepEqual(report.delivery.handedOver, ['owner::all']);
  assert.equal(report.conflicts.length, 1);
  assert.equal(report.conflicts[0].id, 'conflict-owner-read@mount1');
  assert.equal(report.analysis.currentProvenRoute, 'separate');
  return before.then((bytes) => readFile(caseUrl).then((after) => assert.ok(Buffer.compare(bytes, after) === 0)));
});

test('CLI key 查询 owner/read 给出阻塞与证据', () => {
  const got = runCli(['key', 'owner', 'read']);
  assert.equal(got.status, 0, got.stderr);
  const k = JSON.parse(got.stdout);
  assert.equal(k.keyId, 'owner::read');
  assert.equal(k.status, 'light-confirmed');
  assert.deepEqual(k.blockers.map((b) => b.code), ['missing-write-ack']);
  assert.deepEqual(k.engineering.evidence.map((e) => e.observationId), ['obs-4']);
});

test('CLI key 未知面板以退出码 1 报错并指出面板', () => {
  const got = runCli(['key', 'ghost', 'x']);
  assert.equal(got.status, 1);
  assert.match(got.stderr, /面板不存在：ghost/);
});

test('CLI 中文文本报告与 help 可用', () => {
  const r1 = runCli(['analyze', '--text']);
  assert.equal(r1.status, 0, r1.stderr);
  assert.match(r1.stdout, /冲突来源与降级选项/);
  assert.match(r1.stdout, /owner\/read/);
  const r2 = runCli(['help']);
  assert.equal(r2.status, 0);
  assert.match(r2.stdout, /handover/);
});

test('CLI 完整现场流程：replay -> 拒绝空交还 -> 写入 -> 亮态 -> 签字', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'commission-cli-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const state = join(dir, 'p.json');

  const replay = cliJson(['replay', '--state', state]);
  assert.equal(replay.ok, true);
  assert.deepEqual(replay.delivery.handedOver, ['owner::all']);

  const premature = runCli(['handover', 'owner', '--scene', 'read', '--at', '12'], { state });
  assert.equal(premature.status, 1);
  assert.match(premature.stderr, /暂不能交还/);

  assert.equal(cliJson(['write', 'owner', 'read', '--at', '10'], { state }).event.t, 10);
  const light = cliJson(['light', 'owner', 'read', '--at', '11'], { state });
  assert.equal(light.event.verified, true);
  assert.deepEqual(light.event.matchedObservationIds, ['obs-4']);
  const handover = cliJson(['handover', 'owner', '--scene', 'read', '--at', '12'], { state });
  assert.deepEqual(handover.handover.keys, ['owner::read']);

  const key = cliJson(['key', 'owner', 'read', '--state', state]);
  assert.equal(key.delivered, true);
  assert.equal(key.events.handover.t, 12);

  // 试亮安全 CLI：t=6 无窗口 -> allowed=false（JSON 仍输出，--strict 才非零）
  const blocked = cliJson(['trial', 'read', '--at', '6'], { state }).trial;
  assert.equal(blocked.allowed, false);
  const strict = runCli(['trial', 'read', '--at', '6', '--strict'], { state });
  assert.equal(strict.status, 3);
});

test('CLI 扩展项目：add-light/add-panel/add-scene 后 key 判定不可交还', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'commission-ext-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const state = join(dir, 'ext.json');
  cliJson(['replay', '--state', state]);
  cliJson(['add-light', 'C', '--modes', '0,1'], { state });
  cliJson(['add-panel', 'kitchen', '--lights', 'C'], { state });
  cliJson(['add-scene', 'kitchen-on', '--set', 'C=1'], { state });
  const key = cliJson(['key', 'kitchen', 'kitchen-on', '--state', state]);
  assert.equal(key.engineering.engineeringDeliverable, false);
  assert.ok(key.blockers.some((b) => b.code === 'scene-infeasible'));

  const fb = cliJson(['feedback', 'kitchen', '--text', '反馈一条', '--scene', 'kitchen-on', '--at', '20'], { state });
  assert.equal(fb.feedback.text, '反馈一条');
  const history = cliJson(['history', 'kitchen', 'kitchen-on', '--state', state]);
  assert.ok(history.timeline.some((e) => e.kind === 'feedback'));
});

test('CLI 可传入另一个资料目录的 case 文件', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'commission-input-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(join(dir, 'case.json'), JSON.stringify(caseData));
  const got = runCli(['status', '--input', join(dir, 'case.json')]);
  assert.equal(got.status, 0, got.stderr);
  const status = JSON.parse(got.stdout);
  assert.equal(status.analysis.currentProvenRoute, 'separate');
});

test('本地 HTTP 联调接口：报告/单键/反馈/试亮/门禁均可经 API 使用', async (t) => {
  const project = CommissionProject.fromCase(caseData);
  const server = createCommissionServer(project);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;

  const health = await fetch(`${base}/healthz`).then((r) => r.json());
  assert.equal(health.ok, true);

  const report = await fetch(`${base}/api/report`).then((r) => r.json());
  assert.deepEqual(report.delivery.handedOver, ['owner::all']);

  const key = await fetch(`${base}/api/keys/owner/read`).then((r) => r.json());
  assert.equal(key.keyId, 'owner::read');
  assert.deepEqual(key.blockers.map((b) => b.code), ['missing-write-ack']);

  const feedbackRes = await fetch(`${base}/api/feedback`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ panel: 'owner', scene: 'read', text: '业主确认阅读灯方向', at: 30 }),
  });
  assert.equal(feedbackRes.status, 200);
  assert.equal(project.state.feedback.at(-1).text, '业主确认阅读灯方向');

  // 无窗口授权的试亮经 API 返回 allowed=false（不抛 500）
  const trial = await fetch(`${base}/api/trial`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ scene: 'read', at: 6 }),
  }).then((r) => r.json());
  assert.equal(trial.result.plan.allowed, false);

  // 门禁拒绝以 409 返回结构化错误
  const refused = await fetch(`${base}/api/handover`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ panel: 'owner', scene: 'read', at: 31 }),
  });
  assert.equal(refused.status, 409);
  const refusedBody = await refused.json();
  assert.match(refusedBody.error, /暂不能交还/);

  const missing = await fetch(`${base}/api/keys/ghost/x`);
  assert.equal(missing.status, 409);
});
