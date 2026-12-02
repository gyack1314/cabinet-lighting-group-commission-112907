#!/usr/bin/env node
// 柜内照明回路分组试亮与现场交还 · 本地联调工具（零依赖，Node 22 ESM）。
//
// 用法：
//   node commission.mjs                         对内置 inputs/case.json 出完整联调报告
//   node commission.mjs analyze [--input f]     同上（静态分析 + 动作流重放）
//   node commission.mjs replay [--state f]      重放动作流并把项目状态写入 .commission/project.json
//   node commission.mjs status [--text]          查看交付板
//   node commission.mjs key <面板> <场景>       查看某键究竟能否交还（含门禁/证据/阻塞）
//   node commission.mjs offer <场景>
//   node commission.mjs write <面板> <场景> [--at t]      登记按键写入回执
//   node commission.mjs light <面板> <场景> [--at t]      登记现场实际亮态确认（自动匹配设备记录）
//   node commission.mjs handover <面板> [场景] [--at t]   门禁齐备后签字交还
//   node commission.mjs trial <场景> [--at t]             试亮安全规划并登记
//   node commission.mjs verify <场景...> [--at t]         多场景逐个试亮的安全规划
//   node commission.mjs window <面板> <起> <止>           打开试亮窗口
//   node commission.mjs rewire <格子> <代次> [--at t]     登记换线（新装配代次）
//   node commission.mjs add-light <id> --modes 0,1,2
//   node commission.mjs add-panel <id> --lights L,R
//   node commission.mjs add-scene <id> --set L=2,R=0
//   node commission.mjs feedback <面板> --text "..." [--scene s]
//   node commission.mjs history [面板] [场景]
//
// 所有命令默认输出 JSON；加 --text 输出中文文本报告。

import { readFile, writeFile, stat } from 'node:fs/promises';
import { existsSync, readdirSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { CommissionError, CommissionProject, createState, enumerateKeys, keyIdOf } from './src/project.mjs';
import { buildReport, formatTextReport, buildKeyVerdict } from './src/report.mjs';
import { createCommissionServer } from './src/server.mjs';
import {
  adjudicate,
  assessContrastChecks,
  buildConflict,
  checkObservation,
  drawForLevel,
  findIsolationTests,
  getRoute,
  matchSceneObservations,
  panelTarget,
  planScene,
  trustedContacts,
} from './src/analysis.mjs';

export {
  CommissionError,
  CommissionProject,
  createState,
  enumerateKeys,
  keyIdOf,
  buildReport,
  formatTextReport,
  buildKeyVerdict,
  adjudicate,
  assessContrastChecks,
  buildConflict,
  checkObservation,
  drawForLevel,
  findIsolationTests,
  getRoute,
  matchSceneObservations,
  panelTarget,
  planScene,
  trustedContacts,
};

const ROOT = dirname(fileURLToPath(import.meta.url));
const DEFAULT_INPUT = join(ROOT, 'inputs', 'case.json');
const DEFAULT_STATE = join(ROOT, '.commission', 'project.json');

const decode = new TextDecoder('utf-8', { fatal: true });

export async function loadCase(inputPath = DEFAULT_INPUT) {
  let path = inputPath;
  let isDirectory = false;
  try {
    isDirectory = statSync(inputPath).isDirectory();
  } catch (error) {
    throw new CommissionError(`资料不存在：${inputPath}（${error.message}）`, { code: 'missing-input' });
  }
  if (isDirectory) {
    const candidate = join(inputPath, 'case.json');
    if (existsSync(candidate)) {
      path = candidate;
    } else {
      const json = readdirSync(inputPath).find((name) => name.endsWith('.json'));
      if (!json) throw new CommissionError(`资料目录 ${inputPath} 中没有 JSON 资料`);
      path = join(inputPath, json);
    }
  } else {
    await stat(path); // 触发可读检查并给出统一错误
  }
  let bytes;
  try {
    bytes = await readFile(path);
  } catch (error) {
    throw new CommissionError(`无法读取资料 ${path}：${error.message}`);
  }
  let text;
  try {
    text = decode.decode(bytes);
  } catch (error) {
    throw new CommissionError(`${path}：文件不是合法 UTF-8：${error.message}`);
  }
  if (!text.trim()) throw new CommissionError(`${path}：空资料`);
  let value;
  try {
    value = JSON.parse(text);
  } catch (error) {
    throw new CommissionError(`${path}：JSON 解析失败：${error.message}`);
  }
  if (value === null || Array.isArray(value) || typeof value !== 'object') {
    throw new CommissionError(`${path}：JSON 资料应为对象`);
  }
  return { caseData: value, path };
}

function parseArgs(argv) {
  const positionals = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--') {
      positionals.push(...argv.slice(i + 1));
      break;
    }
    if (arg.startsWith('--')) {
      const eq = arg.indexOf('=');
      let key;
      let value;
      if (eq !== -1) {
        key = arg.slice(2, eq);
        value = arg.slice(eq + 1);
      } else {
        key = arg.slice(2);
        const next = argv[i + 1];
        if (next !== undefined && !next.startsWith('--')) {
          value = next;
          i++;
        } else {
          value = true;
        }
      }
      flags[key] = value;
    } else if (arg.startsWith('-') && arg.length === 2) {
      flags[arg.slice(1)] = true;
    } else {
      positionals.push(arg);
    }
  }
  return { positionals, flags };
}

