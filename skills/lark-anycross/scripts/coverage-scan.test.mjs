// 告警覆盖扫描脚本的离线回归：node skills/lark-anycross/scripts/coverage-scan.test.mjs
// 全程纯内存模拟 fetch/window/document/localStorage，不发真实网络请求、不接触飞书平台。
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const scriptSrc = readFileSync(new URL('./coverage-scan.js', import.meta.url), 'utf8');

async function runScan(routes, { center = '', cookie = 'anycross_csrf_token=fake-csrf' } = {}) {
  const calls = [];
  const store = new Map();
  const win = {};
  const fakeDoc = { cookie };
  const fakeLS = {
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => store.set(k, String(v)),
  };
  const fakeFetch = async (url, opts = {}) => {
    calls.push({
      url,
      method: opts.method || 'GET',
      headers: opts.headers || {},
      body: opts.body ? JSON.parse(opts.body) : null,
    });
    return routes(url, opts, calls.length);
  };

  const src = center ? scriptSrc.replace("const CENTER = '';", `const CENTER = ${JSON.stringify(center)};`) : scriptSrc;
  const idx = src.indexOf('(async () => {');
  assert.ok(idx >= 0, '未找到顶层 async IIFE');
  const wrapped = src.slice(0, idx) + 'const __p = ' + src.slice(idx) + '\nreturn __p;';
  const fn = new Function('window', 'document', 'fetch', 'localStorage', wrapped);

  let uncaught = null;
  try {
    await fn(win, fakeDoc, fakeFetch, fakeLS);
  } catch (e) {
    uncaught = e;
  }

  const summaryRaw = win.__coverageSummary ? win.__coverageSummary() : null;
  let summary = null;
  try { summary = summaryRaw && summaryRaw.startsWith('{') ? JSON.parse(summaryRaw) : summaryRaw; } catch { summary = summaryRaw; }

  return {
    uncaught,
    calls,
    byStage: {
      projects: calls.filter(c => c.url === '/webapi/project/detail/batch').length,
      files: calls.filter(c => c.url.includes('/files')).length,
      flows: calls.filter(c => c.url.startsWith('/webapi/v2/flows/')).length,
      logs: calls.filter(c => c.url === '/webapi/flow_log/search_flow_log').length,
    },
    coverage: win.__coverage,
    summaryRaw,
    summary,
    stored: store.has('__coverage') ? JSON.parse(store.get('__coverage')) : null,
  };
}

const ok = (obj) => ({ ok: true, status: 200, json: async () => obj });
const failHttp = (status) => ({ ok: false, status, json: async () => { throw new SyntaxError('Unexpected token <'); } });
const cases = [];
const check = async (name, fn) => {
  try { await fn(); cases.push(`✓ ${name}`); }
  catch (e) { cases.push(`✗ ${name}：${e.message}`); process.exitCode = 1; }
};

