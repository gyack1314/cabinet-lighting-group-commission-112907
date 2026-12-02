// 把项目状态与纯分析结果装配成交付报告，并提供中文文本视图。
import {
  assessContrastChecks,
  checkObservation,
  findIsolationTests,
  getRoute,
  matchSceneObservations,
  panelTarget,
  planScene,
  trustedContacts,
} from './analysis.mjs';
import { enumerateKeys, keyIdOf } from './project.mjs';

function deriveStatus(key, verdict) {
  if (key.handover) return 'handed-over';
  if (key.lightAck?.verified && key.lightAck.matched?.length) return 'light-confirmed';
  if (key.writeAck) return 'write-received';
  if (key.offered) return 'offered';
  return 'registered';
}

export function buildKeyVerdict(project, panel, scene, keyRecord = null) {
  const s = project.state;
  const adj = project.adjudication();
  const key = keyRecord ?? {
    panel, scene, offered: null, writeAck: null, lightAck: null, handover: null, trials: [], history: [],
  };
  const target = panelTarget(s, panel, scene);

  const routePlans = s.routes.map((route) => ({
    routeId: route.id,
    ...planScene(s, route, target),
  }));

  const currentRoute = adj.currentProvenRouteId ? getRoute(s, adj.currentProvenRouteId) : null;
  const historicalRoute = adj.historicalProvenRouteId ? getRoute(s, adj.historicalProvenRouteId) : null;
  const currentPlan = currentRoute ? planScene(s, currentRoute, target) : null;
  const historicalPlan = historicalRoute ? planScene(s, historicalRoute, target) : null;

  const evidenceAll = matchSceneObservations(s, target);
  const compatibleWithCurrent = evidenceAll.filter((m) => {
    const obs = s.result.find((o) => o.id === m.observationId);
    return obs && currentRoute ? checkObservation(currentRoute, obs, s.lights).consistent : false;
  });
  const compatibleWithHistorical = evidenceAll.filter((m) => {
    const obs = s.result.find((o) => o.id === m.observationId);
    return obs && historicalRoute ? checkObservation(historicalRoute, obs, s.lights).consistent : false;
  });

  const gateAt = key.handover?.t ?? s.clock;
  const gate = project.evaluateGate(key, gateAt);

  const engineeringDeliverable = Boolean(
    currentPlan?.feasible && (compatibleWithCurrent.length > 0 || key.handover),
  );

  // 该键所用输出是否都有“受控格子集合一致”的单端隔离试亮（允许跨代次延续：
  // 换线未触及的独立回路仍沿用早已证实的隔离证据）。
  const isoTests = findIsolationTests(s, adj);
  const planOutputs = Object.keys(currentPlan?.commands ?? {});
  const isolationConfirmed = Boolean(
    currentRoute && planOutputs.length > 0 &&
    planOutputs.every((out) => isoTests.some((iso) => iso.out === out &&
      JSON.stringify([...iso.controlled].sort()) ===
      JSON.stringify([...(currentRoute.leads[out] ?? [])].sort()))),
  );

  return {
    keyId: keyIdOf(panel, scene),
    panel,
    scene,
    target,
    status: deriveStatus(key),
    engineering: {
      currentMount: adj.currentMount,
      currentRouteId: adj.currentProvenRouteId,
      isolationConfirmed,
      currentPlan: currentPlan && { feasible: currentPlan.feasible, commands: currentPlan.commands, conflicts: currentPlan.conflicts },
      historicalMount: adj.historicalMount,
      historicalRouteId: adj.historicalProvenRouteId,
      historicalPlan: historicalPlan && { feasible: historicalPlan.feasible, commands: historicalPlan.commands, conflicts: historicalPlan.conflicts },
      routePlans: routePlans.map((p) => ({ routeId: p.routeId, feasible: p.feasible, commands: p.commands, conflictCount: p.conflicts.length })),
      evidence: evidenceAll.map((m) => ({
        observationId: m.observationId, t: m.t, mount: m.mount,
        compatibleWithCurrent: compatibleWithCurrent.some((c) => c.observationId === m.observationId),
        compatibleWithHistorical: compatibleWithHistorical.some((c) => c.observationId === m.observationId),
      })),
      engineeringDeliverable,
    },
    events: {
      offered: key.offered ?? null,
      writeAck: key.writeAck ?? null,
      lightAck: key.lightAck ? {
        t: key.lightAck.t,
        verified: key.lightAck.verified,
        matched: key.lightAck.matched,
      } : null,
      handover: key.handover ?? null,
    },
    trials: key.trials ?? [],
    gate,
    canHandover: !key.handover && gate.ok,
    blockers: gate.blockers,
    delivered: Boolean(key.handover),
    history: key.history ?? [],
  };
}

