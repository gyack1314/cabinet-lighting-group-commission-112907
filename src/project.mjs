// 项目级联调状态：把 case.json 的动作流重放成可追溯的按键履历，
// 并提供安装工后续操作（写入回执、亮态确认、交还、试亮、开窗、
// 换线、增加柜体/面板/场景、接收反馈）与 JSON 持久化。
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import {
  adjudicate,
  buildConflict,
  checkObservation,
  drawForLevel,
  getRoute,
  matchSceneObservations,
  normalizeObservations,
  panelTarget,
  planScene,
} from './analysis.mjs';

export class CommissionError extends Error {
  constructor(message, { code = 'commission-error', details } = {}) {
    super(message);
    this.name = 'CommissionError';
    this.code = code;
    this.details = details;
  }
}

export const keyIdOf = (panel, scene) => `${panel}::${scene}`;

// 枚举项目里所有“按键”：动作流中出现过的 (面板,场景) 键，
// 加上资料中“场景格子全部属于该面板”的组合（含后加柜体/面板）。
export function enumerateKeys(state) {
  const result = [];
  const seen = new Set();
  for (const key of Object.values(state.keys ?? {})) {
    const id = keyIdOf(key.panel, key.scene);
    if (!seen.has(id)) {
      seen.add(id);
      result.push({ panel: key.panel, scene: key.scene, keyRecord: key });
    }
  }
  for (const [panel, lights] of Object.entries(state.panels ?? {})) {
    if (!Array.isArray(lights) || lights.length === 0) continue;
    for (const scene of Object.keys(state.scenes ?? {})) {
      const sceneLights = Object.keys(state.scenes[scene] ?? {});
      const belongs = sceneLights.length > 0 && sceneLights.every((l) => lights.includes(l));
      const id = keyIdOf(panel, scene);
      if (belongs && !seen.has(id)) {
        seen.add(id);
        result.push({ panel, scene, keyRecord: null });
      }
    }
  }
  return result;
}

function timeOf(action, fallback = null) {
  for (let i = action.length - 1; i >= 0; i--) {
    if (typeof action[i] === 'number' && Number.isFinite(action[i])) return action[i];
  }
  return fallback;
}

export function createState(caseData) {
  return {
    version: 1,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    lights: structuredClone(caseData.lights ?? {}),
    panels: structuredClone(caseData.panels ?? {}),
    scenes: structuredClone(caseData.scenes ?? {}),
    routes: structuredClone(caseData.routes ?? []),
    result: normalizeObservations(caseData),
    control: structuredClone(caseData.control ?? {}),
    actions: structuredClone(caseData.actions ?? []),
    events: [],
    keys: {},
    handovers: [],
    windows: [],
    mounts: [
      {
        mount: Math.min(...(caseData.result ?? []).map((o) => Number(o.mount)), 1),
        light: null,
        t: null,
        seq: 0,
        seed: true,
      },
    ],
    feedback: [],
    conflicts: [],
    clock: 0,
  };
}

export class CommissionProject {
  constructor(state) {
    if (!state || typeof state !== 'object') throw new CommissionError('项目状态无效');
    this.state = state;
  }

  static fromCase(caseData) {
    const project = new CommissionProject(createState(caseData));
    project.replay();
    return project;
  }

  static async load(path) {
    let text;
    try {
      text = await readFile(path, 'utf8');
    } catch (error) {
      throw new CommissionError(`无法读取项目状态 ${path}：${error.message}`, { cause: error });
    }
    let state;
    try {
      state = JSON.parse(text);
    } catch (error) {
      throw new CommissionError(`项目状态不是合法 JSON：${error.message}`);
    }
    return new CommissionProject(state);
  }