await check('正常基线：保留停用过滤、多层嵌套目录、跨项目隔离、CENTER 排除、自循环与看门语义，且带 CSRF', async () => {
  const hook4 = 'https://open.feishu.cn/anycross/trigger/callback/mock04';
  const hook5 = 'https://open.feishu.cn/anycross/trigger/callback/mock05';
  const hook7 = 'https://open.feishu.cn/anycross/trigger/callback/mock07';
  const hook8 = 'https://open.feishu.cn/anycross/trigger/callback/mock08';
  const r = await runScan((url, opts) => {
    if (url === '/webapi/project/detail/batch') {
      return ok({ data: { list: [{ projectID: 'p1', name: '项目甲' }, { projectID: 'p2', name: '项目乙' }] } });
    }
    if (url === '/webapi/projects/p1/files') {
      return ok({ data: { childResourceNodes: [
        { type: 1, name: '一级目录', childResourceNodes: [
          { type: 1, name: '二级目录', childResourceNodes: [
            { type: 2, resourceID: '1000000000000000001', name: '告警流程' },
            { type: 2, resourceID: '1000000000000000002', name: '已盯流程' },
            { type: 2, resourceID: '1000000000000000003', name: '停用流程' },
            { type: 2, resourceID: '1000000000000000009', name: '未发布流程' },
            { type: 2, resourceID: '1000000000000000006', name: '告警中心' },
          ] },
        ] },
      ] } });
    }
    if (url === '/webapi/projects/p2/files') {
      return ok({ data: [
        { type: 2, resourceID: '1000000000000000010', name: '停用告警流' },
        { type: 2, resourceID: '1000000000000000004', name: '缺报到接力流' },
        { type: 2, resourceID: '1000000000000000005', name: '看门接力流' },
        { type: 2, resourceID: '1000000000000000007', name: '低频按需自循环' },
        { type: 2, resourceID: '1000000000000000008', name: '报到带网址接力流' },
      ] });
    }
    if (url === '/webapi/v2/flows/1000000000000000001') {
      // 故意同时包含项目甲的 ...002 和项目乙的 ...004，验证跨项目不能互相覆盖
      return ok({ data: { isPublished: true, isEnabled: true, draft: { definition: JSON.stringify({
        steps: [{ id: 'alert_trigger-1', parameters: { alertRules: [{ flowId: '1000000000000000002' }, { flowId: '1000000000000000004' }] } }],
      }) } } });
    }
    if (url === '/webapi/v2/flows/1000000000000000002') {
      return ok({ data: { isPublished: true, isEnabled: true, draft: { definition: JSON.stringify({ steps: [{ id: 'webhook_trigger-1', parameters: {} }] }) } } });
    }
    if (url === '/webapi/v2/flows/1000000000000000003') {
      return ok({ data: { isPublished: true, isEnabled: false, draft: { definition: '{}' } } });
    }
    if (url === '/webapi/v2/flows/1000000000000000009') {
      return ok({ data: { isPublished: false, isEnabled: true, draft: { definition: '{}' } } });
    }
    if (url === '/webapi/v2/flows/1000000000000000006') {
      return ok({ data: { isPublished: true, isEnabled: true, draft: { definition: JSON.stringify({ steps: [{ id: 'webhook_trigger-1', parameters: {} }] }) } } });
    }
    if (url === '/webapi/v2/flows/1000000000000000010') {
      return ok({ data: { isPublished: true, isEnabled: false, draft: { definition: JSON.stringify({
        steps: [{ id: 'alert_trigger-1', parameters: { alertRules: [{ flowId: '1000000000000000004' }] } }],
      }) } } });
    }
    if (url === '/webapi/v2/flows/1000000000000000004') {
      return ok({ data: { isPublished: true, isEnabled: true, draft: { definition: JSON.stringify({
        steps: [{ id: 'webhook_trigger-1', parameters: { webhook: hook4 } }, { id: 'http-2', parameters: { url: hook4 } }],
      }) } } });
    }
    if (url === '/webapi/v2/flows/1000000000000000005') {
      return ok({ data: { isPublished: true, isEnabled: true, draft: { definition: JSON.stringify({
        steps: [
          { id: 'webhook_trigger-1', parameters: { webhook: hook5 } },
          { id: 'http-2', parameters: { url: hook5 } },
          { id: 'http-3', parameters: { raw_body: { value: { content: { value: { type: { value: 'check' }, revive: { value: hook5 } } } } } } },
        ],
      }) } } });
    }
    if (url === '/webapi/v2/flows/1000000000000000007') {
      return ok({ data: { isPublished: true, isEnabled: true, draft: { definition: JSON.stringify({
        steps: [{ id: 'webhook_trigger-1', parameters: { webhook: hook7 } }, { id: 'http-2', parameters: { url: hook7 } }],
      }) } } });
    }
    if (url === '/webapi/v2/flows/1000000000000000008') {
      return ok({ data: { isPublished: true, isEnabled: true, draft: { definition: JSON.stringify({
        steps: [
          { id: 'webhook_trigger-1', parameters: { webhook: hook8 } },
          { id: 'http-2', parameters: { url: hook8 } },
          { id: 'http-3', parameters: { raw_body: { value: { content: { value: { type: { value: 'ok' }, job: { value: '1000000000000000008' }, revive: { value: hook8 } } } } } } },
        ],
      }) } } });
    }
    if (url === '/webapi/flow_log/search_flow_log') {
      const fid = JSON.parse(opts.body).flowList[0][0];
      return ok({ code: 0, data: { count: fid === '1000000000000000004' ? 15 : 3 } });
    }
    throw new Error('unexpected url: ' + url);
  }, { center: '1000000000000000006' });

  assert.equal(r.uncaught, null);
  assert.equal(r.coverage.done, true);
  assert.equal(r.coverage.complete, true);
  assert.equal(r.coverage.status, 'ok');
  assert.equal(r.coverage.truncated, false);
  assert.deepEqual(r.coverage.errors, []);
  assert.equal(r.coverage.alertFlows, 1);
  assert.equal(r.coverage.enabled, 5); // 002, 004, 005, 007, 008（排除 003 停用、009 未发布、010 停用告警、006 CENTER、001 告警）
  assert.deepEqual(r.coverage.projNoAlert, ['项目乙']); // 停用告警流不算、项目甲告警流不能跨项目覆盖项目乙
  assert.deepEqual(r.coverage.unwatched.map(x => x.id), [
    '1000000000000000004',
    '1000000000000000005',
    '1000000000000000007',
    '1000000000000000008',
  ]);
  assert.deepEqual(r.coverage.loopsNoRevive.map(x => x.id), ['1000000000000000004']);
  assert.equal(r.byStage.logs, 2); // 仅查 004 与 007，跳过带 revive 的 005 与 008
  const logCalls = r.calls.filter(c => c.url === '/webapi/flow_log/search_flow_log');
  assert.ok(logCalls.every(c => c.headers['x-csrf-token'] === 'fake-csrf'), '阶段四应携带 x-csrf-token');
  assert.equal(r.summary.完整, true);
  assert.equal(r.summary.失败数, 0);
  assert.equal(r.summary.分页截断, false);
  assert.equal(r.summary.开着的流程, 5);
  assert.equal(r.stored.complete, true);
});

await check('单节点目录树（含空 childResourceNodes）也能识别流程', async () => {
  const r = await runScan((url) => {
    if (url === '/webapi/project/detail/batch') return ok({ data: { list: [{ projectID: 'p1', name: '项目甲' }] } });
    if (url === '/webapi/projects/p1/files') return ok({ data: { type: 2, resourceID: '7000000000000000001', name: '单节点流', childResourceNodes: [] } });
    if (url === '/webapi/v2/flows/7000000000000000001') {
      return ok({ data: { isPublished: true, isEnabled: true, draft: { definition: JSON.stringify({ steps: [{ id: 'webhook_trigger-1' }] }) } } });
    }
    throw new Error('unexpected url: ' + url);
  });
  assert.equal(r.uncaught, null);
  assert.equal(r.coverage.complete, true);
  assert.equal(r.coverage.enabled, 1);
  assert.deepEqual(r.coverage.unwatched.map(x => x.id), ['7000000000000000001']);
});