export function buildReport(project) {
  const s = project.state;
  project.rebuildConflicts();
  const adj = project.adjudication();

  const ambientExclusions = adj.observations.flatMap((o) =>
    trustedContacts(o).excluded.map((e) => ({ observationId: o.id, t: o.t, out: o.out, ...e })));

  const isolationTests = findIsolationTests(s, adj);
  const contrastChecks = assessContrastChecks(s, adj, isolationTests);

  // 所有按键（动作流出现过的 + 面板/场景归属组合，含后加项目）都出现在交付板上。
  const verdicts = enumerateKeys(s).map(({ panel, scene, keyRecord }) =>
    buildKeyVerdict(project, panel, scene, keyRecord));

  const handedOver = verdicts.filter((v) => v.delivered).map((v) => v.keyId);
  const provenAwaitingPaperwork = verdicts.filter((v) => !v.delivered && v.engineering.engineeringDeliverable).map((v) => ({
    keyId: v.keyId,
    missing: v.blockers.map((b) => b.code),
  }));
  const notReady = verdicts.filter((v) => !v.delivered && !v.engineering.engineeringDeliverable).map((v) => ({
    keyId: v.keyId,
    blockers: v.blockers.map((b) => b.code),
    conflicts: s.conflicts.filter((c) => c.panel === v.panel && c.scene === v.scene).map((c) => c.id),
  }));

  const nextActions = [];
  for (const v of verdicts) {
    if (v.delivered) {
      if (v.engineering.currentPlan && !v.engineering.currentPlan.feasible) {
        nextActions.push({ keyId: v.keyId, action: 'rewire-or-retrial', detail: '已交还按键在当前代次连线下不可实现，需要重新换线/试亮并再次签字' });
      }
      continue;
    }
    const codes = v.blockers.map((b) => b.code);
    if (codes.includes('missing-write-ack')) {
      nextActions.push({
        keyId: v.keyId,
        command: `node commission.mjs write ${v.panel} ${v.scene} --at ${s.clock + 1}`,
        detail: '先把按键场景写入面板，取得 writeAck（仅代表面板已收）',
      });
    }
    if (codes.includes('missing-light-ack') || codes.includes('no-matching-observation') || codes.includes('evidence-incompatible')) {
      nextActions.push({
        keyId: v.keyId,
        command: `node commission.mjs trial ${v.scene} --at ${s.clock + 1} && node commission.mjs light ${v.panel} ${v.scene} --at ${s.clock + 2}`,
        detail: '在当前连线下逐端试亮，用 contact 感光贴与电流确认实际亮态，再登记 lightAck',
      });
    }
    if (v.gate.ok) {
      nextActions.push({
        keyId: v.keyId,
        command: `node commission.mjs handover ${v.panel} --scene ${v.scene} --at ${s.clock + 3}`,
        detail: '写入回执与实际亮态齐备，可以签字交还该按键/面板',
      });
    }
    if (codes.includes('scene-infeasible')) {
      const conflict = s.conflicts.find((c) => c.panel === v.panel && c.scene === v.scene);
      nextActions.push({
        keyId: v.keyId,
        action: 'review-conflict',
        detail: conflict
          ? `该场景在已证连线下不可实现：查看冲突 ${conflict.id} 的来源与降级选项${conflict.resolution ? '；或按 resolution 换线后重试' : ''}`
          : '该场景在当前连线下不可实现，需更换候选连线或选择降级场景',
      });
    }
  }

  return {
    meta: {
      tool: 'cabinet-lighting-commission',
      version: '1.0.0',
      generatedAt: new Date().toISOString(),
      clock: s.clock,
      stateVersion: s.version,
    },
    analysis: {
      currentMount: adj.currentMount,
      historicalMount: adj.historicalMount,
      currentProvenRoute: adj.currentProvenRouteId,
      historicalProvenRoute: adj.historicalProvenRouteId,
      independentPanel: adj.independentPanel,
      generations: adj.generations.map((g) => ({
        mount: g.mount,
        observationIds: g.observationIds,
        survivingRoutes: g.survivingRoutes,
        provenRouteId: g.provenRouteId,
        ambiguous: g.ambiguous,
        noSurvivor: g.noSurvivor,
        routes: g.routes.map((r) => ({
          routeId: r.routeId,
          survives: r.survives,
          supportingObservationIds: r.supportingObservationIds,
          contradictionDetails: r.contradictionDetails,
          checks: r.checks.map((c) => ({
            observationId: c.observationId, t: c.t, out: c.out, level: c.level, consistent: c.consistent,
            contradictions: c.contradictions,
            findings: c.findings,
          })),
        })),
      })),
      ambientExclusions,
      isolationTests,
      contrastChecks,
    },
    keys: verdicts,
    conflicts: s.conflicts,
    safety: {
      windows: s.windows,
      handovers: s.handovers,
      trialChecks: verdicts.flatMap((v) => v.trials.map((t) => ({ keyId: v.keyId, ...t }))),
    },
    feedback: s.feedback,
    timeline: s.events.map((e) => ({ seq: e.seq, kind: e.kind, t: e.t, panel: e.panel ?? null, scene: e.scene ?? null, allowed: e.allowed ?? null, warning: e.warning ?? null })),
    delivery: {
      handedOver,
      provenAwaitingPaperwork,
      notReady,
    },
    nextActions,
  };
}

