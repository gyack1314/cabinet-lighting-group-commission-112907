// 柜内灯带分组试亮的纯分析内核。
// 所有结论都只来自 case 资料：设备试亮记录 result、候选连线 routes、
// 灯带型号 modes、场景 scenes 与动作流 actions。不做任何网络/硬件访问。

export const AMBIENT_CHANGED = 'changed';

// 合成电流刻度（资料自述“所有灯带及电流均为合成刻度”）：
// 单段 level=1 电流 4（obs-3/obs-5），level=2 电流 6（obs-4），
// 即单段电流 draw(level) = 2 * (level + 1)；共用输出按 lead 段数累加
// （obs-1/obs-2 两段 level=1 => 8）。
export function drawForLevel(level) {
  return 2 * (Number(level) + 1);
}

export function observationId(index) {
  return `obs-${index + 1}`;
}

// 给原始记录补上稳定 id，保持数组顺序（不同亮度是不同观测，绝不合并）。
export function normalizeObservations(caseData) {
  return (caseData.result ?? []).map((raw, index) => ({
    id: observationId(index),
    ...raw,
  }));
}

// 只承认 type=contact 的独立感光贴读数为灯带真实亮态；
// type=ambient 的读数是环境光通道，ambient=changed（柜门打开光线偏差）
// 时尤其不能当成灯带点亮证据。
export function trustedContacts(observation) {
  const trusted = {};
  const excluded = [];
  for (const [light, reading] of Object.entries(observation.seen ?? {})) {
    const type = reading?.type;
    if (type === 'contact') {
      trusted[light] = Number(reading.value);
    } else {
      excluded.push({
        light,
        type: type ?? 'unknown',
        value: reading?.value ?? null,
        ambient: observation.ambient ?? null,
        reason:
          observation.ambient === AMBIENT_CHANGED
            ? '柜门/环境光变化下的 ambient 读数，属于光线偏差，不计入灯带亮态'
            : 'ambient 通道读数不是独立感光贴(contact)证据，不计入灯带亮态',
      });
    }
  }
  return { trusted, excluded };
}

// 老灯带只能全开/全关：命令档不在型号 modes 中时，非零命令按其最高非零档
// （即全开）预测；mode 0 始终为关。
export function predictedLevel(lightDef, commandedLevel) {
  const modes = Array.isArray(lightDef?.modes) ? lightDef.modes.map(Number) : [0, 1];
  const level = Number(commandedLevel);
  if (modes.includes(level)) return level;
  const nonzero = modes.filter((m) => m > 0);
  return nonzero.length ? Math.max(...nonzero) : 0;
}

export function routeLeads(route, output) {
  return route?.leads?.[output] ?? [];
}

export function expectedCurrent(route, observation) {
  return routeLeads(route, observation.out).reduce(
    (sum) => sum + drawForLevel(observation.level),
    0,
  );
}