await check('分页漂移重复项目不重复请求 /files 与流程接口，不重复计数', async () => {
  const hook = 'https://open.feishu.cn/anycross/trigger/callback/mockdup';
  const r = await runScan((url, opts) => {
    if (url === '/webapi/project/detail/batch') {
      const page = JSON.parse(opts.body).pageQuery.page;
      if (page === 1) return ok({ data: { list: Array.from({ length: 40 }, (_, i) => ({ projectID: `p${i + 1}`, name: `项目${i + 1}` })) } });
      return ok({ data: { list: [{ projectID: 'p1', name: '项目1' }] } });
    }
    if (url === '/webapi/projects/p1/files') return ok({ data: [{ type: 2, resourceID: '2000000000000000001', name: '重复接力流' }] });
    if (url.endsWith('/files')) return ok({ data: [] });
    if (url === '/webapi/v2/flows/2000000000000000001') {
      return ok({ data: { isPublished: true, isEnabled: true, draft: { definition: JSON.stringify({
        steps: [{ id: 'webhook_trigger-1', parameters: { webhook: hook } }, { id: 'http-2', parameters: { url: hook } }],
      }) } } });
    }
    if (url === '/webapi/flow_log/search_flow_log') return ok({ code: 0, data: { count: 12 } });
    throw new Error('unexpected url: ' + url);
  });

  assert.equal(r.uncaught, null);
  assert.equal(r.byStage.files, 40);
  assert.equal(r.byStage.flows, 1);
  assert.equal(r.byStage.logs, 1);
  assert.equal(r.coverage.enabled, 1);
  assert.equal(r.coverage.unwatched.length, 1);
  assert.equal(r.coverage.loopsNoRevive.length, 1);
  assert.equal(r.coverage.complete, true);
});

await check('目录树出现重复 resourceID 不重复拉详情、不双计', async () => {
  const r = await runScan((url) => {
    if (url === '/webapi/project/detail/batch') return ok({ data: { list: [{ projectID: 'p1', name: '项目甲' }] } });
    if (url === '/webapi/projects/p1/files') {
      return ok({ data: [
        { type: 2, resourceID: '2100000000000000001', name: '业务流' },
        { type: 1, name: '目录', childResourceNodes: [{ type: 2, resourceID: '2100000000000000001', name: '业务流' }] },
      ] });
    }
    if (url === '/webapi/v2/flows/2100000000000000001') {
      return ok({ data: { isPublished: true, isEnabled: true, draft: { definition: JSON.stringify({ steps: [{ id: 'webhook_trigger-1' }] }) } } });
    }
    throw new Error('unexpected url: ' + url);
  });

  assert.equal(r.uncaught, null);
  assert.equal(r.byStage.flows, 1);
  assert.equal(r.coverage.enabled, 1);
  assert.equal(r.coverage.unwatched.length, 1);
  assert.equal(r.coverage.complete, true);
});

await check('单项目 /files 返回 code=500 且 data=null 不崩溃不丢其他项目，不卡在还在跑且明确标部分失败', async () => {
  const r = await runScan((url) => {
    if (url === '/webapi/project/detail/batch') return ok({ data: { list: [{ projectID: 'p1', name: '项目甲' }, { projectID: 'p2', name: '项目乙' }] } });
    if (url === '/webapi/projects/p1/files') return ok({ code: 500, data: null });
    if (url === '/webapi/projects/p2/files') return ok({ data: [{ type: 2, resourceID: '3100000000000000002', name: '正常流' }] });
    if (url === '/webapi/v2/flows/3100000000000000002') {
      return ok({ data: { isPublished: true, isEnabled: true, draft: { definition: JSON.stringify({ steps: [{ id: 'webhook_trigger-1' }] }) } } });
    }
    throw new Error('unexpected url: ' + url);
  });

  assert.equal(r.uncaught, null);
  assert.equal(r.coverage.done, true);
  assert.equal(r.coverage.complete, false);
  assert.equal(r.coverage.status, 'partial');
  assert.equal(r.coverage.enabled, 1);
  assert.deepEqual(r.coverage.unwatched.map(x => x.id), ['3100000000000000002']);
  assert.equal(r.coverage.errors.length, 1);
  assert.equal(r.coverage.errors[0].stage, 'files');
  assert.equal(r.coverage.errors[0].pid, 'p1');
  assert.notEqual(r.summaryRaw, '还在跑');
  assert.equal(r.summary.完整, false);
  assert.equal(r.summary.失败数, 1);
});

await check('单项目 /files 返回 data=null（无 code）或数组夹杂空节点时不丢好流且标部分失败', async () => {
  const r = await runScan((url) => {
    if (url === '/webapi/project/detail/batch') return ok({ data: { list: [{ projectID: 'p1', name: '项目甲' }, { projectID: 'p2', name: '项目乙' }] } });
    if (url === '/webapi/projects/p1/files') return ok({ data: null });
    if (url === '/webapi/projects/p2/files') return ok({ data: [null, { type: 2, resourceID: '3200000000000000001', name: '好流' }] });
    if (url === '/webapi/v2/flows/3200000000000000001') {
      return ok({ data: { isPublished: true, isEnabled: true, draft: { definition: JSON.stringify({ steps: [{ id: 'webhook_trigger-1' }] }) } } });
    }
    throw new Error('unexpected url: ' + url);
  });

  assert.equal(r.uncaught, null);
  assert.equal(r.coverage.done, true);
  assert.equal(r.coverage.complete, false);
  assert.equal(r.coverage.enabled, 1);
  assert.equal(r.coverage.errors.length, 2);
  assert.equal(r.summary.完整, false);
  assert.equal(r.summary.失败数, 2);
});