function emitJson(value) {
  process.stdout.write(JSON.stringify(value, null, 2) + '\n');
}

function asNumber(value, name) {
  if (value === undefined || value === true) return undefined;
  const n = Number(value);
  if (!Number.isFinite(n)) throw new CommissionError(`参数 ${name} 需要数字，收到 ${String(value)}`);
  return n;
}

// 有状态文件就加载；否则用资料在内存中重放动作流（不落盘）。
async function openProject(flags, { requireState = false } = {}) {
  const statePath = resolve(flags.state ?? DEFAULT_STATE);
  if (existsSync(statePath)) {
    return { project: await CommissionProject.load(statePath), statePath, persisted: true };
  }
  if (requireState) {
    throw new CommissionError(`项目状态不存在：${statePath}；请先运行 node commission.mjs replay`);
  }
  const { caseData } = await loadCase(flags.input ? resolve(flags.input) : DEFAULT_INPUT);
  const project = CommissionProject.fromCase(caseData);
  return { project, statePath, persisted: false };
}

async function saveProject(project, statePath) {
  await project.save(statePath);
  return statePath;
}

function formatKeyText(v) {
  const lines = [
    `按键 ${v.keyId}：状态 ${v.status}`,
    `场景目标 ${JSON.stringify(v.target)}`,
    `当前代次 mount=${v.engineering.currentMount} 连线=${v.engineering.currentRouteId ?? '无唯一结论'}`,
    `  可行性：${v.engineering.currentPlan?.feasible ? '可实现' : '不可实现'} 命令=${JSON.stringify(v.engineering.currentPlan?.commands ?? {})}`,
    `  工程可交付：${v.engineering.engineeringDeliverable ? '是' : '否'}`,
    `  证据：${v.engineering.evidence.map((e) => `${e.observationId}(t=${e.t},m${e.mount}${e.compatibleWithCurrent ? ',兼容当前' : ''})`).join('、') || '无'}`,
    `写入回执：${v.events.writeAck ? `@t=${v.events.writeAck.t}` : '无'}`,
    `亮态确认：${v.events.lightAck ? `@t=${v.events.lightAck.t} verified=${v.events.lightAck.verified} [${v.events.lightAck.matched.map((m) => m.observationId).join(',')}]` : '无'}`,
    `交还记录：${v.events.handover ? `@t=${v.events.handover.t}` : '未交还'}`,
  ];
  if (v.blockers.length) {
    lines.push('交还门禁阻塞：');
    for (const b of v.blockers) lines.push(`  - [${b.code}] ${b.message}`);
  } else if (!v.delivered) {
    lines.push('门禁齐备：可以执行 handover 交还。');
  }
  return lines.join('\n') + '\n';
}

const HELP = `柜内照明分组试亮与现场交还工具（Node.js，零依赖）

常用：
  node commission.mjs                         报告 inputs/case.json 的完整裁决与交付板
  node commission.mjs replay                  重放动作流并保存项目状态到 .commission/project.json
  node commission.mjs status [--text]         交付板摘要
  node commission.mjs key owner read          查看某键能否交还（JSON）
  node commission.mjs key owner read --text   中文单键结论

安装工现场流程（对同一项目状态逐步操作）：
  node commission.mjs write owner read --at 9
  node commission.mjs light owner read --at 10
  node commission.mjs handover owner --scene read --at 11

试亮与安全：
  node commission.mjs window owner 7 9
  node commission.mjs trial read --at 8
  node commission.mjs verify read all study --at 8

扩展项目：
  node commission.mjs add-light C --modes 0,1
  node commission.mjs add-panel kitchen --lights C
  node commission.mjs add-scene kitchen-on --set C=1
  node commission.mjs feedback kitchen --text "业主反馈..." --scene kitchen-on
  node commission.mjs serve [--port 8787]      本地 JSON 联调接口（/api/report、/api/keys/...、POST /api/feedback 等）

通用参数：--input <case.json|目录>  --state <state.json>  --format json|text  --at <t>
`;

