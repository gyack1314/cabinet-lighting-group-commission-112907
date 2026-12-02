// 可选的本地 HTTP 联调接口（零依赖）：供安装工 App / 现场页面读取交付板、
// 查询某键能否交还、登记反馈与试亮、执行交还门禁。默认只监听 127.0.0.1。
import { createServer } from 'node:http';
import { CommissionError, keyIdOf } from './project.mjs';
import { buildKeyVerdict, buildReport } from './report.mjs';

function sendJson(res, status, body) {
  const payload = JSON.stringify(body, null, 2);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(payload),
  });
  res.end(payload);
}

async function readJson(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 1_048_576) throw new CommissionError('请求体超过 1MB 上限');
    chunks.push(chunk);
  }
  if (chunks.length === 0) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch (error) {
    throw new CommissionError(`请求体不是合法 JSON：${error.message}`);
  }
}

export function createCommissionServer(project, { onMutate = null } = {}) {
  return createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      const pathname = url.pathname;

      if (req.method === 'GET' && pathname === '/healthz') {
        return sendJson(res, 200, { ok: true, tool: 'cabinet-lighting-commission' });
      }

      if (req.method === 'GET' && pathname === '/api/report') {
        return sendJson(res, 200, buildReport(project));
      }

      if (req.method === 'GET' && pathname === '/api/status') {
        const report = buildReport(project);
        return sendJson(res, 200, {
          delivery: report.delivery,
          analysis: {
            currentMount: report.analysis.currentMount,
            currentProvenRoute: report.analysis.currentProvenRoute,
            historicalMount: report.analysis.historicalMount,
            historicalProvenRoute: report.analysis.historicalProvenRoute,
          },
          keys: report.keys.map((k) => ({
            keyId: k.keyId, status: k.status, target: k.target,
            deliverable: k.engineering.engineeringDeliverable,
            canHandover: k.canHandover, delivered: k.delivered,
            blockers: k.blockers.map((b) => ({ code: b.code, message: b.message })),
          })),
          conflicts: report.conflicts.map((c) => ({ id: c.id, panel: c.panel, scene: c.scene, mount: c.mount, conclusion: c.conclusion })),
        });
      }

      const keyMatch = pathname.match(/^\/api\/keys\/([^/]+)\/([^/]+)$/);
      if (req.method === 'GET' && keyMatch) {
        const [, panel, scene] = keyMatch;
        if (!project.state.panels[panel]) throw new CommissionError(`面板不存在：${panel}`, { code: 'unknown-panel' });
        if (project.state.scenes[scene] === undefined) throw new CommissionError(`场景不存在：${scene}`, { code: 'unknown-scene' });
        return sendJson(res, 200, buildKeyVerdict(project, panel, scene, project.state.keys[keyIdOf(panel, scene)] ?? null));
      }

      if (req.method === 'POST') {
        const body = await readJson(req);
        let result;
        switch (pathname) {
          case '/api/feedback':
            if (!body.panel || !body.text) throw new CommissionError('feedback 需要 {panel, text}');
            result = project.cmdFeedback(body.panel, String(body.text), { scene: body.scene ?? null, at: body.at ?? null });
            break;
          case '/api/trial':
            if (body.out) {
              if (body.level === undefined) throw new CommissionError('单端试亮需要 {out, level}');
              result = project.cmdProbe(body.out, Number(body.level), body.at ?? project.state.clock);
            } else {
              if (!body.scene) throw new CommissionError('试亮需要 {scene} 或 {out, level}');
              result = project.cmdTrial(body.scene, body.at ?? project.state.clock);
            }
            break;
          case '/api/write':
            result = project.cmdWrite(body.panel, body.scene, body.at);
            break;
          case '/api/light':
            result = project.cmdLight(body.panel, body.scene, body.at);
            break;
          case '/api/handover':
            result = project.cmdHandover(body.panel, body.scene ?? null, body.at ?? null);
            break;
          case '/api/window':
            result = project.cmdWindow(body.panel, Number(body.start), Number(body.end));
            break;
          case '/api/rewire':
            result = project.cmdRewire(body.light, Number(body.mount), body.at);
            break;
          case '/api/add-light':
            result = project.cmdAddLight(body.id, body.modes ?? '0,1');
            break;
          case '/api/add-panel':
            result = project.cmdAddPanel(body.id, body.lights);
            break;
          case '/api/add-scene':
            result = project.cmdAddScene(body.id, body.target ?? body.set);
            break;
          default:
            return sendJson(res, 404, { error: `未知接口：${pathname}` });
        }
        await onMutate?.();
        return sendJson(res, 200, { ok: true, result });
      }

      return sendJson(res, 404, { error: `不支持 ${req.method} ${pathname}` });
    } catch (error) {
      const status = error instanceof CommissionError ? 409 : 500;
      return sendJson(res, status, { error: error.message, code: error.code ?? 'internal' });
    }
  });
}