await check('单条流程定义 JSON 损坏不中断后续流程扫描，并记入失败明细', async () => {
  const r = await runScan((url) => {
    if (url === '/webapi/project/detail/batch') return ok({ data: { list: [{ projectID: 'p1', name: '项目甲' }] } });
    if (url === '/webapi/projects/p1/files') {
      return ok({ data: [
        { type: 2, resourceID: '3000000000000000001', name: '坏定义流' },
        { type: 2, resourceID: '3000000000000000002', name: '正常流' },
      ] });
    }
    if (url === '/webapi/v2/flows/3000000000000000001') return ok({ data: { isPublished: true, isEnabled: true, draft: { definition: '{bad json' } } });
    if (url === '/webapi/v2/flows/3000000000000000002') return ok({ data: { isPublished: true, isEnabled: true, draft: { definition: '{}' } } });
    throw new Error('unexpected url: ' + url);
  });

  assert.equal(r.uncaught, null);
  assert.equal(r.byStage.flows, 2);
  assert.equal(r.coverage.done, true);
  assert.equal(r.coverage.complete, false);
  assert.equal(r.coverage.enabled, 1);
  assert.equal(r.coverage.errors.length, 1);
  assert.equal(r.coverage.errors[0].stage, 'flow');
  assert.equal(r.coverage.errors[0].id, '3000000000000000001');
  assert.equal(r.summary.完整, false);
  assert.equal(r.summary.失败数, 1);
});

await check('单条流程 HTTP 502 且其余全部已覆盖时，绝不静默报全部成功', async () => {
  const r = await runScan((url) => {
    if (url === '/webapi/project/detail/batch') return ok({ data: { list: [{ projectID: 'p1', name: '项目甲' }] } });
    if (url === '/webapi/projects/p1/files') {
      return ok({ data: [
        { type: 2, resourceID: '4000000000000000001', name: '502流' },
        { type: 2, resourceID: '4000000000000000002', name: '告警流' },
        { type: 2, resourceID: '4000000000000000003', name: '已盯业务流' },
      ] });
    }
    if (url === '/webapi/v2/flows/4000000000000000001') return failHttp(502);
    if (url === '/webapi/v2/flows/4000000000000000002') {
      return ok({ data: { isPublished: true, isEnabled: true, draft: { definition: JSON.stringify({
        steps: [{ id: 'alert_trigger-1', parameters: { alertRules: [{ flowId: '4000000000000000003' }] } }],
      }) } } });
    }
    if (url === '/webapi/v2/flows/4000000000000000003') {
      return ok({ data: { isPublished: true, isEnabled: true, draft: { definition: JSON.stringify({ steps: [{ id: 'webhook_trigger-1' }] }) } } });
    }
    throw new Error('unexpected url: ' + url);
  });

  assert.equal(r.uncaught, null);
  assert.equal(r.coverage.done, true);
  assert.equal(r.coverage.enabled, 1);
  assert.equal(r.coverage.alertFlows, 1);
  assert.equal(r.coverage.projNoAlert.length, 0);
  assert.equal(r.coverage.unwatched.length, 0);
  assert.equal(r.coverage.loopsNoRevive.length, 0);
  assert.equal(r.coverage.complete, false);
  assert.equal(r.coverage.status, 'partial');
  assert.equal(r.coverage.errors.length, 1);
  assert.ok(r.coverage.errors[0].message.includes('502'));
  assert.equal(r.summary.完整, false);
  assert.equal(r.summary.失败数, 1);
  assert.ok(Array.isArray(r.summary.失败明细) && r.summary.失败明细.length === 1);
});

await check('阶段四查自循环日志失败时不丢弃流程结果且标部分失败', async () => {
  const hook = 'https://open.feishu.cn/anycross/trigger/callback/mocklog';
  const r = await runScan((url) => {
    if (url === '/webapi/project/detail/batch') return ok({ data: { list: [{ projectID: 'p1', name: '项目甲' }] } });
    if (url === '/webapi/projects/p1/files') return ok({ data: [{ type: 2, resourceID: '4500000000000000001', name: '接力流' }] });
    if (url === '/webapi/v2/flows/4500000000000000001') {
      return ok({ data: { isPublished: true, isEnabled: true, draft: { definition: JSON.stringify({
        steps: [{ id: 'webhook_trigger-1', parameters: { webhook: hook } }, { id: 'http-2', parameters: { url: hook } }],
      }) } } });
    }
    if (url === '/webapi/flow_log/search_flow_log') return failHttp(502);
    throw new Error('unexpected url: ' + url);
  });

  assert.equal(r.uncaught, null);
  assert.equal(r.coverage.done, true);
  assert.equal(r.coverage.enabled, 1);
  assert.deepEqual(r.coverage.unwatched.map(x => x.id), ['4500000000000000001']);
  assert.equal(r.coverage.complete, false);
  assert.equal(r.coverage.errors.length, 1);
  assert.equal(r.coverage.errors[0].stage, 'flow_log');
  assert.equal(r.summary.完整, false);
  assert.equal(r.summary.失败数, 1);
});