async function main(argv = process.argv.slice(2)) {
  const { positionals: pos, flags } = parseArgs(argv);
  const command = pos[0] ?? 'report';
  const text = flags.text === true || flags.format === 'text';

  if (command === 'help' || command === '--help' || command === '-h') {
    process.stdout.write(HELP);
    return;
  }

  switch (command) {
    case 'report':
    case 'analyze': {
      const { caseData, path } = await loadCase(flags.input ? resolve(flags.input) : DEFAULT_INPUT);
      const project = CommissionProject.fromCase(caseData);
      const report = buildReport(project);
      report.meta.input = path;
      if (text) process.stdout.write(formatTextReport(report));
      else emitJson(report);
      if (flags.save) {
        await writeFile(resolve(flags.save), JSON.stringify(report, null, 2) + '\n', 'utf8');
      }
      return;
    }

    case 'replay': {
      const { caseData, path } = await loadCase(flags.input ? resolve(flags.input) : DEFAULT_INPUT);
      const statePath = resolve(flags.state ?? DEFAULT_STATE);
      const project = CommissionProject.fromCase(caseData);
      await saveProject(project, statePath);
      const report = buildReport(project);
      const reportPath = join(dirname(statePath), 'report.json');
      await writeFile(reportPath, JSON.stringify(report, null, 2) + '\n', 'utf8');
      emitJson({
        ok: true,
        input: path,
        state: statePath,
        report: reportPath,
        delivery: report.delivery,
        conflicts: report.conflicts.map((c) => ({ id: c.id, panel: c.panel, scene: c.scene, mount: c.mount, resolved: Boolean(c.resolution) })),
        keys: report.keys.map((k) => ({ keyId: k.keyId, status: k.status, deliverable: k.engineering.engineeringDeliverable, canHandover: k.canHandover, delivered: k.delivered, blockers: k.blockers.map((b) => b.code) })),
        nextActions: report.nextActions,
      });
      return;
    }

    case 'status': {
      const { project } = await openProject(flags);
      const report = buildReport(project);
      if (text) process.stdout.write(formatTextReport(report));
      else emitJson({
        meta: report.meta,
        analysis: {
          currentMount: report.analysis.currentMount,
          currentProvenRoute: report.analysis.currentProvenRoute,
          historicalMount: report.analysis.historicalMount,
          historicalProvenRoute: report.analysis.historicalProvenRoute,
          generations: report.analysis.generations.map((g) => ({ mount: g.mount, survivingRoutes: g.survivingRoutes, provenRouteId: g.provenRouteId })),
        },
        delivery: report.delivery,
        keys: report.keys.map((k) => ({ keyId: k.keyId, status: k.status, target: k.target, deliverable: k.engineering.engineeringDeliverable, canHandover: k.canHandover, delivered: k.delivered, blockers: k.blockers.map((b) => ({ code: b.code, message: b.message })) })),
        conflicts: report.conflicts.map((c) => ({ id: c.id, panel: c.panel, scene: c.scene, mount: c.mount, conclusion: c.conclusion, degraded: c.degraded.map((d) => d.label), resolution: c.resolution?.statement ?? null })),
        nextActions: report.nextActions,
        feedback: report.feedback,
      });
      return;
    }

    case 'key': {
      const panel = pos[1] ?? flags.panel;
      const scene = pos[2] ?? flags.scene;
      if (!panel || !scene) throw new CommissionError('用法：node commission.mjs key <面板> <场景>');
      const { project } = await openProject(flags);
      if (!project.state.panels[panel]) throw new CommissionError(`面板不存在：${panel}`, { code: 'unknown-panel' });
      if (project.state.scenes[scene] === undefined) throw new CommissionError(`场景不存在：${scene}`, { code: 'unknown-scene' });
      const verdict = buildKeyVerdict(project, panel, scene, project.state.keys[keyIdOf(panel, scene)] ?? null);
      if (text) process.stdout.write(formatKeyText(verdict));
      else emitJson(verdict);
      return;
    }

    case 'offer': {
      const scene = pos[1] ?? flags.scene;
      if (!scene) throw new CommissionError('用法：commission offer <场景> [--panel p]');
      const { project, statePath } = await openProject(flags);
      const at = asNumber(flags.at, '--at');
      const event = project.cmdOffer(scene, { panel: flags.panel === true ? null : flags.panel, at });
      await saveProject(project, statePath);
      emitJson({ ok: true, state: statePath, event: { seq: event.seq, kind: event.kind, panel: event.panel, scene: event.scene } });
      return;
    }

    case 'write': {
      const panel = pos[1] ?? flags.panel;
      const scene = pos[2] ?? flags.scene;
      if (!panel || !scene) throw new CommissionError('用法：commission write <面板> <场景> [--at t]');
      const { project, statePath } = await openProject(flags);
      const event = project.cmdWrite(panel, scene, asNumber(flags.at, '--at'));
      await saveProject(project, statePath);
      emitJson({ ok: true, state: statePath, event: { seq: event.seq, kind: event.kind, panel, scene, t: event.t }, note: 'writeAck 仅表示面板已收，仍需现场实际亮态才能交还签字' });
      return;
    }

    case 'light': {
      const panel = pos[1] ?? flags.panel;
      const scene = pos[2] ?? flags.scene;
      if (!panel || !scene) throw new CommissionError('用法：commission light <面板> <场景> [--at t]');
      const { project, statePath } = await openProject(flags);
      const event = project.cmdLight(panel, scene, asNumber(flags.at, '--at'));
      await saveProject(project, statePath);
      emitJson({ ok: true, state: statePath, event: { seq: event.seq, kind: event.kind, panel, scene, t: event.t, verified: event.verified, matchedObservationIds: event.matchedObservationIds } });
      return;
    }

    case 'handover': {
      const panel = pos[1] ?? flags.panel;
      const scene = pos[2] ?? flags.scene ?? null;
      if (!panel) throw new CommissionError('用法：commission handover <面板> [场景] [--at t]');
      const { project, statePath } = await openProject(flags);
      const at = asNumber(flags.at, '--at');
      const event = project.cmdHandover(panel, scene, at);
      await saveProject(project, statePath);
      emitJson({ ok: true, state: statePath, handover: { id: event.id, t: event.t, panel: event.panel, keys: event.keys, rejected: event.rejected ?? [] } });
      return;
    }

    case 'trial': {
      const scene = pos[1] ?? flags.scene;
      const out = flags.out === true ? null : flags.out;
      const level = asNumber(flags.level, '--level');
      const { project, statePath } = await openProject(flags);
      const at = asNumber(flags.at, '--at') ?? project.state.clock;
      if (out) {
        if (level == null) throw new CommissionError('单端试亮需要 --level <档位>，例如：commission trial --out o1 --level 1');
        const { plan } = project.cmdProbe(out, level, at);
        await saveProject(project, statePath);
        if (flags.strict && !plan.allowed) process.exitCode = 3;
        emitJson({ ok: true, state: statePath, probe: plan });
        return;
      }
      if (!scene) throw new CommissionError('用法：commission trial <场景> [--at t] 或 commission trial --out <输出> --level <档> [--at t]');
      const { plan } = project.cmdTrial(scene, at);
      await saveProject(project, statePath);
      if (flags.strict && !plan.allowed) process.exitCode = 3;
      emitJson({ ok: true, state: statePath, trial: plan });
      return;
    }

    case 'verify': {
      const scenes = pos.slice(1);
      if (scenes.length === 0) throw new CommissionError('用法：commission verify <场景1> [场景2 ...] [--at t]');
      const { project } = await openProject(flags);
      const at = asNumber(flags.at, '--at') ?? project.state.clock;
      const plans = project.planTrialSequence(scenes, at);
      emitJson({ at, plans });
      return;
    }

    case 'window': {
      const panel = pos[1];
      const start = asNumber(pos[2], 'start');
      const end = asNumber(pos[3], 'end');
      if (!panel || start == null || end == null) throw new CommissionError('用法：commission window <面板> <起 t> <止 t>');
      const { project, statePath } = await openProject(flags);
      const event = project.cmdWindow(panel, start, end);
      await saveProject(project, statePath);
      emitJson({ ok: true, state: statePath, window: event.window });
      return;
    }

    case 'rewire': {
      const light = pos[1];
      const mount = asNumber(pos[2], 'mount');
      if (!light || mount == null) throw new CommissionError('用法：commission rewire <格子> <新装配代次> [--at t]');
      const { project, statePath } = await openProject(flags);
      const event = project.cmdRewire(light, mount, asNumber(flags.at, '--at'));
      await saveProject(project, statePath);
      emitJson({ ok: true, state: statePath, rewire: event.rewire, currentMount: project.adjudication().currentMount, currentProvenRoute: project.adjudication().currentProvenRouteId });
      return;
    }

    case 'add-light': {
      const id = pos[1];
      if (!id) throw new CommissionError('用法：commission add-light <id> --modes 0,1,2');
      const modes = (flags.modes ?? '0,1').split(',').map((x) => Number(x.trim())).filter((x) => Number.isFinite(x));
      const { project, statePath } = await openProject(flags);
      const event = project.cmdAddLight(id, modes);
      await saveProject(project, statePath);
      emitJson({ ok: true, state: statePath, light: event.light, modes: event.modes });
      return;
    }

    case 'add-panel': {
      const id = pos[1];
      const lights = (flags.lights ?? pos[2] ?? '').split(',').map((x) => x.trim()).filter(Boolean);
      if (!id || lights.length === 0) throw new CommissionError('用法：commission add-panel <id> --lights L,R');
      const { project, statePath } = await openProject(flags);
      const event = project.cmdAddPanel(id, lights);
      await saveProject(project, statePath);
      emitJson({ ok: true, state: statePath, panel: event.panel, lights: event.lights });
      return;
    }

    case 'add-scene': {
      const id = pos[1];
      const set = flags.set ?? flags.target ?? pos[2];
      if (!id || !set) throw new CommissionError('用法：commission add-scene <id> --set L=2,R=0');
      const target = Object.fromEntries(String(set).split(',').map((pair) => {
        const [l, v] = pair.split('=');
        return [l.trim(), Number(v)];
      }));
      const { project, statePath } = await openProject(flags);
      const event = project.cmdAddScene(id, target);
      await saveProject(project, statePath);
      emitJson({ ok: true, state: statePath, scene: event.scene, target: event.target });
      return;
    }

    case 'feedback': {
      const panel = pos[1] ?? flags.panel;
      const text = flags.text ?? pos[2];
      if (!panel || !text) throw new CommissionError('用法：commission feedback <面板> --text "反馈内容" [--scene s]');
      const { project, statePath } = await openProject(flags);
      const event = project.cmdFeedback(panel, String(text), { scene: flags.scene === true ? null : flags.scene, at: asNumber(flags.at, '--at') });
      await saveProject(project, statePath);
      emitJson({ ok: true, state: statePath, feedback: event.feedback });
      return;
    }

    case 'history': {
      const panel = pos[1] ?? flags.panel ?? null;
      const scene = pos[2] ?? flags.scene ?? null;
      const { project } = await openProject(flags);
      const report = buildReport(project);
      const timeline = report.timeline.filter((e) => (!panel || e.panel === panel) && (!scene || e.scene === scene));
      const keys = report.keys
        .filter((k) => (!panel || k.panel === panel) && (!scene || k.scene === scene))
        .map((k) => ({ keyId: k.keyId, status: k.status, history: k.history, events: k.events }));
      emitJson({ timeline, keys, feedback: report.feedback.filter((f) => !panel || f.panel === panel) });
      return;
    }

    case 'serve': {
      const port = Number(flags.port ?? 8787);
      const host = flags.host === true ? '127.0.0.1' : (flags.host ?? '127.0.0.1');
      const statePath = resolve(flags.state ?? DEFAULT_STATE);
      let project;
      if (existsSync(statePath)) {
        project = await CommissionProject.load(statePath);
      } else {
        const { caseData } = await loadCase(flags.input ? resolve(flags.input) : DEFAULT_INPUT);
        project = CommissionProject.fromCase(caseData);
        await project.save(statePath);
      }
      const server = createCommissionServer(project, {
        onMutate: async () => { await project.save(statePath); },
      });
      await new Promise((resolveListen, rejectListen) => {
        server.once('error', rejectListen);
        server.listen(port, host, resolveListen);
      });
      const address = server.address();
      const actualPort = typeof address === 'object' && address ? address.port : port;
      const url = `http://${host}:${actualPort}`;
      process.stdout.write(JSON.stringify({ ok: true, serve: url, state: statePath, endpoints: ['/healthz', '/api/report', '/api/status', '/api/keys/<panel>/<scene>', 'POST /api/feedback', 'POST /api/trial', 'POST /api/write', 'POST /api/light', 'POST /api/handover'] }, null, 2) + '\n');
      const shutdown = () => server.close(() => process.exit(0));
      process.on('SIGINT', shutdown);
      process.on('SIGTERM', shutdown);
      return;
    }

    default:
      throw new CommissionError(`未知命令：${command}；运行 node commission.mjs help 查看用法`);
  }
}

const invokedDirectly = process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url;
if (invokedDirectly) {
  main().catch((error) => {
    if (error instanceof CommissionError) {
      console.error(`commission：${error.message}`);
      if (error.details) console.error(JSON.stringify(error.details, null, 2));
    } else {
      console.error('commission：' + (error?.stack ?? error?.message ?? String(error)));
    }
    process.exitCode = 1;
  });
}