function pad(text, width) {
  const str = String(text);
  return str.length >= width ? str : str + ' '.repeat(width - str.length);
}

export function formatTextReport(report) {
  const lines = [];
  const a = report.analysis;
  let section = 0;
  const heading = (title) => `${++section}、${title}`;
  lines.push('== 柜内灯带分组试亮与现场交还 · 联调报告 ==');
  lines.push(`合成时钟 t=${report.meta.clock}；当前装配代次 mount=${a.currentMount}（已证连线 ${a.currentProvenRoute ?? '无唯一结论'}）；旧图回放代次 mount=${a.historicalMount}（${a.historicalProvenRoute ?? '无'}）`);
  if (a.independentPanel) lines.push(`资料指定独立回路项目：${a.independentPanel}（其输出关系在候选图中一致，换线不影响其交付）`);
  lines.push('');

  lines.push(heading('候选连线在试亮观测下的裁决（按装配代次）'));
  for (const g of a.generations) {
    lines.push(`· mount ${g.mount}：观测 ${g.observationIds.join(', ')}；存活候选 ${g.survivingRoutes.join(', ') || '无'}`);
    for (const r of g.routes) {
      lines.push(`   - ${r.routeId}: ${r.survives ? '站得住 ✓' : '被观测推翻 ✗'}`);
      for (const c of r.contradictionDetails ?? []) {
        lines.push(`       冲突 ${c.observationId}: ${c.detail}`);
      }
    }
  }
  lines.push('');

  lines.push(heading('环境光偏差甄别'));
  if (a.ambientExclusions.length === 0) lines.push('· 没有被排除的 ambient 读数。');
  for (const e of a.ambientExclusions) {
    lines.push(`· ${e.observationId}(t=${e.t}) ${e.light}: ${e.reason}`);
  }
  lines.push('');

  lines.push(heading('隔离端确认（同代次单端分别试亮）'));
  for (const iso of a.isolationTests) {
    lines.push(`· mount${iso.mount} ${iso.observationId} t=${iso.t} ${iso.out}@${iso.level}: ${iso.note}（电流 ${iso.current}，带载 ${iso.loadCount} 段）`);
  }
  for (const c of a.contrastChecks ?? []) {
    lines.push(`· 相反操作判定 ${c.panel}：场景 ${c.scenes.join(' vs ')} ${c.isolationConfirmed ? '已由隔离端确认，可相反操作' : '缺少隔离端确认，不能判两路相反'}（证据 ${c.isolationRefs.join(',') || '无'}）`);
  }
  lines.push('');

  lines.push(heading('按键交付板'));
  lines.push(`${pad('按键', 22)}${pad('状态', 18)}${'目标'}`);
  for (const k of report.keys) {
    lines.push(`${pad(k.keyId, 22)}${pad(k.status, 18)}${JSON.stringify(k.target)}`);
    if (k.events.writeAck) lines.push(`    writeAck@${k.events.writeAck.t}（面板已收，非亮态）`);
    if (k.events.lightAck) {
      lines.push(`    lightAck@${k.events.lightAck.t} verified=${k.events.lightAck.verified} 证据=[${k.events.lightAck.matched.map((m) => m.observationId).join(',')}]`);
    }
    if (k.events.handover) lines.push(`    handover@${k.events.handover.t} 已签字交还`);
    if (!k.delivered && k.blockers.length) {
      for (const b of k.blockers) lines.push(`    阻塞[${b.code}] ${b.message}`);
    }
    if (k.canHandover) lines.push('    → 门禁齐备，可执行 handover 交还。');
  }
  lines.push('');

  lines.push(heading('冲突来源与降级选项（履历保留）'));
  if (report.conflicts.length === 0) lines.push('· 没有冲突记录。');
  for (const c of report.conflicts) {
    lines.push(`· [${c.id}] ${c.panel}/${c.scene} 目标 ${JSON.stringify(c.target)} @mount${c.mount}（${c.routeId ?? '无已证连线'}）`);
    lines.push(`  结论：${c.conclusion}`);
    for (const src of c.sources) {
      lines.push(`  来源[${src.kind}] ${src.statement ?? src.detail ?? ''}`);
    }
    lines.push('  可交付降级选项：');
    for (const d of c.degraded) lines.push(`    - ${d.label}${d.evidenceRefs?.length ? `（证据 ${d.evidenceRefs.join(',')}）` : '（待补试亮）'}`);
    if (c.resolution) lines.push(`  解决路径：${c.resolution.statement}（证据 ${c.resolution.evidenceRefs.join(',')}；隔离 ${c.resolution.isolationRefs.join(',')}）`);
  }
  lines.push('');

  lines.push(heading('试亮安全与交还窗口'));
  for (const w of report.safety.windows) lines.push(`· 窗口 ${w.id} 面板 ${w.panel} t∈[${w.start},${w.end}]`);
  for (const h of report.safety.handovers) lines.push(`· 交还 ${h.id} 面板 ${h.panel} t=${h.t} 按键=[${h.keys.join(',') || '无'}]`);
  for (const t of report.safety.trialChecks) {
    lines.push(`· 试亮 ${t.keyId}@t=${t.at} allowed=${t.allowed} 通电格=[${(t.energized ?? []).join(',')}]`);
    for (const v of t.violations ?? []) lines.push(`    阻止: ${v.reason}`);
  }
  lines.push('');

  if (report.feedback.length) {
    lines.push(heading('项目收到的反馈'));
    for (const f of report.feedback) lines.push(`· [${f.id}] ${f.panel}${f.scene ? '/' + f.scene : ''}: ${f.text}`);
    lines.push('');
  }

  lines.push(heading('建议下一步'));
  if (report.nextActions.length === 0) lines.push('· 所有按键均已交还且无待办。');
  for (const n of report.nextActions) {
    lines.push(`· ${n.keyId}: ${n.detail}`);
    if (n.command) lines.push(`    $ ${n.command}`);
  }
  return lines.join('\n') + '\n';
}