// 逐条观测检验一条候选连线是否站得住。
export function checkObservation(route, observation, lights) {
  const findings = [];
  const { trusted, excluded } = trustedContacts(observation);
  const leads = routeLeads(route, observation.out);
  const leadSet = new Set(leads);

  for (const item of excluded) {
    findings.push({
      channel: 'sensor',
      ok: true,
      kind: 'ambient-excluded',
      light: item.light,
      detail: `${item.light} 的 ${item.type} 读数(value=${item.value})已排除：${item.reason}`,
      excluded: item,
    });
  }

  // 单端试亮一次只通一个输出；未挂在该输出上的格子应当为 0。
  for (const [light, value] of Object.entries(trusted)) {
    if (leadSet.has(light)) {
      const expected = predictedLevel(lights[light], observation.level);
      const ok = expected === value;
      findings.push({
        channel: 'contact',
        ok,
        kind: ok ? 'contact-match' : 'contact-mismatch',
        light,
        expected,
        observed: value,
        detail: ok
          ? `${light} 感光贴读数 ${value} 与 ${route.id}.${observation.out}@${observation.level} 的预测一致`
          : `${light} 感光贴读数为 ${value}，但候选连线 ${route.id} 下 ${observation.out} 应使其为 ${expected}`,
      });
    } else {
      const ok = value === 0;
      findings.push({
        channel: 'contact',
        ok,
        kind: ok ? 'contact-unaffected' : 'contact-unexpected-on',
        light,
        expected: 0,
        observed: value,
        detail: ok
          ? `${light} 不在 ${route.id}.${observation.out} 的 lead 中，读数 0（未受本端命令影响）`
          : `${light} 不在 ${route.id}.${observation.out} 的 lead 中，却读到 ${value}，说明该输出实际带动了它`,
      });
    }
  }

  // 电流是独立的电气佐证：合成刻度下应等于各受电段电流之和。
  const expectedI = expectedCurrent(route, observation);
  const actualI = Number(observation.current);
  const currentOk = expectedI === actualI;
  const loadCountFromCurrent = actualI / drawForLevel(observation.level);
  findings.push({
    channel: 'current',
    ok: currentOk,
    kind: currentOk ? 'current-match' : 'current-mismatch',
    expected: expectedI,
    observed: actualI,
    expectedLoads: leads.length,
    loadCountFromCurrent: Number.isInteger(loadCountFromCurrent)
      ? loadCountFromCurrent
      : Number(loadCountFromCurrent.toFixed(2)),
    detail: currentOk
      ? `电流 ${actualI} 与 ${leads.length} 个受电段（每段 ${drawForLevel(observation.level)}）吻合`
      : `电流 ${actualI} 不等于候选连线预测 ${expectedI}（按 ${leads.length} 个 lead、每段 ${drawForLevel(observation.level)} 计）；电流反推带载段数 ${loadCountFromCurrent}`,
  });

  // 型号档位约束：命令档必须是该灯带允许的亮度档（作为信息性冲突）。
  for (const light of leads) {
    const modes = lights[light]?.modes ?? [];
    if (!modes.map(Number).includes(Number(observation.level))) {
      findings.push({
        channel: 'mode',
        ok: false,
        kind: 'unsupported-command-level',
        light,
        level: observation.level,
        modes,
        detail: `${light} 是仅支持 ${JSON.stringify(modes)} 档的老灯带，命令档 ${observation.level} 不在其型号档位内`,
      });
    }
  }

  const hardFailures = findings.filter((f) => !f.ok && (f.channel === 'contact' || f.channel === 'current'));
  return {
    observationId: observation.id,
    t: observation.t,
    out: observation.out,
    level: observation.level,
    mount: observation.mount,
    consistent: hardFailures.length === 0,
    findings,
    contradictions: hardFailures.map((f) => f.detail),
  };
}

// 按装配代次(mount)分别裁决候选连线。换线会更改共同的装配代次，
// 不同代次的观测不能混在一起否定/支持同一张图。
export function adjudicate(caseData) {
  const observations = normalizeObservations(caseData);
  const lights = caseData.lights ?? {};
  const rewireMounts = (caseData.actions ?? [])
    .filter((a) => Array.isArray(a) && a[0] === 'rewire')
    .map((a) => Number(a[2]));
  const mountSet = new Set([
    ...observations.map((o) => Number(o.mount)),
    ...rewireMounts,
  ]);
  const mounts = [...mountSet].sort((a, b) => a - b);

  const generations = mounts.map((mount) => {
    const rows = observations.filter((o) => Number(o.mount) === mount);
    const routeResults = (caseData.routes ?? []).map((route) => {
      const checks = rows.map((o) => checkObservation(route, o, lights));
      const survives = checks.every((c) => c.consistent);
      const contradictionCount = checks.reduce((n, c) => n + c.contradictions.length, 0);
      return {
        routeId: route.id,
        survives,
        checks,
        contradictionCount,
        supportingObservationIds: checks.filter((c) => c.consistent).map((c) => c.observationId),
        contradictionDetails: checks.flatMap((c) =>
          c.contradictions.map((detail) => ({ observationId: c.observationId, detail }))),
      };
    });
    const survivingRoutes = routeResults.filter((r) => r.survives).map((r) => r.routeId);
    return {
      mount,
      observationIds: rows.map((o) => o.id),
      routes: routeResults,
      survivingRoutes,
      provenRouteId: survivingRoutes.length === 1 ? survivingRoutes[0] : null,
      ambiguous: survivingRoutes.length > 1,
      noSurvivor: survivingRoutes.length === 0,
    };
  });

  const currentMount = mounts.length ? Math.max(...mounts) : null;
  const historicalMount = Number(caseData.control?.replayMount ?? mounts[0] ?? 1);
  const currentGeneration = generations.find((g) => g.mount === currentMount) ?? null;
  const historicalGeneration = generations.find((g) => g.mount === historicalMount) ?? null;

  return {
    observations,
    mounts,
    generations,
    currentMount,
    historicalMount,
    currentProvenRouteId: currentGeneration?.provenRouteId ?? null,
    historicalProvenRouteId: historicalGeneration?.provenRouteId ?? null,
    independentPanel: caseData.control?.independent ?? null,
  };
}