await check('已发布告警流草稿为空但有 published.definition 时正确识别；定义全空时不静默误判为普通流', async () => {
  const rOk = await runScan((url) => {
    if (url === '/webapi/project/detail/batch') return ok({ data: { list: [{ projectID: 'p1', name: '项目甲' }] } });
    if (url === '/webapi/projects/p1/files') {
      return ok({ data: [
        { type: 2, resourceID: '5000000000000000001', name: '线上告警流' },
        { type: 2, resourceID: '5000000000000000002', name: '业务流' },
      ] });
    }
    if (url === '/webapi/v2/flows/5000000000000000001') {
      return ok({ data: { isPublished: true, isEnabled: true, draft: null, published: { definition: JSON.stringify({
        steps: [{ id: 'alert_trigger-1', parameters: { alertRules: [{ flowId: '5000000000000000002' }] } }],
      }) } } });
    }
    if (url === '/webapi/v2/flows/5000000000000000002') {
      return ok({ data: { isPublished: true, isEnabled: true, draft: { definition: JSON.stringify({ steps: [{ id: 'webhook_trigger-1' }] }) } } });
    }
    throw new Error('unexpected url: ' + url);
  });

  assert.equal(rOk.uncaught, null);
  assert.equal(rOk.coverage.complete, true);
  assert.equal(rOk.coverage.alertFlows, 1);
  assert.equal(rOk.coverage.enabled, 1);
  assert.deepEqual(rOk.coverage.projNoAlert, []);
  assert.deepEqual(rOk.coverage.unwatched, []);

  const rMissing = await runScan((url) => {
    if (url === '/webapi/project/detail/batch') return ok({ data: { list: [{ projectID: 'p1', name: '项目甲' }] } });
    if (url === '/webapi/projects/p1/files') return ok({ data: [{ type: 2, resourceID: '5100000000000000001', name: '缺定义流' }] });
    if (url === '/webapi/v2/flows/5100000000000000001') return ok({ data: { isPublished: true, isEnabled: true, draft: null } });
    throw new Error('unexpected url: ' + url);
  });

  assert.equal(rMissing.uncaught, null);
  assert.equal(rMissing.coverage.done, true);
  assert.equal(rMissing.coverage.complete, false);
  assert.equal(rMissing.coverage.enabled, 0);
  assert.equal(rMissing.coverage.errors.length, 1);
  assert.equal(rMissing.coverage.errors[0].stage, 'flow');
});

await check('项目分页触达上限时明确标记截断与不完整，不静默报完整成功', async () => {
  const r = await runScan((url, opts) => {
    if (url === '/webapi/project/detail/batch') {
      const page = JSON.parse(opts.body).pageQuery.page;
      return ok({ data: { list: page <= 25 ? Array.from({ length: 40 }, (_, i) => ({ projectID: `p_${page}_${i}`, name: `P_${page}_${i}` })) : [] } });
    }
    if (url.endsWith('/files')) return ok({ data: [] });
    throw new Error('unexpected url: ' + url);
  });

  assert.equal(r.uncaught, null);
  assert.equal(r.coverage.done, true);
  assert.equal(r.coverage.truncated, true);
  assert.equal(r.coverage.complete, false);
  assert.equal(r.coverage.status, 'partial');
  assert.ok(r.coverage.errors.some(e => e.stage === 'projects'));
  assert.equal(r.summary.分页截断, true);
  assert.equal(r.summary.完整, false);
});

await check('阶段一拉项目列表失败时不卡在还在跑，且保留已拉到的项目继续扫', async () => {
  const rFail1 = await runScan((url) => {
    if (url === '/webapi/project/detail/batch') return failHttp(502);
    throw new Error('unexpected url: ' + url);
  });
  assert.equal(rFail1.uncaught, null);
  assert.equal(rFail1.coverage.done, true);
  assert.equal(rFail1.coverage.complete, false);
  assert.notEqual(rFail1.summaryRaw, '还在跑');
  assert.equal(rFail1.summary.完整, false);
  assert.equal(rFail1.summary.失败数, 1);

  const rFail2 = await runScan((url, opts) => {
    if (url === '/webapi/project/detail/batch') {
      const page = JSON.parse(opts.body).pageQuery.page;
      if (page === 1) return ok({ data: { list: Array.from({ length: 40 }, (_, i) => ({ projectID: `q${i + 1}`, name: `Q${i + 1}` })) } });
      return failHttp(503);
    }
    if (url === '/webapi/projects/q1/files') return ok({ data: [{ type: 2, resourceID: '6000000000000000001', name: '首页业务流' }] });
    if (url.endsWith('/files')) return ok({ data: [] });
    if (url === '/webapi/v2/flows/6000000000000000001') {
      return ok({ data: { isPublished: true, isEnabled: true, draft: { definition: JSON.stringify({ steps: [{ id: 'webhook_trigger-1' }] }) } } });
    }
    throw new Error('unexpected url: ' + url);
  });
  assert.equal(rFail2.uncaught, null);
  assert.equal(rFail2.coverage.done, true);
  assert.equal(rFail2.coverage.complete, false);
  assert.equal(rFail2.coverage.enabled, 1);
  assert.equal(rFail2.coverage.errors.length, 1);
  assert.equal(rFail2.coverage.errors[0].stage, 'projects');
});

await check('分页接口持续返回相同整页重复数据时及时止损并标截断', async () => {
  const samePage = Array.from({ length: 40 }, (_, i) => ({ projectID: `s${i + 1}`, name: `S${i + 1}` }));
  const r = await runScan((url) => {
    if (url === '/webapi/project/detail/batch') return ok({ data: { list: samePage } });
    if (url.endsWith('/files')) return ok({ data: [] });
    throw new Error('unexpected url: ' + url);
  });

  assert.equal(r.uncaught, null);
  assert.equal(r.byStage.projects, 2);
  assert.equal(r.byStage.files, 40);
  assert.equal(r.coverage.done, true);
  assert.equal(r.coverage.truncated, true);
  assert.equal(r.coverage.complete, false);
});