  async save(path) {
    this.state.updatedAt = new Date().toISOString();
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, JSON.stringify(this.state, null, 2) + '\n', 'utf8');
    return path;
  }

  adjudication() {
    return adjudicate(this.state);
  }

  ensureKey(panel, scene) {
    const id = keyIdOf(panel, scene);
    if (!this.state.keys[id]) {
      this.state.keys[id] = {
        panel,
        scene,
        offered: null,
        writeAck: null,
        lightAck: null,
        handover: null,
        trials: [],
        history: [],
      };
    }
    return this.state.keys[id];
  }

  // 场景 -> 面板：优先 lights 集合完全覆盖的面板，否则取包含任一目标格的面板。
  resolvePanelForScene(sceneId, explicitPanel = null) {
    if (explicitPanel) {
      if (!this.state.panels[explicitPanel]) {
        throw new CommissionError(`面板不存在：${explicitPanel}`, { code: 'unknown-panel' });
      }
      return explicitPanel;
    }
    const targetLights = Object.keys(this.state.scenes[sceneId] ?? {});
    const entries = Object.entries(this.state.panels);
    const exact = entries.find(([, lights]) =>
      Array.isArray(lights) && lights.length === targetLights.length && lights.every((l) => targetLights.includes(l)));
    if (exact) return exact[0];
    const partial = entries.find(([, lights]) => Array.isArray(lights) && lights.some((l) => targetLights.includes(l)));
    if (partial) return partial[0];
    throw new CommissionError(`场景 ${sceneId} 没有对应面板（panels 中找不到控制其灯带的面板）`, {
      code: 'unresolved-panel',
    });
  }

  mountAt(t) {
    const at = t == null ? this.state.clock : Number(t);
    let mount = this.state.mounts[0]?.mount ?? 1;
    for (const m of this.state.mounts) {
      if (m.t == null || m.t <= at) mount = m.mount;
    }
    return Number(mount);
  }

  log(action, extra = {}) {
    const seq = this.state.events.length + 1;
    const t = timeOf(action, extra.t ?? null);
    const event = { seq, kind: action[0], t, raw: action, ...extra };
    this.state.events.push(event);
    if (t != null) this.state.clock = Math.max(this.state.clock, t);
    return event;
  }

  // 从头重放全部动作（幂等：重建运行期履历，保留资料性字段）。
  replay() {
    this.state.events = [];
    this.state.keys = {};
    this.state.handovers = [];
    this.state.windows = [];
    this.state.feedback = [];
    this.state.conflicts = [];
    this.state.clock = 0;
    const seedMount = Math.min(...(this.state.result ?? []).map((o) => Number(o.mount)), 1);
    this.state.mounts = [{ mount: seedMount, light: null, t: null, seq: 0, seed: true }];
    for (const action of this.state.actions) this.applyAction(action, { replay: true });
    this.rebuildConflicts();
    return this.state;
  }

  applyAction(action, options = {}) {
    if (!Array.isArray(action)) throw new CommissionError('动作必须是数组');
    const [kind] = action;
    switch (kind) {
      case 'offer':
        return this.doOffer(action, options);
      case 'writeAck':
        return this.doWriteAck(action, options);
      case 'lightAck':
        return this.doLightAck(action, options);
      case 'handover':
        return this.doHandover(action, options);
      case 'requestTrial':
        return this.doRequestTrial(action, options);
      case 'openTrialWindow':
        return this.doOpenWindow(action, options);
      case 'rewire':
        return this.doRewire(action, options);
      case 'try':
        return this.doTry(action, options);
      case 'probe':
        return this.doProbe(action, options);
      case 'feedback':
        return this.doFeedback(action, options);
      case 'addLight':
        return this.doAddLight(action, options);
      case 'addPanel':
        return this.doAddPanel(action, options);
      case 'addScene':
        return this.doAddScene(action, options);
      default:
        return this.log(action, { warning: `未知动作类型：${kind}` });
    }
  }

  doOffer(action) {
    const [, a, b, c] = action;
    let panel;
    let scene;
    let at = null;
    if (b !== undefined && this.state.panels[a] && this.state.scenes[b] !== undefined) {
      panel = a;
      scene = b;
      at = typeof c === 'number' ? c : null;
    } else {
      scene = a;
      at = typeof b === 'number' ? b : null;
      panel = this.resolvePanelForScene(scene);
    }
    const key = this.ensureKey(panel, scene);
    key.offered = { t: at, seq: this.state.events.length + 1 };
    key.history.push({ t: at, type: 'offer', detail: `App 提供按键场景 ${scene}（面板 ${panel}）` });
    return this.log(action, { panel, scene, keyId: keyIdOf(panel, scene) });
  }

  doWriteAck(action) {
    const [, panel, scene, t] = action;
    if (!this.state.panels[panel]) throw new CommissionError(`writeAck 引用未知面板：${panel}`);
    if (this.state.scenes[scene] === undefined) throw new CommissionError(`writeAck 引用未知场景：${scene}`);
    const key = this.ensureKey(panel, scene);
    const seq = this.state.events.length + 1;
    key.writeAck = { t: t ?? null, seq };
    key.history.push({
      t: t ?? null,
      type: 'writeAck',
      detail: `面板 ${panel} 的按键「${scene}」写入回执（仅表示面板已收，不等于现场亮态）`,
    });
    return this.log(action, { panel, scene, keyId: keyIdOf(panel, scene), note: '写入回执不是亮态证据' });
  }

  currentMatches(panel, scene, at = this.state.clock) {
    const target = panelTarget(this.state, panel, scene);
    const all = matchSceneObservations(this.state, target);
    const mount = this.mountAt(at);
    const adj = this.adjudication();
    const gen = adj.generations.find((g) => g.mount === mount);
    const routeId = gen?.provenRouteId ?? adj.currentProvenRouteId;
    const route = routeId ? getRoute(this.state, routeId) : null;
    const compatible = [];
    for (const m of all) {
      const obs = this.state.result.find((o) => o.id === m.observationId);
      const okNow = route && obs ? checkObservation(route, obs, this.state.lights).consistent : false;
      compatible.push({ ...m, compatibleWithRoute: okNow, routeId: route?.id ?? null, atMount: mount });
    }
    return { target, mount, routeId, matches: compatible };
  }

  doLightAck(action) {
    const [, panel, scene, t] = action;
    if (!this.state.panels[panel]) throw new CommissionError(`lightAck 引用未知面板：${panel}`);
    const key = this.ensureKey(panel, scene);
    const seq = this.state.events.length + 1;
    const { target, mount, routeId, matches } = this.currentMatches(panel, scene, t ?? this.state.clock);
    const verified = matches.some((m) => m.matched);
    const compatible = matches.filter((m) => m.compatibleWithRoute);
    key.lightAck = {
      t: t ?? null,
      seq,
      mount,
      routeId,
      matched: matches.filter((m) => m.matched).map((m) => ({
        observationId: m.observationId,
        t: m.t,
        mount: m.mount,
        compatibleWithRoute: m.compatibleWithRoute,
      })),
      verified,
      target,
    };
    key.history.push({
      t: t ?? null,
      type: 'lightAck',
      detail: verified
        ? `现场实际亮态确认，匹配设备记录 ${key.lightAck.matched.map((m) => m.observationId).join('、')}；其中与代次 ${mount} 已证连线 ${routeId} 兼容：${compatible.map((m) => m.observationId).join('、') || '无'}`
        : `现场亮态确认，但没有任何 contact 记录与场景 ${scene} 的目标 ${JSON.stringify(target)} 精确匹配`,
    });
    return this.log(action, {
      panel, scene, keyId: keyIdOf(panel, scene), verified,
      matchedObservationIds: key.lightAck.matched.map((m) => m.observationId),
    });
  }

  evaluateGate(key, at = this.state.clock) {
    const blockers = [];
    const panel = key.panel;
    const scene = key.scene;
    if (!key.writeAck) {
      blockers.push({ code: 'missing-write-ack', message: `缺少按键写入回执 writeAck：面板 ${panel} 尚未确认收到「${scene}」按键` });
    }
    if (!key.lightAck) {
      blockers.push({ code: 'missing-light-ack', message: '缺少现场实际亮态确认 lightAck：写入回执只代表面板已收' });
    } else if (!key.lightAck.matched?.length) {
      blockers.push({ code: 'no-matching-observation', message: 'lightAck 没有匹配的独立感光贴(contact)试亮记录' });
    }
    if (key.writeAck && key.lightAck && key.writeAck.t != null && key.lightAck.t != null && key.lightAck.t < key.writeAck.t) {
      blockers.push({ code: 'light-before-write', message: '亮态确认时间早于按键写入回执，不能证明写入后的实际亮态' });
    }
    const mount = this.mountAt(at);
    const adj = this.adjudication();
    const gen = adj.generations.find((g) => g.mount === mount);
    const routeId = gen?.provenRouteId ?? adj.currentProvenRouteId;
    const route = routeId ? getRoute(this.state, routeId) : null;
    if (key.lightAck?.matched?.length && route) {
      const ok = key.lightAck.matched.some((m) => {
        const obs = this.state.result.find((o) => o.id === m.observationId);
        return obs && checkObservation(route, obs, this.state.lights).consistent;
      });
      if (!ok) {
        blockers.push({
          code: 'evidence-incompatible',
          message: `已有亮态证据与 t=${at} 所属代次 ${mount} 的已证连线 ${routeId} 不兼容，需在当前连线下重新试亮确认`,
        });
      }
    }
    if (route) {
      const target = panelTarget(this.state, panel, scene);
      const plan = planScene(this.state, route, target);
      if (!plan.feasible) {
        blockers.push({
          code: 'scene-infeasible',
          message: `场景 ${scene} 在代次 ${mount} 的连线 ${routeId} 下不可实现：${plan.conflicts.map((c) => c.detail).join('；')}`,
        });
      }
    }
    return { ok: blockers.length === 0, blockers, mount, routeId };
  }

  doHandover(action, options = {}) {
    const [, panel, t, sceneScope] = action;
    const at = t ?? this.state.clock;
    if (!this.state.panels[panel]) throw new CommissionError(`handover 引用未知面板：${panel}`);
    const candidates = Object.values(this.state.keys).filter((k) => k.panel === panel);
    const scoped = sceneScope ? candidates.filter((k) => k.scene === sceneScope) : candidates;
    if (sceneScope && scoped.length === 0) {
      throw new CommissionError(`面板 ${panel} 上没有场景 ${sceneScope} 的按键记录`);
    }
    const eligible = [];
    const rejected = [];
    for (const key of scoped) {
      if (key.handover) continue;
      const gate = this.evaluateGate(key, at);
      if (gate.ok) eligible.push({ key, gate });
      else rejected.push({ keyId: keyIdOf(key.panel, key.scene), blockers: gate.blockers });
    }
    if (!options.replay && eligible.length === 0) {
      throw new CommissionError(
        `面板 ${panel} 暂不能交还：没有同时满足“写入回执 + 写入后实际亮态证据 + 当前连线可实现”的按键`,
        { code: 'handover-gate', details: rejected },
      );
    }
    const seq = this.state.events.length + 1;
    const handedIds = [];
    for (const { key } of eligible) {
      key.handover = { t: at ?? null, seq, scope: sceneScope ? 'key' : 'panel' };
      key.history.push({
        t: at ?? null,
        type: 'handover',
        detail: `面板 ${panel} 的按键「${key.scene}」完成签字交还（写入回执与实际亮态齐备）`,
      });
      handedIds.push(keyIdOf(key.panel, key.scene));
    }
    const record = {
      id: `handover-${this.state.handovers.length + 1}`,
      seq,
      t: at ?? null,
      panel,
      sceneScope: sceneScope ?? null,
      keys: handedIds,
      rejected,
    };
    this.state.handovers.push(record);
    return this.log(action, { ...record });
  }

  doRequestTrial(action) {
    const [, scene, t] = action;
    const panel = this.resolvePanelForScene(scene);
    const key = this.ensureKey(panel, scene);
    key.history.push({ t: t ?? null, type: 'requestTrial', detail: `申请逐键试亮场景 ${scene}` });
    const plan = this.planTrial(scene, t ?? this.state.clock, { persist: false });
    key.lastPlan = { at: plan.at, allowed: plan.allowed, violations: plan.violations.length };
    return this.log(action, { panel, scene, keyId: keyIdOf(panel, scene), trial: { allowed: plan.allowed, violations: plan.violations } });
  }

  doOpenWindow(action) {
    const [, panel, start, end] = action;
    if (!this.state.panels[panel]) throw new CommissionError(`试亮窗口引用未知面板：${panel}`);
    const record = {
      id: `window-${this.state.windows.length + 1}`,
      panel,
      start: Number(start),
      end: Number(end),
      seq: this.state.events.length + 1,
    };
    this.state.windows.push(record);
    return this.log(action, { window: record });
  }

  doRewire(action) {
    const [, light, mount, t] = action;
    if (!(light in this.state.lights)) {
      // 换线对象可能是新增柜体格子；允许，但登记为未在型号表中的格子。
      this.state.lights[light] ??= { modes: [0, 1] };
    }
    const record = { light, mount: Number(mount), t: t ?? null, seq: this.state.events.length + 1 };
    this.state.mounts.push(record);
    this.rebuildConflicts();
    return this.log(action, { rewire: record, note: '换线开启新的共同装配代次，只改变实际供电关系' });
  }

  // 试亮安全核心：给定本次实际通电的格子，检查已交还面板是否有覆盖时刻的窗口授权。
  checkProtection(at, energized) {
    const violations = [];
    const grants = [];
    for (const item of energized) {
      const containingPanels = Object.entries(this.state.panels)
        .filter(([, lights]) => Array.isArray(lights) && lights.includes(item.light))
        .map(([p]) => p);
      for (const p of containingPanels) {
        const handed = this.state.handovers.find((h) => h.panel === p && (h.t == null || Number(h.t) <= Number(at)));
        if (!handed) continue;
        const win = this.state.windows.find((w) => w.panel === p && Number(at) >= w.start && Number(at) <= w.end);
        if (win) {
          grants.push({ light: item.light, panel: p, windowId: win.id, handoverId: handed.id });
        } else {
          violations.push({
            light: item.light,
            panel: p,
            handoverId: handed.id,
            handedAt: handed.t,
            reason: `格子 ${item.light} 所属面板 ${p} 已在 t=${handed.t} 交还，且 t=${at} 没有覆盖该时刻的试亮窗口；本次试亮不得点亮它`,
          });
        }
      }
    }
    return { violations, grants };
  }

  // 单端通断试亮（调整试亮）：直接对某个输出发某一档命令，
  // 按当前代次已证连线推算受电格子并做同样的交还安全检查。
  planRawTrial({ out, level, at = this.state.clock }) {
    const mount = this.mountAt(at);
    const adj = this.adjudication();
    const gen = adj.generations.find((g) => g.mount === mount) ?? adj.currentGeneration;
    const routeId = gen?.provenRouteId ?? adj.currentProvenRouteId;
    const route = routeId ? getRoute(this.state, routeId) : null;
    const lvl = Number(level);
    const energized = [];
    if (route && lvl > 0) {
      for (const light of route.leads[out] ?? []) {
        const modes = this.state.lights[light]?.modes ?? [0, 1];
        energized.push({ light, out, level: lvl, modeSupported: modes.map(Number).includes(lvl), modes });
      }
    }
    const { violations, grants } = this.checkProtection(at, energized);
    const current = route
      ? (route.leads[out] ?? []).reduce((sum) => sum + drawForLevel(lvl), 0)
      : 0;
    return {
      kind: 'raw',
      at,
      out,
      level: lvl,
      mount,
      routeId,
      energized,
      expectedCurrent: current,
      violations,
      grants,
      allowed: violations.length === 0 && Boolean(route),
    };
  }

  // 试亮安全规划：计算场景所需单端命令，检查已交还格子是否被未授权点亮。
  planTrial(scene, at = this.state.clock, { persist = true } = {}) {
    if (this.state.scenes[scene] === undefined) throw new CommissionError(`未知场景：${scene}`);
    const panel = this.resolvePanelForScene(scene);
    const mount = this.mountAt(at);
    const adj = this.adjudication();
    const gen = adj.generations.find((g) => g.mount === mount) ?? adj.currentGeneration;
    const routeId = gen?.provenRouteId ?? adj.currentProvenRouteId;
    const route = routeId ? getRoute(this.state, routeId) : null;
    const target = panelTarget(this.state, panel, scene);
    const plan = route ? planScene(this.state, route, target) : { feasible: false, commands: {}, conflicts: [{ detail: '当前代次没有站得住的候选连线' }] };

    const activeWindows = this.state.windows.filter((w) => w.panel === panel && Number(at) >= w.start && Number(at) <= w.end);
    const energized = [];
    for (const [out, level] of Object.entries(plan.commands ?? {})) {
      if (Number(level) > 0 && route) {
        for (const light of route.leads[out] ?? []) {
          energized.push({ light, out, level: Number(level) });
        }
      }
    }
    const { violations, grants } = this.checkProtection(at, energized);

    const evidenceMatches = matchSceneObservations(this.state, target).map((m) => ({
      observationId: m.observationId,
      t: m.t,
      mount: m.mount,
      trusted: m.trusted,
    }));

    const result = {
      at,
      scene,
      panel,
      mount,
      routeId,
      target,
      plan,
      commands: plan.commands ?? {},
      energized,
      activeWindows: activeWindows.map((w) => w.id),
      grants,
      violations,
      allowed: Boolean(plan.feasible) && violations.length === 0,
      evidenceMatches,
    };

    if (persist) {
      const key = this.ensureKey(panel, scene);
      key.trials.push({
        at,
        allowed: result.allowed,
        commands: result.commands,
        energized: result.energized.map((e) => e.light),
        violations: result.violations,
        evidenceMatches: result.evidenceMatches.map((m) => m.observationId),
        seq: this.state.events.length + 1,
      });
    }
    return result;
  }

  // 多个场景逐个验证：每个场景独立做安全规划，互不累加观测。
  planTrialSequence(sceneIds, at = this.state.clock) {
    return sceneIds.map((scene) => this.planTrial(scene, at, { persist: false }));
  }

  doTry(action) {
    const [, scene, t] = action;
    const plan = this.planTrial(scene, t ?? this.state.clock, { persist: true });
    const panel = plan.panel;
    const key = this.ensureKey(panel, scene);
    key.history.push({
      t: plan.at,
      type: 'try',
      detail: plan.allowed
        ? `试亮 ${scene}：命令 ${JSON.stringify(plan.commands)}；安全检查通过（窗口 ${plan.activeWindows.join(',') || '无'}）；匹配记录 ${plan.evidenceMatches.map((m) => m.observationId).join('、') || '无'}`
        : [
            plan.plan?.feasible ? null : `场景在 t=${plan.at} 代次 ${plan.mount} 的连线 ${plan.routeId ?? '?'} 下不可实现：${(plan.plan?.conflicts ?? []).map((c) => c.detail).join('；')}`,
            ...plan.violations.map((v) => v.reason),
          ].filter(Boolean).join('；') || `试亮 ${scene} 未通过规划检查`,
    });
    return this.log(action, {
      panel, scene, keyId: keyIdOf(panel, scene),
      allowed: plan.allowed,
      violations: plan.violations,
      commands: plan.commands,
      evidenceMatches: plan.evidenceMatches.map((m) => m.observationId),
    });
  }

  doProbe(action) {
    const [, out, level, t] = action;
    const plan = this.planRawTrial({ out, level: Number(level), at: t ?? this.state.clock });
    this.state.probes ??= [];
    this.state.probes.push({ ...plan, seq: this.state.events.length + 1 });
    return this.log(action, {
      probe: { out, level: plan.level, mount: plan.mount, routeId: plan.routeId, allowed: plan.allowed, energized: plan.energized.map((e) => e.light), violations: plan.violations },
      allowed: plan.allowed,
      violations: plan.violations,
    });
  }

  doFeedback(action) {
    // 兼容 ["feedback", panel, text, t] 与 ["feedback", panel, scene, text, t]
    const [, p, a, b, c] = action;
    let panel = p;
    let scene = null;
    let text;
    let t = null;
    if (typeof a === 'string' && this.state.scenes[a] !== undefined && typeof b === 'string') {
      scene = a;
      text = b;
      t = typeof c === 'number' ? c : null;
    } else {
      text = a;
      t = typeof b === 'number' ? b : null;
    }
    const record = {
      id: `feedback-${this.state.feedback.length + 1}`,
      panel,
      scene,
      text,
      t,
      seq: this.state.events.length + 1,
      receivedAt: new Date().toISOString(),
    };
    this.state.feedback.push(record);
    return this.log(action, { panel, scene, feedback: record });
  }

  doAddLight(action) {
    const [, id, modes] = action;
    const list = Array.isArray(modes) ? modes.map(Number) : String(modes).split(',').map((x) => Number(x.trim())).filter((x) => Number.isFinite(x));
    this.state.lights[id] = { modes: list.length ? list : [0, 1] };
    return this.log(action, { light: id, modes: this.state.lights[id].modes });
  }

  doAddPanel(action) {
    const [, id, lights] = action;
    const list = Array.isArray(lights) ? lights : String(lights).split(',').map((x) => x.trim()).filter(Boolean);
    for (const l of list) {
      if (!this.state.lights[l]) throw new CommissionError(`新增面板引用了未知柜体格子：${l}（请先 add-light）`);
    }
    this.state.panels[id] = list;
    return this.log(action, { panel: id, lights: list });
  }

  doAddScene(action) {
    const [, id, target] = action;
    const obj = typeof target === 'string'
      ? Object.fromEntries(target.split(',').map((pair) => {
          const [l, v] = pair.split('=');
          return [l.trim(), Number(v)];
        }))
      : structuredClone(target ?? {});
    this.state.scenes[id] = obj;
    return this.log(action, { scene: id, target: obj });
  }

  rebuildConflicts() {
    const conflicts = [];
    const seen = new Set();
    const adj = this.adjudication();
    const historicalMount = Number(this.state.control?.replayMount ?? adj.mounts[0] ?? 1);
    const demandKinds = new Set(['requestTrial', 'try', 'lightAck', 'writeAck', 'offer']);
    for (const { panel, scene } of enumerateKeys(this.state)) {
      const mounts = new Set([historicalMount]);
      for (const ev of this.state.events) {
        if (demandKinds.has(ev.kind) && ev.panel === panel && ev.scene === scene && ev.t != null) {
          mounts.add(this.mountAt(ev.t));
        }
      }
      for (const mount of mounts) {
        const conflict = buildConflict(this.state, { panelId: panel, sceneId: scene, mount, adjudication: adj });
        if (conflict && !seen.has(conflict.id)) {
          seen.add(conflict.id);
          conflicts.push(conflict);
        }
      }
    }
    this.state.conflicts = conflicts;
    return conflicts;
  }

  // —— 供 CLI 调用的语义化操作（都会追加动作并保留履历）——
  cmdOffer(scene, opts = {}) {
    const action = opts.panel ? ['offer', opts.panel, scene, opts.at ?? null] : ['offer', scene, opts.at ?? null];
    return this.applyAction(action);
  }

  cmdWrite(panel, scene, at) {
    return this.applyAction(['writeAck', panel, scene, at ?? this.state.clock + 1]);
  }

  cmdLight(panel, scene, at) {
    return this.applyAction(['lightAck', panel, scene, at ?? this.state.clock + 1]);
  }

  cmdHandover(panel, scene = null, at = null) {
    return this.applyAction(['handover', panel, at ?? this.state.clock + 1, scene ?? null]);
  }

  cmdTrial(scene, at = this.state.clock) {
    // 规划只做一次（persist:false）；applyAction('try') 内的 doTry 会登记唯一一条试亮记录。
    const plan = this.planTrial(scene, at, { persist: false });
    const event = this.applyAction(['try', scene, at]);
    return { plan, event };
  }

  cmdProbe(out, level, at = this.state.clock) {
    const plan = this.planRawTrial({ out, level, at });
    const event = this.applyAction(['probe', out, level, at]);
    return { plan, event };
  }

  cmdWindow(panel, start, end) {
    return this.applyAction(['openTrialWindow', panel, start, end]);
  }

  cmdRewire(light, mount, at) {
    return this.applyAction(['rewire', light, mount, at ?? this.state.clock + 1]);
  }

  cmdAddLight(id, modes) {
    return this.applyAction(['addLight', id, modes]);
  }

  cmdAddPanel(id, lights) {
    return this.applyAction(['addPanel', id, lights]);
  }

  cmdAddScene(id, target) {
    return this.applyAction(['addScene', id, target]);
  }

  cmdFeedback(panel, text, opts = {}) {
    const action = opts.scene
      ? ['feedback', panel, opts.scene, text, opts.at ?? null]
      : ['feedback', panel, text, opts.at ?? null];
    return this.applyAction(action);
  }
}