export function getRoute(caseData, routeId) {
  return (caseData.routes ?? []).find((r) => r.id === routeId) ?? null;
}

// 反查：每个格子挂在哪个输出上（候选图中每格仅属于一个输出）。
export function invertLeads(route) {
  const map = {};
  for (const [out, lights] of Object.entries(route?.leads ?? {})) {
    for (const light of lights) {
      (map[light] ??= []).push(out);
    }
  }
  return map;
}

// 判断一个场景目标 {light: level} 在某条连线下能否被一组单输出命令实现。
// 核心约束：同一输出(共用返回线/sameLeads)上的所有格子只能收到同一个档位；
// 且命令档必须在每块灯带的型号 modes 内。
export function planScene(caseData, route, target) {
  const lights = caseData.lights ?? {};
  const inv = invertLeads(route);
  const groups = new Map(); // out -> Map(light -> target)
  const unwired = [];

  for (const [light, rawLevel] of Object.entries(target ?? {})) {
    const level = Number(rawLevel);
    const outs = inv[light] ?? [];
    if (outs.length === 0) {
      unwired.push({ light, target: level });
      continue;
    }
    // 资料中的候选图每格只挂一个输出；若数据出现多输出，取第一个并记录。
    const out = outs[0];
    if (!groups.has(out)) groups.set(out, new Map());
    groups.get(out).set(light, level);
  }

  const commands = {};
  const conflicts = [];
  for (const [out, members] of groups) {
    const entries = [...members.entries()].map(([light, level]) => ({ light, target: level }));
    const levels = [...new Set(entries.map((m) => m.target))];
    if (levels.length > 1) {
      conflicts.push({
        type: 'shared-lead-differential',
        routeId: route?.id ?? null,
        out,
        members: entries,
        levels,
        detail: `输出 ${out} 共用同一根供电/返回线，却被要求同时给出 ${entries
          .map((m) => `${m.light}=${m.target}`)
          .join('、')}；单端一次只有一个档位，一格亮另一格暗在此连线下不可能`,
      });
    }
    const common = levels.length === 1 ? levels[0] : null;
    if (common !== null) commands[out] = common;
    for (const { light, target } of entries) {
      const modes = (lights[light]?.modes ?? []).map(Number);
      if (!modes.includes(target)) {
        conflicts.push({
          type: 'mode-unsupported',
          routeId: route?.id ?? null,
          out,
          light,
          target,
          modes,
          detail: `${light} 的型号只支持 ${JSON.stringify(modes)} 档，场景要求 ${target} 档无法实现`,
        });
      }
    }
  }

  for (const item of unwired) {
    conflicts.push({
      type: 'unwired-light',
      routeId: route?.id ?? null,
      ...item,
      detail: `格子 ${item.light} 不在候选连线 ${route?.id} 的任何输出 lead 中，没有供电关系`,
    });
  }

  return {
    routeId: route?.id ?? null,
    feasible: conflicts.length === 0,
    commands,
    conflicts,
    groups: Object.fromEntries(
      [...groups.entries()].map(([out, members]) => [out, [...members.entries()].map(([light, level]) => ({ light, target: level }))]),
    ),
  };
}

// 把面板负责的格子补全为完整场景目标（未写明的格子按 0 关处理）。
export function panelTarget(caseData, panelId, sceneId) {
  const panelLights = caseData.panels?.[panelId] ?? [];
  const scene = caseData.scenes?.[sceneId] ?? {};
  const target = {};
  for (const light of panelLights) target[light] = Number(scene[light] ?? 0);
  // 场景里若有面板外的格子，也一并保留（跨面板引用时可见）。
  for (const [light, level] of Object.entries(scene)) {
    if (!(light in target)) target[light] = Number(level);
  }
  return target;
}