await check('阶段四无运行记录返回 code=15100002 按 0 次算且保持完整；其他非零码继续报错', async () => {
  const hook1 = 'https://open.feishu.cn/anycross/trigger/callback/mockidle1';
  const hook2 = 'https://open.feishu.cn/anycross/trigger/callback/mockerr2';
  const rIdle = await runScan((url) => {
    if (url === '/webapi/project/detail/batch') return ok({ code: 0, data: { projects: [{ id: 'p1', name: '项目甲' }], total: 1 } });
    if (url === '/webapi/projects/p1/files') {
      return ok({ code: 0, data: [
        { type: 2, resourceID: '8100000000000000001', name: '告警流' },
        { type: 2, resourceID: '8100000000000000002', name: '按需自循环' },
      ] });
    }
    if (url === '/webapi/v2/flows/8100000000000000001') {
      return ok({ code: 0, data: { isPublished: true, isEnabled: true, draft: { definition: JSON.stringify({
        steps: [{ id: 'alert_trigger-1', parameters: { alertRules: [{ flowId: '8100000000000000002' }] } }],
      }) } } });
    }
    if (url === '/webapi/v2/flows/8100000000000000002') {
      return ok({ code: 0, data: { isPublished: true, isEnabled: true, draft: { definition: JSON.stringify({
        steps: [{ id: 'webhook_trigger-1', parameters: { webhook: hook1 } }, { id: 'http-2', parameters: { url: hook1 } }],
      }) } } });
    }
    if (url === '/webapi/flow_log/search_flow_log') return ok({ code: 15100002, msg: '未查询到数据', data: null });
    throw new Error('unexpected url: ' + url);
  });

  assert.equal(rIdle.uncaught, null);
  assert.equal(rIdle.coverage.status, 'ok');
  assert.equal(rIdle.coverage.complete, true);
  assert.deepEqual(rIdle.coverage.errors, []);
  assert.deepEqual(rIdle.coverage.loopsNoRevive, []);
  assert.equal(rIdle.summary.完整, true);
  assert.equal(rIdle.summary.失败数, 0);

  const rOtherCode = await runScan((url) => {
    if (url === '/webapi/project/detail/batch') return ok({ code: 0, data: { projects: [{ id: 'p1', name: '项目甲' }], total: 1 } });
    if (url === '/webapi/projects/p1/files') return ok({ code: 0, data: [{ type: 2, resourceID: '8100000000000000003', name: '异常自循环' }] });
    if (url === '/webapi/v2/flows/8100000000000000003') {
      return ok({ code: 0, data: { isPublished: true, isEnabled: true, draft: { definition: JSON.stringify({
        steps: [{ id: 'webhook_trigger-1', parameters: { webhook: hook2 } }, { id: 'http-2', parameters: { url: hook2 } }],
      }) } } });
    }
    if (url === '/webapi/flow_log/search_flow_log') return ok({ code: 15000000, msg: '服务内部错误', data: null });
    throw new Error('unexpected url: ' + url);
  });

  assert.equal(rOtherCode.coverage.complete, false);
  assert.equal(rOtherCode.coverage.status, 'partial');
  assert.equal(rOtherCode.coverage.errors.length, 1);
  assert.equal(rOtherCode.coverage.errors[0].stage, 'flow_log');
});

await check('阶段四返回 code=0 但 data 为空或 count 非有效数值时记失败，绝不假成功漏报', async () => {
  const hook = 'https://open.feishu.cn/anycross/trigger/callback/mockbadcnt';
  for (const badPayload of [
    { code: 0, data: null },
    { code: 0, data: {} },
    { code: 0, data: { count: '20' } },
    { code: 0, data: { count: -1 } },
  ]) {
    const r = await runScan((url) => {
      if (url === '/webapi/project/detail/batch') return ok({ code: 0, data: { projects: [{ id: 'p1', name: '项目甲' }], total: 1 } });
      if (url === '/webapi/projects/p1/files') return ok({ code: 0, data: [{ type: 2, resourceID: '8200000000000000001', name: '接力流' }] });
      if (url === '/webapi/v2/flows/8200000000000000001') {
        return ok({ code: 0, data: { isPublished: true, isEnabled: true, draft: { definition: JSON.stringify({
          steps: [{ id: 'webhook_trigger-1', parameters: { webhook: hook } }, { id: 'http-2', parameters: { url: hook } }],
        }) } } });
      }
      if (url === '/webapi/flow_log/search_flow_log') return ok(badPayload);
      throw new Error('unexpected url: ' + url);
    });
    assert.equal(r.uncaught, null);
    assert.equal(r.coverage.complete, false, `异常日志体 ${JSON.stringify(badPayload)} 不得标完整`);
    assert.equal(r.coverage.status, 'partial');
    assert.equal(r.coverage.enabled, 1);
    assert.equal(r.coverage.errors.length, 1);
    assert.equal(r.coverage.errors[0].stage, 'flow_log');
    assert.equal(r.summary.完整, false);
  }
});

