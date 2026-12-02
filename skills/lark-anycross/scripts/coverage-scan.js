// 告警覆盖扫描：在已登录的集成平台控制台页面里跑（浏览器开发者工具或 Claude in Chrome 的页面脚本）。
// 查三件事：
//   1. 有开着的流程、却没有开着的告警流程的项目；
//   2. 开着的流程里，没被本项目任何开着的告警流程盯住的；
//   3. 一直在转的接力流程（自己调自己、最近两天跑了 10 次以上）里，没报到告警中心、或报到时没带自己网址的（断了没人拉起）。
//      按需跑一次、遍历完就停的不算；看门那种报 check 带网址的也算报到了。
// 只读：只调页面自己的查询接口，不写任何东西。结果放在 window.__coverage，也存进 localStorage 的 __coverage。
// 用法：先把告警中心的流程 ID 填进 CENTER（它自己不该被转发盯，不然出错会绕圈），再整段执行；
// 跑完（几十秒到几分钟）执行 window.__coverageSummary() 看结果，三项都是空的就算全覆盖。
(async () => {
  const CENTER = ''; // 告警中心的流程 ID
  const ck = n => decodeURIComponent((document.cookie.match(new RegExp('(?:^|; )' + n + '=([^;]+)')) || [])[1] || '');
  const H = { 'content-type': 'application/json', 'x-csrf-token': ck('anycross_csrf_token') };
  const get = u => fetch(u, { credentials: 'include' }).then(r => r.json());
  window.__coverage = { done: false, startedAt: Date.now() };

  const projects = [];
  for (let page = 1; page < 20; page++) {
    const r = await fetch('/webapi/project/detail/batch', { method: 'POST', credentials: 'include', headers: H,
      body: JSON.stringify({ param: '', filterQuery: { projectType: 'normal', ignoreQueryDesc: true }, pageQuery: { page, pageSize: 40 }, sortType: 1 }) }).then(r => r.json());
    const arr = Object.values(r.data || {}).find(v => Array.isArray(v)) || [];
    projects.push(...arr.map(p => ({ id: p.projectID || p.id, name: p.name || p.projectName })));
    if (arr.length < 40) break;
  }

  const flows = [];
  const walk = (nodes, p) => { for (const n of nodes || []) { if (n.type === 2) flows.push({ pid: p.id, project: p.name, id: n.resourceID, name: n.name }); walk(n.childResourceNodes, p); } };
  for (const p of projects) { const d = (await get('/webapi/projects/' + p.id + '/files')).data; walk(Array.isArray(d) ? d : (d && d.childResourceNodes) || [d], p); }

  const rows = [];
  for (const f of flows) {
    const d = (await get('/webapi/v2/flows/' + f.id)).data;
    if (!d || !d.isPublished || !d.isEnabled) continue;
    const def = JSON.parse((d.draft && d.draft.definition) || '{}');
    const steps = def.steps || [];
    const trig = String((steps[0] && steps[0].id) || '').replace(/-?\d+$/, '');
    const watched = trig === 'alert_trigger' ? (JSON.stringify(steps[0].parameters && steps[0].parameters.alertRules || '').match(/\d{19}/g) || []) : [];
    const me = (JSON.stringify((steps[0] && steps[0].parameters && steps[0].parameters.webhook) || '').match(/https:\/\/open\.feishu\.cn\/[^"\\]+/) || [''])[0];
    const rest = steps.slice(1);
    const raw = JSON.stringify(rest.map(s => s.parameters || {}));
    const selfLoop = me ? raw.includes(me) : false;
    // 报到节点：请求体里 type=ok 且 job=自己，或 type=check（看门）的 HTTP 节点
    const body = s => s.parameters && s.parameters.raw_body && s.parameters.raw_body.value && s.parameters.raw_body.value.content && s.parameters.raw_body.value.content.value;
    const report = rest.find(s => { const c = body(s); return c && c.type && ((c.type.value === 'ok' && c.job && c.job.value === f.id) || c.type.value === 'check'); });
    const reportRevive = !!(report && body(report).revive);
    let recent = 0;
    if (selfLoop && !reportRevive) {
      const now = Date.now();
      const r = await fetch('/webapi/flow_log/search_flow_log', { method: 'POST', credentials: 'include', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ timeRange: { left: now - 2 * 86400000, right: now }, projectList: [[f.pid]], flowList: [[f.id]], pageSize: 1, page: 1, asc: false, debug: false }) }).then(r => r.json());
      recent = r.code === 0 ? (r.data && r.data.count) || 0 : 0;
    }
    rows.push(Object.assign({}, f, { trig, watched, selfLoop, report: !!report, reportRevive, recent }));
  }

  const alertOn = rows.filter(r => r.trig === 'alert_trigger');
  const work = rows.filter(r => r.trig !== 'alert_trigger' && r.id !== CENTER);
  const watchedBy = new Set(alertOn.flatMap(r => r.watched.map(w => r.pid + '/' + w)));
  const projNoAlert = [...new Set(work.map(r => r.pid))].filter(pid => !alertOn.some(a => a.pid === pid))
    .map(pid => (projects.find(p => p.id === pid) || {}).name || pid);
  const unwatched = work.filter(r => !watchedBy.has(r.pid + '/' + r.id)).map(r => ({ project: r.project, name: r.name, id: r.id }));
  const loopsNoRevive = work.filter(r => r.selfLoop && !(r.report && r.reportRevive) && r.recent >= 10).map(r => ({ project: r.project, name: r.name, id: r.id, report: r.report }));

  window.__coverage = { done: true, at: new Date().toISOString(), enabled: work.length, alertFlows: alertOn.length, projNoAlert, unwatched, loopsNoRevive };
  localStorage.setItem('__coverage', JSON.stringify(window.__coverage));
})();

window.__coverageSummary = () => {
  const c = window.__coverage || JSON.parse(localStorage.getItem('__coverage') || '{}');
  if (!c.done) return '还在跑';
  return JSON.stringify({ 开着的流程: c.enabled, 告警流程: c.alertFlows, 没告警流程的项目: c.projNoAlert.length, 没被盯的流程: c.unwatched.length, 接力没带网址报到: c.loopsNoRevive.length,
    明细ID: { 没被盯: c.unwatched.map(x => x.id), 接力: c.loopsNoRevive.map(x => x.id) } });
};