// 用 contact 证据匹配某个场景目标的试亮记录（逐档精确，不跨亮度累加）。
export function matchSceneObservations(caseData, target, { mount = null } = {}) {
  const adj = adjudicate(caseData);
  return adj.observations
    .map((obs) => ({ obs, index: adj.observations.indexOf(obs) }))
    .filter(({ obs }) => (mount == null ? true : Number(obs.mount) === Number(mount)))
    .map(({ obs }) => {
      const { trusted, excluded } = trustedContacts(obs);
      const matched = Object.entries(target).every(([light, level]) => trusted[light] === Number(level));
      return {
        observationId: obs.id,
        t: obs.t,
        mount: obs.mount,
        out: obs.out,
        level: obs.level,
        current: obs.current,
        matched,
        trusted,
        excluded,
      };
    })
    .filter((m) => m.matched);
}

// 同一代次内、用单端分别试亮确认“隔离端”的记录对：
// 某输出单独通电时，contact 亮态集合恰好等于该输出在已证连线下的 lead，
// 且电流反推带载段数一致。这是判定两套场景可相反操作的前提。
export function findIsolationTests(caseData, adjudication = adjudicate(caseData)) {
  const out = [];
  for (const gen of adjudication.generations) {
    if (!gen.provenRouteId) continue;
    const route = getRoute(caseData, gen.provenRouteId);
    for (const check of gen.routes.find((r) => r.routeId === gen.provenRouteId)?.checks ?? []) {
      const obs = adjudication.observations.find((o) => o.id === check.observationId);
      if (!obs) continue;
      const { trusted } = trustedContacts(obs);
      const leads = routeLeads(route, obs.out);
      const nonzero = Object.entries(trusted)
        .filter(([, v]) => Number(v) > 0)
        .map(([l]) => l)
        .sort();
      const expectedNonzero = [...leads].sort();
      const loadCount = Number(obs.current) / drawForLevel(obs.level);
      const isolated =
        JSON.stringify(nonzero) === JSON.stringify(expectedNonzero) &&
        Number.isInteger(loadCount) &&
        loadCount === leads.length &&
        check.consistent;
      if (isolated) {
        const unaffected = Object.entries(trusted)
          .filter(([l, v]) => !leads.includes(l) && Number(v) === 0)
          .map(([l]) => l);
        out.push({
          mount: gen.mount,
          routeId: route.id,
          observationId: obs.id,
          t: obs.t,
          out: obs.out,
          level: obs.level,
          controlled: leads,
          observedLevels: Object.fromEntries(leads.map((l) => [l, trusted[l]])),
          unaffected,
          current: obs.current,
          loadCount,
          note:
            unaffected.length > 0
              ? `单端 ${obs.out} 试亮只带动 ${leads.join('+')}，${unaffected.join('、')} 保持 0，隔离端得到确认`
              : `单端 ${obs.out} 试亮带动 ${leads.join('+')}（共用输出的耦合表现，本身不证明隔离）`,
        });
      }
    }
  }
  return out;
}

// 判定同一面板上被多套场景共同引用的格子，是否已具备“相反操作”的隔离端证据：
// 场景之间出现一格亮/另一格暗（或档位不同）的对立需求时，它们共用的输出关系
// 必须有单端隔离试亮支撑（输出对应的受控格子集合与当前已证连线一致）。
export function assessContrastChecks(caseData, adjudication = adjudicate(caseData), isolation = findIsolationTests(caseData, adjudication)) {
  const result = [];
  for (const [panel, panelLights] of Object.entries(caseData.panels ?? {})) {
    const panelScenes = Object.entries(caseData.scenes ?? {}).filter(([, target]) =>
      Object.keys(target ?? {}).length > 0 && Object.keys(target).every((l) => panelLights.includes(l)));
    for (let i = 0; i < panelScenes.length; i++) {
      for (let j = i + 1; j < panelScenes.length; j++) {
        const [sceneA, targetA] = panelScenes[i];
        const [sceneB, targetB] = panelScenes[j];
        const lights = panelLights.filter((l) => l in targetA || l in targetB);
        const opposite = lights.some((l) =>
          (Number(targetA[l] ?? 0) === 0 && Number(targetB[l] ?? 0) > 0) ||
          (Number(targetB[l] ?? 0) === 0 && Number(targetA[l] ?? 0) > 0));
        const differentGears = lights.some((l) => Number(targetA[l] ?? 0) !== Number(targetB[l] ?? 0));
        if (!opposite || !differentGears) continue;

        const currentRoute = adjudication.currentProvenRouteId
          ? getRoute(caseData, adjudication.currentProvenRouteId)
          : null;
        const planA = currentRoute ? planScene(caseData, currentRoute, panelTarget(caseData, panel, sceneA)) : null;
        const planB = currentRoute ? planScene(caseData, currentRoute, panelTarget(caseData, panel, sceneB)) : null;
        const neededOuts = new Set([
          ...Object.keys(planA?.commands ?? {}),
          ...Object.keys(planB?.commands ?? {}),
        ]);
        const refs = new Set();
        let confirmed = Boolean(currentRoute && neededOuts.size > 0);
        for (const out of neededOuts) {
          const leadKey = JSON.stringify([...(currentRoute?.leads[out] ?? [])].sort());
          const hit = isolation.find((iso) => iso.out === out &&
            JSON.stringify([...iso.controlled].sort()) === leadKey);
          if (hit) refs.add(hit.observationId);
          else confirmed = false;
        }
        result.push({
          panel,
          scenes: [sceneA, sceneB],
          targets: [targetA, targetB],
          requiredOutputs: [...neededOuts],
          currentRouteId: adjudication.currentProvenRouteId,
          isolationConfirmed: confirmed,
          isolationRefs: [...refs].sort(),
          statement: `面板 ${panel} 的场景 ${sceneA} 与 ${sceneB} 共同引用 ${lights.join('、')} 且要求相反/不同档位；${confirmed ? `隔离端已由 ${[...refs].join('、')} 确认，两路可以相反操作` : '缺少隔离端确认，不能判定两路可相反操作'}`,
        });
      }
    }
  }
  return result;
}