await check('已发布定义优先按 latestVersion.id 调 /webapi/flows/{id}/versions/{ver} 取 flowDefinition（草稿为空或与线上不同均以线上为准）', async () => {
  const r = await runScan((url) => {
    if (url === '/webapi/project/detail/batch') return ok({ code: 0, data: { projects: [{ id: 'p1', name: '项目甲' }], total: 1 } });
    if (url === '/webapi/projects/p1/files') {
      return ok({ code: 0, data: [
        { type: 2, resourceID: '8300000000000000001', name: '线上告警流' },
        { type: 2, resourceID: '8300000000000000002', name: '草稿改过未发布的业务流' },
      ] });
    }
    if (url === '/webapi/v2/flows/8300000000000000001') {
      // 草稿为空，仅带 latestVersion.id
      return ok({ code: 0, data: { isPublished: true, isEnabled: true, draft: null, latestVersion: { id: '9300000000000000001' } } });
    }
    if (url === '/webapi/flows/8300000000000000001/versions/9300000000000000001') {
      return ok({ code: 0, data: { flowDefinition: JSON.stringify({
        steps: [{ id: 'alert_trigger-1', parameters: { alertRules: [{ flowId: '8300000000000000002' }] } }],
      }) } });
    }
    if (url === '/webapi/v2/flows/8300000000000000002') {
      // 草稿带了 revive 但线上版本还没发布 revive，扫描应以线上版本为准并检出漏报到
      const hook = 'https://open.feishu.cn/anycross/trigger/callback/mockver';
      return ok({ code: 0, data: {
        isPublished: true, isEnabled: true,
        latestVersion: { id: '9300000000000000002' },
        draft: { definition: JSON.stringify({
          steps: [
            { id: 'webhook_trigger-1', parameters: { webhook: hook } },
            { id: 'http-2', parameters: { url: hook } },
            { id: 'http-3', parameters: { raw_body: { value: { content: { value: { type: { value: 'ok' }, job: { value: '8300000000000000002' }, revive: { value: hook } } } } } } },
          ],
        }) },
      } });
    }
    if (url === '/webapi/flows/8300000000000000002/versions/9300000000000000002') {
      const hook = 'https://open.feishu.cn/anycross/trigger/callback/mockver';
      return ok({ code: 0, data: { flowDefinition: JSON.stringify({
        steps: [{ id: 'webhook_trigger-1', parameters: { webhook: hook } }, { id: 'http-2', parameters: { url: hook } }],
      }) } });
    }
    if (url === '/webapi/flow_log/search_flow_log') return ok({ code: 0, data: { count: 25 } });
    throw new Error('unexpected url: ' + url);
  });

  assert.equal(r.uncaught, null);
  assert.equal(r.coverage.complete, true);
  assert.equal(r.coverage.alertFlows, 1);
  assert.equal(r.coverage.enabled, 1);
  assert.deepEqual(r.coverage.unwatched, []);
  assert.deepEqual(r.coverage.loopsNoRevive.map(x => x.id), ['8300000000000000002']);
  assert.equal(r.calls.filter(c => c.url.includes('/versions/')).length, 2);

  // 版本接口 502 时不能静默回退到旧草稿谎报完整
  const rVerFail = await runScan((url) => {
    if (url === '/webapi/project/detail/batch') return ok({ code: 0, data: { projects: [{ id: 'p1', name: '项目甲' }], total: 1 } });
    if (url === '/webapi/projects/p1/files') return ok({ code: 0, data: [{ type: 2, resourceID: '8300000000000000003', name: '版本502流' }] });
    if (url === '/webapi/v2/flows/8300000000000000003') {
      return ok({ code: 0, data: { isPublished: true, isEnabled: true, latestVersion: { id: '9300000000000000003' }, draft: { definition: '{}' } } });
    }
    if (url === '/webapi/flows/8300000000000000003/versions/9300000000000000003') return failHttp(502);
    throw new Error('unexpected url: ' + url);
  });
  assert.equal(rVerFail.coverage.complete, false);
  assert.equal(rVerFail.coverage.errors.length, 1);
  assert.equal(rVerFail.coverage.errors[0].stage, 'flow');
});

await check('连续执行两次扫描时中止旧跑，晚到的旧扫描不得覆盖新结果也不再继续发后续请求', async () => {
  const store = new Map();
  const win = {};
  const fakeDoc = { cookie: 'anycross_csrf_token=fake-csrf' };
  const fakeLS = { getItem: k => (store.has(k) ? store.get(k) : null), setItem: (k, v) => store.set(k, String(v)) };
  let releaseRun1;
  let run1SignalAborted = false;
  let batchCount = 0;
  let run1ExtraCalls = 0;

  const fakeFetch = async (url, opts = {}) => {
    if (url === '/webapi/project/detail/batch') {
      batchCount++;
      if (batchCount === 1) {
        if (opts.signal) opts.signal.addEventListener('abort', () => { run1SignalAborted = true; });
        await new Promise(r => { releaseRun1 = r; });
        return failHttp(502);
      }
      return ok({ code: 0, data: { projects: [{ id: 'p2', name: '新项目' }], total: 1 } });
    }
    if (url === '/webapi/projects/p1/files') { run1ExtraCalls++; return ok({ code: 0, data: [] }); }
    if (url === '/webapi/projects/p2/files') return ok({ code: 0, data: [{ type: 2, resourceID: '8400000000000000001', name: '新业务流' }] });
    if (url === '/webapi/v2/flows/8400000000000000001') {
      return ok({ code: 0, data: { isPublished: true, isEnabled: true, draft: { definition: JSON.stringify({ steps: [{ id: 'webhook_trigger-1' }] }) } } });
    }
    throw new Error('unexpected url: ' + url);
  };

  const idx = scriptSrc.indexOf('(async () => {');
  const wrapped = scriptSrc.slice(0, idx) + 'const __p = ' + scriptSrc.slice(idx) + '\nreturn __p;';
  const fn = new Function('window', 'document', 'fetch', 'localStorage', wrapped);

  const run1 = fn(win, fakeDoc, fakeFetch, fakeLS);
  await Promise.resolve();
  const run2 = fn(win, fakeDoc, fakeFetch, fakeLS);
  await run2;
  assert.equal(run1SignalAborted, true, '新扫描启动应通过 AbortController 中止旧跑请求');
  assert.equal(win.__coverage.complete, true);
  assert.equal(win.__coverage.enabled, 1);

  releaseRun1();
  await run1;
  assert.equal(run1ExtraCalls, 0);
  assert.equal(win.__coverage.complete, true, '晚结束的旧扫描不得覆盖 window.__coverage');
  assert.equal(win.__coverage.enabled, 1);
  assert.equal(JSON.parse(store.get('__coverage')).complete, true, '晚结束的旧扫描不得覆盖 localStorage.__coverage');
  assert.equal(JSON.parse(store.get('__coverage')).enabled, 1);
});

