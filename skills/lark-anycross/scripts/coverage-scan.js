// 告警覆盖扫描：在已登录的集成平台控制台页面里跑（浏览器开发者工具或 Claude in Chrome 的页面脚本）。
// 查三件事：
//   1. 有开着的流程、却没有开着的告警流程的项目；
//   2. 开着的流程里，没被本项目任何开着的告警流程盯住的；
//   3. 一直在转的接力流程（自己调自己、最近两天跑了 10 次以上）里，没报到告警中心、或报到时没带自己网址的（断了没人拉起）。
//      按需跑一次、遍历完就停的不算；看门那种报 check 带网址的也算报到了。
// 只读：只调页面自己的查询接口，不写任何东西。结果放在 window.__coverage，也存进 localStorage 的 __coverage。
// 用法：先把告警中心的流程 ID 填进 CENTER（它自己不该被转发盯，不然出错会绕圈），再整段执行；
// 跑完（几十秒到几分钟）执行 window.__coverageSummary() 看结果，三项都是空且扫描完整才算全覆盖。
// 回归：node skills/lark-anycross/scripts/coverage-scan.test.mjs
(async () => {
  const CENTER = ''; // 告警中心的流程 ID
  const MAX_PAGES = 20;
  const CTL = Symbol.for('anycross.coverageScan.ctl');
  const CANCELLED = Symbol('cancelled');
  const prevCtl = window[CTL];
  const runId = ((prevCtl && prevCtl.id) || 0) + 1;
  if (prevCtl && typeof prevCtl.stop === 'function') {
    try { prevCtl.stop(); } catch {}
  }
  const ac = typeof AbortController === 'function' ? new AbortController() : null;
  let aborted = false;
  const ctl = {
    id: runId,
    stop: () => {
      aborted = true;
      if (ac) { try { ac.abort(); } catch {} }
    },
  };
  window[CTL] = ctl;
  const isCurrent = () => !aborted && window[CTL] === ctl;

  const ck = n => {
    const raw = (String((document && document.cookie) || '').match(new RegExp('(?:^|;\\s*)' + n + '=([^;]+)')) || [])[1] || '';
    try { return decodeURIComponent(raw); } catch { return raw; }
  };
  const H = { 'content-type': 'application/json', 'x-csrf-token': ck('anycross_csrf_token') };
  const req = async (u, opts, allowCodes) => {
    if (!isCurrent()) throw CANCELLED;
    const r = await fetch(u, ac ? Object.assign({}, opts, { signal: ac.signal }) : opts);
    if (!isCurrent()) throw CANCELLED;
    if (!r || !r.ok) throw new Error(`HTTP ${r ? r.status : '无响应'}`);
    let j;
    try { j = await r.json(); } catch (e) { throw new Error(`非 JSON 响应: ${e.message}`); }
    if (!isCurrent()) throw CANCELLED;
    if (!j || typeof j !== 'object') throw new Error('返回格式异常');
    if (j.code != null && j.code !== 0 && !(allowCodes && allowCodes.includes(j.code))) {
      throw new Error(`接口错误 code=${j.code}${j.msg || j.message ? ' ' + (j.msg || j.message) : ''}`);
    }
    return j;
  };
  const get = u => req(u, { credentials: 'include' });
  window.__coverage = { done: false, status: 'running', complete: false, truncated: false, errors: [], startedAt: Date.now() };

  const projects = [];
  const seenProjects = new Set();
  const flows = [];
  const seenFlows = new Set();
  const rows = [];
  const errors = [];
  let truncated = false;
  let fatal = false;

  try {
    let totalProjects = null;
    for (let page = 1; page <= MAX_PAGES; page++) {
      if (!isCurrent()) throw CANCELLED;
      let arr;
      try {
        const r = await req('/webapi/project/detail/batch', {
          method: 'POST', credentials: 'include', headers: H,
          body: JSON.stringify({ param: '', filterQuery: { projectType: 'normal', ignoreQueryDesc: true }, pageQuery: { page, pageSize: 40 }, sortType: 1 }),
        });
        arr = r.data && typeof r.data === 'object'
          ? (Array.isArray(r.data.projects) ? r.data.projects : Object.values(r.data).find(v => Array.isArray(v)))
          : null;
        if (!Array.isArray(arr)) throw new Error('项目列表格式异常');
        if (typeof r.data.total === 'number' && Number.isFinite(r.data.total) && r.data.total >= 0) {
          totalProjects = r.data.total;
        }
      } catch (e) {
        if (e === CANCELLED || !isCurrent()) throw CANCELLED;
        errors.push({ stage: 'projects', page, message: e && e.message ? e.message : String(e) });
        if (page === 1) fatal = true;
        else truncated = true;
        break;
      }
      let added = 0;
      for (const p of arr) {
        const id = p && (p.projectID || p.id);
        if (!id) { errors.push({ stage: 'projects', page, message: '项目缺少 ID' }); continue; }
        if (seenProjects.has(id)) continue;
        seenProjects.add(id);
        projects.push({ id, name: p.name || p.projectName || id });
        added++;
      }
      if (totalProjects !== null && seenProjects.size >= totalProjects) break;
      if (arr.length === 0) {
        if (totalProjects !== null && seenProjects.size < totalProjects) {
          truncated = true;
          errors.push({ stage: 'projects', page, message: `项目分页提前结束（仅拿到 ${seenProjects.size}/${totalProjects} 个）` });
        }
        break;
      }
      if (arr.length < 40) {
        if (totalProjects === null) break;
        if (added === 0) {
          truncated = true;
          errors.push({ stage: 'projects', page, message: `第 ${page} 页全为重复项目，且仍少于总数（${seenProjects.size}/${totalProjects}）` });
          break;
        }
      } else if (added === 0) {
        truncated = true;
        errors.push({ stage: 'projects', page, message: `第 ${page} 页全为重复项目，已提前停止分页` });
        break;
      }
      if (page === MAX_PAGES) {
        truncated = true;
        errors.push({ stage: 'projects', page, message: `项目分页达到上限（${MAX_PAGES} 页），结果可能不完整` });
      }
    }

    const walk = (nodes, p) => {
      if (!Array.isArray(nodes)) return;
      for (const n of nodes) {
        if (!n || typeof n !== 'object') {
          errors.push({ stage: 'files', pid: p.id, project: p.name, message: '目录树存在空节点或异常节点' });
          continue;
        }
        if (n.type === 2) {
          if (!n.resourceID) {
            errors.push({ stage: 'files', pid: p.id, project: p.name, message: '流程缺少 resourceID' });
          } else {
            const key = p.id + '/' + n.resourceID;
            if (!seenFlows.has(key)) {
              seenFlows.add(key);
              flows.push({ pid: p.id, project: p.name, id: n.resourceID, name: n.name });
            }
          }
        }
        if (Array.isArray(n.childResourceNodes)) walk(n.childResourceNodes, p);
      }
    };
    for (const p of projects) {
      if (!isCurrent()) throw CANCELLED;
      try {
        const res = await get('/webapi/projects/' + p.id + '/files');
        const d = res.data;
        if (d == null) throw new Error('目录树 data 为空');
        walk(Array.isArray(d) ? d : [d], p);
      } catch (e) {
        if (e === CANCELLED || !isCurrent()) throw CANCELLED;
        errors.push({ stage: 'files', pid: p.id, project: p.name, message: e && e.message ? e.message : String(e) });
      }
    }

    const parseDef = (raw) => {
      if (raw == null || raw === '') throw new Error('流程定义为空');
      const def = typeof raw === 'string' ? JSON.parse(raw) : raw;
      if (!def || typeof def !== 'object' || Array.isArray(def)) throw new Error('流程定义格式异常');
      if (def.steps !== undefined && !Array.isArray(def.steps)) throw new Error('流程 steps 格式异常');
      return def;
    };
    const hasVal = (v) => {
      if (v == null) return false;
      if (typeof v === 'string') return v.trim().length > 0;
      if (typeof v === 'object') return typeof v.value === 'string' ? v.value.trim().length > 0 : Boolean(v.value);
      return Boolean(v);
    };
    // 报到节点：请求体里 type=ok 且 job=自己，或 type=check（看门）的 HTTP 节点
    const body = s => s && s.parameters && s.parameters.raw_body && s.parameters.raw_body.value && s.parameters.raw_body.value.content && s.parameters.raw_body.value.content.value;

    for (const f of flows) {
      if (!isCurrent()) throw CANCELLED;
      let row;
      try {
        const d = (await get('/webapi/v2/flows/' + f.id)).data;
        if (!d || typeof d !== 'object') throw new Error('流程详情 data 为空');
        if (!d.isPublished || !d.isEnabled) continue;
        let rawDef;
        const verId = d.latestVersion && d.latestVersion.id != null ? String(d.latestVersion.id).trim() : '';
        if (verId) {
          const vd = (await get('/webapi/flows/' + f.id + '/versions/' + encodeURIComponent(verId))).data;
          if (!vd || typeof vd !== 'object') throw new Error('已发布版本 data 为空');
          rawDef = vd.flowDefinition != null && vd.flowDefinition !== '' ? vd.flowDefinition : vd.definition;
        } else {
          rawDef = d.flowDefinition
            || (d.published && d.published.definition)
            || (d.draft && d.draft.definition)
            || d.definition;
        }
        const def = parseDef(rawDef);
        const steps = def.steps || [];
        const s0 = steps[0] && typeof steps[0] === 'object' ? steps[0] : null;
        const trig = String((s0 && s0.id) || '').replace(/-?\d+$/, '');
        const watched = trig === 'alert_trigger' ? (JSON.stringify((s0 && s0.parameters && s0.parameters.alertRules) || '').match(/\d{19}/g) || []) : [];
        const me = (JSON.stringify((s0 && s0.parameters && s0.parameters.webhook) || '').match(/https:\/\/open\.feishu\.cn\/[^"\\]+/) || [''])[0];
        const rest = steps.slice(1);
        const raw = JSON.stringify(rest.map(s => (s && s.parameters) || {}));
        const selfLoop = me ? raw.includes(me) : false;
        const report = rest.find(s => { const c = body(s); return c && c.type && ((c.type.value === 'ok' && c.job && c.job.value === f.id) || c.type.value === 'check'); });
        const reportRevive = !!(report && hasVal(body(report).revive));
        row = Object.assign({}, f, { trig, watched, selfLoop, report: !!report, reportRevive, recent: 0 });
      } catch (e) {
        if (e === CANCELLED || !isCurrent()) throw CANCELLED;
        errors.push({ stage: 'flow', pid: f.pid, project: f.project, id: f.id, name: f.name, message: e && e.message ? e.message : String(e) });
        continue;
      }

      if (row.selfLoop && !row.reportRevive) {
        try {
          const now = Date.now();
          const r = await req('/webapi/flow_log/search_flow_log', {
            method: 'POST', credentials: 'include', headers: H,
            body: JSON.stringify({ timeRange: { left: now - 2 * 86400000, right: now }, projectList: [[f.pid]], flowList: [[f.id]], pageSize: 1, page: 1, asc: false, debug: false }),
          }, [15100002]);
          if (r.code === 15100002) {
            row.recent = 0;
          } else {
            if (!r.data || typeof r.data !== 'object' || typeof r.data.count !== 'number' || !Number.isFinite(r.data.count) || r.data.count < 0) {
              throw new Error('日志返回缺少有效 count');
            }
            row.recent = r.data.count;
          }
        } catch (e) {
          if (e === CANCELLED || !isCurrent()) throw CANCELLED;
          row.logFailed = true;
          errors.push({ stage: 'flow_log', pid: f.pid, project: f.project, id: f.id, name: f.name, message: e && e.message ? e.message : String(e) });
        }
      }
      rows.push(row);
    }
  } catch (e) {
    if (e === CANCELLED || !isCurrent()) return;
    fatal = true;
    errors.push({ stage: 'fatal', message: e && e.message ? e.message : String(e) });
  } finally {
    if (!isCurrent()) return;
    const alertOn = rows.filter(r => r.trig === 'alert_trigger');
    const work = rows.filter(r => r.trig !== 'alert_trigger' && r.id !== CENTER);
    const watchedBy = new Set(alertOn.flatMap(r => r.watched.map(w => r.pid + '/' + w)));
    const projNoAlert = [...new Set(work.map(r => r.pid))].filter(pid => !alertOn.some(a => a.pid === pid))
      .map(pid => (projects.find(p => p.id === pid) || {}).name || pid);
    const unwatched = work.filter(r => !watchedBy.has(r.pid + '/' + r.id)).map(r => ({ project: r.project, name: r.name, id: r.id }));
    const loopsNoRevive = work.filter(r => r.selfLoop && !(r.report && r.reportRevive) && r.recent >= 10).map(r => ({ project: r.project, name: r.name, id: r.id, report: r.report }));
    const complete = errors.length === 0 && !truncated && !fatal;
    const status = complete ? 'ok' : (fatal ? 'failed' : 'partial');

    window.__coverage = { done: true, status, complete, truncated, errors, at: new Date().toISOString(), enabled: work.length, alertFlows: alertOn.length, projNoAlert, unwatched, loopsNoRevive };
    try { localStorage.setItem('__coverage', JSON.stringify(window.__coverage)); } catch {}
  }
})();

window.__coverageSummary = () => {
  let c = window.__coverage;
  if (!c || typeof c !== 'object') {
    try { c = JSON.parse(localStorage.getItem('__coverage') || '{}'); } catch { c = {}; }
  }
  if (!c || typeof c !== 'object' || Array.isArray(c) || !c.done) return '还在跑';
  const errs = Array.isArray(c.errors) ? c.errors : [];
  const truncated = !!c.truncated;
  const complete = c.complete !== undefined ? !!c.complete : (errs.length === 0 && !truncated);
  const out = {
    扫描状态: complete ? '完整' : (c.status === 'failed' ? '失败' : '不完整（部分失败）'),
    完整: complete,
    失败数: errs.length,
    分页截断: truncated,
    开着的流程: c.enabled,
    告警流程: c.alertFlows,
    没告警流程的项目: (c.projNoAlert || []).length,
    没被盯的流程: (c.unwatched || []).length,
    接力没带网址报到: (c.loopsNoRevive || []).length,
    明细ID: { 没被盯: (c.unwatched || []).map(x => x.id), 接力: (c.loopsNoRevive || []).map(x => x.id) },
  };
  if (!complete) out.失败明细 = errs;
  return JSON.stringify(out);
};