// 为“某代次已证连线下场景做不到”构造冲突来源与可交付降级选项。
export function buildConflict(caseData, { panelId, sceneId, mount, adjudication }) {
  const adj = adjudication ?? adjudicate(caseData);
  const target = panelTarget(caseData, panelId, sceneId);
  const gen = adj.generations.find((g) => g.mount === Number(mount));
  const routeId = gen?.provenRouteId ?? null;
  const route = routeId ? getRoute(caseData, routeId) : null;
  const plan = route ? planScene(caseData, route, target) : null;

  if (plan?.feasible) return null;

  const primaryConflict = plan?.conflicts[0] ?? {
    type: 'no-proven-route',
    detail: `装配代次 ${mount} 没有唯一站得住的候选连线`,
  };

  // 冲突来源：把证据链（观测 -> 连线拓扑 -> 场景要求 -> 型号约束）串起来。
  const sources = [];
  if (route) {
    const outIds = new Set(
      (plan?.conflicts ?? [])
        .filter((c) => c.out)
        .map((c) => c.out),
    );
    const evidenceRefs = (gen?.routes.find((r) => r.routeId === route.id)?.checks ?? [])
      .filter((c) => outIds.has(c.out))
      .map((c) => c.observationId);
    sources.push({
      kind: 'wiring-topology',
      routeId: route.id,
      mount: gen.mount,
      leads: route.leads,
      outputs: [...outIds],
      evidenceRefs,
      statement: `代次 ${gen.mount} 的试亮记录证明候选连线 ${route.id} 站得住：${[...outIds]
        .map((o) => `${o} 共用 [${(route.leads[o] ?? []).join(', ')}]`)
        .join('；')}（返回线/共用输出 sameLeads）`,
    });
  }
  sources.push({
    kind: 'scene-demand',
    panel: panelId,
    scene: sceneId,
    target,
    statement: `原按键场景 ${sceneId} 要求 ${Object.entries(target)
      .map(([l, v]) => `${l}=${v}`)
      .join('、')}`,
  });
  for (const c of plan?.conflicts ?? []) {
    sources.push({ kind: 'constraint', conflictType: c.type, detail: c.detail, ...c });
  }

  // 该连线下同面板格子可达的联合状态（共用输出档位取型号交集）。
  const panelLights = caseData.panels?.[panelId] ?? [];
  const reachable = [];
  if (route) {
    const inv = invertLeads(route);
    const outs = new Set(panelLights.map((l) => inv[l]?.[0]).filter(Boolean));
    for (const out of outs) {
      const members = route.leads[out] ?? [];
      const gearSets = members.map((l) => (caseData.lights[l]?.modes ?? [0, 1]).map(Number));
      const commonGears = gearSets.reduce((acc, gears) => acc.filter((g) => gears.includes(g)), gearSets[0] ?? [0]);
      for (const gear of commonGears) {
        const state = Object.fromEntries(panelLights.map((l) => [l, members.includes(l) ? gear : Number(caseData.scenes?.[sceneId]?.[l] ?? 0)]));
        reachable.push({ out, level: gear, state });
      }
    }
  }

  // 降级选项：同面板格子下在该连线下确实可实现的既有场景 + 全关。
  // 只考虑场景格子全部属于本面板的场景，避免把别的柜体回路当成降级项。
  const panelLightSet = new Set(panelLights);
  const degraded = [];
  for (const [otherScene, otherSceneRaw] of Object.entries(caseData.scenes ?? {})) {
    const otherSceneLights = Object.keys(otherSceneRaw ?? {});
    if (otherSceneLights.length === 0 || !otherSceneLights.every((l) => panelLightSet.has(l))) continue;
    const otherTarget = panelTarget(caseData, panelId, otherScene);
    if (JSON.stringify(otherTarget) === JSON.stringify(target)) continue;
    const otherPlan = route ? planScene(caseData, route, otherTarget) : null;
    const evidence = matchSceneObservations(caseData, otherTarget, { mount: Number(mount) })
      .map((m) => m.observationId);
    if (otherPlan?.feasible) {
      degraded.push({
        id: `degraded-scene-${otherScene}`,
        kind: 'existing-scene',
        scene: otherScene,
        target: otherTarget,
        commands: otherPlan.commands,
        evidenceRefs: evidence,
        label: `改用已验证场景「${otherScene}」（${Object.entries(otherTarget).map(([l, v]) => `${l}=${v}`).join(' / ')}）`,
      });
    }
  }
  const offTarget = Object.fromEntries(panelLights.map((l) => [l, 0]));
  const offPlan = route ? planScene(caseData, route, offTarget) : null;
  if (offPlan?.feasible) {
    degraded.push({
      id: 'degraded-off',
      kind: 'off',
      scene: null,
      target: offTarget,
      commands: offPlan.commands,
      evidenceRefs: matchSceneObservations(caseData, offTarget, { mount: Number(mount) }).map((m) => m.observationId),
      label: '降级为整格全关（L=0/R=0，o1=0），可作为停止/收尾键',
    });
  }
  for (const [i, r] of reachable.entries()) {
    const already = degraded.some((d) => JSON.stringify(d.target) === JSON.stringify(r.state));
    if (!already) {
      degraded.push({
        id: `degraded-reachable-${i + 1}`,
        kind: 'reachable-state',
        target: r.state,
        commands: { [r.out]: r.level },
        label: `共用档可达状态 ${Object.entries(r.state).map(([l, v]) => `${l}=${v}`).join(' / ')}（需补试亮确认）`,
      });
    }
  }

  // 后续代次若已让原场景成立，记录换线解决路径；冲突本身保留履历不删除。
  let resolution = null;
  for (const gen2 of adjudication.generations) {
    if (gen2.mount <= Number(mount) || !gen2.provenRouteId) continue;
    const route2 = getRoute(caseData, gen2.provenRouteId);
    const plan2 = planScene(caseData, route2, target);
    if (plan2.feasible) {
      const iso = findIsolationTests(caseData, adjudication).filter((x) => x.mount === gen2.mount);
      resolution = {
        mount: gen2.mount,
        routeId: gen2.provenRouteId,
        commands: plan2.commands,
        evidenceRefs: gen2.observationIds,
        isolationRefs: iso.map((x) => x.observationId),
        statement: `换线后代次 ${gen2.mount} 由单端分别试亮确认 ${gen2.provenRouteId}（${Object.entries(route2.leads).map(([o, ls]) => `${o}→[${ls.join(',')}]`).join('；')}），原场景恢复可交付`,
      };
      break;
    }
  }

  const universallyImpossible = (caseData.routes ?? []).every((r) => !planScene(caseData, r, target).feasible)
    && adjudication.generations.every((g) => !g.provenRouteId || !planScene(caseData, getRoute(caseData, g.provenRouteId), target).feasible);

  return {
    id: `conflict-${panelId}-${sceneId}@mount${mount}`,
    panel: panelId,
    scene: sceneId,
    target,
    mount: Number(mount),
    routeId,
    demand: primaryConflict.type,
    universallyImpossible,
    sources,
    degraded,
    resolution,
    retained: true,
    conclusion: universallyImpossible
      ? '所有候选连线/已证代次都无法实现该一格亮一格暗的原场景，只能交付降级选项'
      : `代次 ${mount} 的已证连线无法实现该场景；需保留冲突来源与降级选项${resolution ? '，后续换线已给出解决路径' : ''}`,
  };
}