await check('真实翻页边界：首页失败标 failed、次页报错标 truncated、带 data.total 满页/服务端小页与提前空页准确判定', async () => {
  // 1. 首页 401 失败标 failed
  const r401 = await runScan((url) => {
    if (url === '/webapi/project/detail/batch') return failHttp(401);
    throw new Error('unexpected url: ' + url);
  });
  assert.equal(r401.coverage.status, 'failed');
  assert.equal(r401.coverage.complete, false);
  assert.equal(r401.summary.扫描状态, '失败');

  // 2. 第 2 页 503 中断标 truncated=true
  const rPage2Fail = await runScan((url, opts) => {
    if (url === '/webapi/project/detail/batch') {
      const page = JSON.parse(opts.body).pageQuery.page;
      if (page === 1) return ok({ code: 0, data: { projects: Array.from({ length: 40 }, (_, i) => ({ id: `m${i}`, name: `M${i}` })), total: 80 } });
      return failHttp(503);
    }
    if (url.endsWith('/files')) return ok({ code: 0, data: [] });
    throw new Error('unexpected url: ' + url);
  });
  assert.equal(rPage2Fail.coverage.truncated, true);
  assert.equal(rPage2Fail.coverage.complete, false);
  assert.equal(rPage2Fail.summary.分页截断, true);

  // 3. 恰好 800 个项目（20 页 x 40）且 data.total=800 时不误标截断
  const rExact800 = await runScan((url, opts) => {
    if (url === '/webapi/project/detail/batch') {
      const page = JSON.parse(opts.body).pageQuery.page;
      return ok({ code: 0, data: { projects: Array.from({ length: 40 }, (_, i) => ({ id: `e_${page}_${i}`, name: `E_${page}_${i}` })), total: 800 } });
    }
    if (url.endsWith('/files')) return ok({ code: 0, data: [] });
    throw new Error('unexpected url: ' + url);
  });
  assert.equal(rExact800.byStage.projects, 20);
  assert.equal(rExact800.coverage.truncated, false);
  assert.equal(rExact800.coverage.complete, true);

  // 4. 服务端单页上限 20 但 total=50 时继续翻完 3 页，不因 <40 提前停
  const rSmallPage = await runScan((url, opts) => {
    if (url === '/webapi/project/detail/batch') {
      const page = JSON.parse(opts.body).pageQuery.page;
      const count = page < 3 ? 20 : (page === 3 ? 10 : 0);
      return ok({ code: 0, data: { projects: Array.from({ length: count }, (_, i) => ({ id: `sp_${page}_${i}`, name: `SP` })), total: 50 } });
    }
    if (url.endsWith('/files')) return ok({ code: 0, data: [] });
    throw new Error('unexpected url: ' + url);
  });
  assert.equal(rSmallPage.byStage.projects, 3);
  assert.equal(rSmallPage.byStage.files, 50);
  assert.equal(rSmallPage.coverage.truncated, false);
  assert.equal(rSmallPage.coverage.complete, true);

  // 5. 声明 total=50 但第 2 页提前返回空列表时标 truncated
  const rShortEnd = await runScan((url, opts) => {
    if (url === '/webapi/project/detail/batch') {
      const page = JSON.parse(opts.body).pageQuery.page;
      return ok({ code: 0, data: { projects: page === 1 ? Array.from({ length: 20 }, (_, i) => ({ id: `se_${i}`, name: `SE` })) : [], total: 50 } });
    }
    if (url.endsWith('/files')) return ok({ code: 0, data: [] });
    throw new Error('unexpected url: ' + url);
  });
  assert.equal(rShortEnd.coverage.truncated, true);
  assert.equal(rShortEnd.coverage.complete, false);
});

await check('非阻断边界：code:null 不误报、localStorage 为 "null" 不崩溃、无空格 cookie 可取 CSRF、空 revive 仍查日志', async () => {
  const hook = 'https://open.feishu.cn/anycross/trigger/callback/mockemptyrev';
  const r = await runScan((url) => {
    if (url === '/webapi/project/detail/batch') return ok({ code: null, data: { projects: [{ id: 'p1', name: '项目甲' }], total: 1 } });
    if (url === '/webapi/projects/p1/files') return ok({ code: null, data: [{ type: 2, resourceID: '8500000000000000001', name: '空revive流' }] });
    if (url === '/webapi/v2/flows/8500000000000000001') {
      return ok({ code: null, data: { isPublished: true, isEnabled: true, draft: { definition: JSON.stringify({
        steps: [
          { id: 'webhook_trigger-1', parameters: { webhook: hook } },
          { id: 'http-2', parameters: { url: hook } },
          { id: 'http-3', parameters: { raw_body: { value: { content: { value: { type: { value: 'ok' }, job: { value: '8500000000000000001' }, revive: { value: '' } } } } } } },
        ],
      }) } } });
    }
    if (url === '/webapi/flow_log/search_flow_log') return ok({ code: 0, data: { count: 20 } });
    throw new Error('unexpected url: ' + url);
  }, { cookie: 'a=1;anycross_csrf_token=tok123' });

  assert.equal(r.uncaught, null);
  assert.equal(r.coverage.complete, true);
  assert.equal(r.calls[0].headers['x-csrf-token'], 'tok123');
  assert.equal(r.byStage.logs, 1, 'revive 为空字符串时应继续查运行日志');
  assert.deepEqual(r.coverage.loopsNoRevive.map(x => x.id), ['8500000000000000001']);

  const winNull = {};
  const fakeLSNull = { getItem: () => 'null', setItem: () => {} };
  const idx = scriptSrc.indexOf('window.__coverageSummary =');
  new Function('window', 'localStorage', scriptSrc.slice(idx))(winNull, fakeLSNull);
  assert.equal(winNull.__coverageSummary(), '还在跑');
});

console.log(cases.join('\n'));
