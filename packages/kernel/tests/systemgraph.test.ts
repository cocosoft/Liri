/**
 * P0-1 / P0-2 基础期单测：运行时系统图内核 + 只读投影 + 根因候选检索。
 *
 * 依据 `.trae/specs/graph-engineering-p0.md` §三 验收：
 * 拓扑序 / 成环抛错 / 重复节点 / 悬空边 / 自环 / 依赖缺失 / 反向邻接 /
 * 根因候选的距离-权重排序与证据链 / 投影函数与既有结构兼容。
 */

import { describe, it, expect } from 'bun:test';

import {
  SystemGraph,
  EDGE_CAUSAL_WEIGHT,
  projectTaskGraph,
  projectAgentGraph,
} from '@openliri/kernel';

/** 断言 AppError 的错误码（`AppError.code`；避免按文案判别 —— CS02） */
function codeOf(fn: () => unknown): string {
  try {
    fn();
  } catch (e) {
    return String((e as { code?: string }).code);
  }
  return '(no-throw)';
}

describe('SystemGraph 基础：拓扑序与结构校验', () => {
  it('dependsOn 拓扑序：前提在前（确定性，按 id 升序打破并列）', () => {
    const g = projectTaskGraph([
      { id: 'c', dependsOn: ['b'] },
      { id: 'b', dependsOn: ['a'] },
      { id: 'a' },
    ]);
    expect(g.topologicalOrder().map((n) => n.id)).toEqual(['a', 'b', 'c']);
  });

  it('成环 ⇒ 抛 SYSTEM_GRAPH_CYCLE（内核不静默回退）', () => {
    const g = new SystemGraph();
    g.addNode({ id: 'a', kind: 'task' });
    g.addNode({ id: 'b', kind: 'task' });
    g.addEdge({ from: 'a', to: 'b', kind: 'dependsOn' });
    g.addEdge({ from: 'b', to: 'a', kind: 'dependsOn' });
    expect(codeOf(() => g.topologicalOrder())).toBe('SYSTEM_GRAPH_CYCLE');
  });

  it('重复节点 / 悬空边 / 自环 均抛错', () => {
    const g = new SystemGraph();
    g.addNode({ id: 'a', kind: 'task' });
    expect(codeOf(() => g.addNode({ id: 'a', kind: 'task' }))).toBe(
      'SYSTEM_GRAPH_DUPLICATE_NODE'
    );
    expect(
      codeOf(() => g.addEdge({ from: 'a', to: 'ghost', kind: 'dependsOn' }))
    ).toBe('SYSTEM_GRAPH_DANGLING_EDGE');
    expect(
      codeOf(() => g.addEdge({ from: 'a', to: 'a', kind: 'dependsOn' }))
    ).toBe('SYSTEM_GRAPH_SELF_LOOP');
  });

  it('投影时依赖未声明 ⇒ 抛 SYSTEM_GRAPH_DEPENDENCY_MISSING（对齐 WorkflowEngine 的静默期）', () => {
    expect(
      codeOf(() => projectTaskGraph([{ id: 'a', dependsOn: ['missing'] }]))
    ).toBe('SYSTEM_GRAPH_DEPENDENCY_MISSING');
  });

  it('inEdges = 上游（回溯方向）、outEdges = 下游；列表按 id 排序保证确定性', () => {
    const g = projectTaskGraph([
      { id: 'a' },
      { id: 'b', dependsOn: ['a'] },
      { id: 'c', dependsOn: ['a'] },
    ]);
    expect(g.inEdges('b').map((e) => e.from)).toEqual(['a']);
    expect(g.outEdges('a').map((e) => e.to)).toEqual(['b', 'c']);
    expect(g.inEdges('a')).toEqual([]);
  });

  it('快照可序列化且稳定（同图两次 snapshot 一致）', () => {
    const g = projectTaskGraph([{ id: 'a' }, { id: 'b', dependsOn: ['a'] }]);
    expect(JSON.stringify(g.snapshot())).toBe(JSON.stringify(g.snapshot()));
  });
});

describe('P0-2 根因候选检索（沿反向边 + 边权重排序 + 证据链）', () => {
  it('同距离下 dependsOn 优先于 producedBy（EDGE_CAUSAL_WEIGHT 生效）', () => {
    const g = new SystemGraph();
    for (const id of ['prereq', 'producer', 'failed']) {
      g.addNode({ id, kind: 'task' });
    }
    g.addEdge({
      from: 'prereq',
      to: 'failed',
      kind: 'dependsOn',
      evidenceRef: 'step:prereq@tool-call-1',
    });
    g.addEdge({ from: 'producer', to: 'failed', kind: 'producedBy' });

    const candidates = g.findRootCauseCandidates('failed');
    expect(candidates.map((c) => c.nodeId)).toEqual(['prereq', 'producer']);
    expect(candidates[0].score).toBe(EDGE_CAUSAL_WEIGHT.dependsOn);
    expect(candidates[1].score).toBe(EDGE_CAUSAL_WEIGHT.producedBy);
  });

  it('距离越远得分越低（同为 dependsOn 时 2 跳 < 1 跳）', () => {
    const g = projectTaskGraph([
      { id: 'root' },
      { id: 'mid', dependsOn: ['root'] },
      { id: 'failed', dependsOn: ['mid'] },
    ]);
    const c = g.findRootCauseCandidates('failed');
    expect(c.map((x) => [x.nodeId, x.distance])).toEqual([
      ['mid', 1],
      ['root', 2],
    ]);
    expect(c[0].score).toBeGreaterThan(c[1].score);
  });

  it('证据链沿路径收集（去重、保序），并把 evidenceRef 原样暴露供复核', () => {
    const g = new SystemGraph();
    g.addNode({ id: 'a', kind: 'task' });
    g.addNode({ id: 'b', kind: 'state' });
    g.addNode({ id: 'failed', kind: 'task' });
    g.addEdge({
      from: 'a',
      to: 'b',
      kind: 'producedBy',
      evidenceRef: 'checkpoint:cp-1',
    });
    g.addEdge({
      from: 'b',
      to: 'failed',
      kind: 'blockedBy',
      evidenceRef: 'checkpoint:cp-1',
    });
    g.addEdge({
      from: 'a',
      to: 'failed',
      kind: 'assignedTo',
      evidenceRef: 'msg-9',
    });

    const candidates = g.findRootCauseCandidates('failed');
    const bCandidate = candidates.find((c) => c.nodeId === 'b')!;
    // 路径上的两条边都指向同一证据 ⇒ 去重后只剩一项
    expect(bCandidate.pathEvidenceRefs).toEqual(['checkpoint:cp-1']);
    const aCandidate = candidates.find((c) => c.nodeId === 'a')!;
    // a 有两条到达路径（经 b 的 2 跳 blockedBy / 直达 1 跳 assignedTo），
    // 保留**更短**的那条（1 跳），不被 2 跳覆盖
    expect(aCandidate.distance).toBe(1);
    expect(aCandidate.pathEvidenceRefs).toContain('msg-9');
  });

  it('为未知起点检索 ⇒ 抛错（不静默返回空集）', () => {
    const g = projectTaskGraph([{ id: 'a' }]);
    expect(codeOf(() => g.findRootCauseCandidates('nope'))).toBe(
      'SYSTEM_GRAPH_UNKNOWN_START'
    );
  });

  it('maxDepth / limit 生效（有界遍历）', () => {
    const g = projectTaskGraph([
      { id: 'a' },
      { id: 'b', dependsOn: ['a'] },
      { id: 'c', dependsOn: ['b'] },
      { id: 'd', dependsOn: ['c'] },
    ]);
    expect(
      g.findRootCauseCandidates('d', { maxDepth: 1 }).map((x) => x.nodeId)
    ).toEqual(['c']);
    expect(g.findRootCauseCandidates('d', { limit: 2 })).toHaveLength(2);
  });
});

describe('只读投影：与既有结构兼容（core 不 import 业务类型）', () => {
  it('projectTaskGraph 承载 tool/description 到 attrs/label', () => {
    const g = projectTaskGraph([
      { id: 's1', description: '收集材料', tool: 'web_search' },
    ]);
    const node = g.getNode('s1')!;
    expect(node.kind).toBe('task');
    expect(node.label).toBe('收集材料');
    expect(node.attrs).toMatchObject({ tool: 'web_search' });
  });

  it('projectAgentGraph 承载 capabilities/expertise（供后续按图分配）', () => {
    const g = projectAgentGraph([
      {
        id: 'a1',
        role: 'reviewer',
        capabilities: ['code_review'],
        expertise: ['ts'],
      },
    ]);
    const node = g.getNode('a1')!;
    expect(node.kind).toBe('agent');
    expect(node.attrs).toMatchObject({
      capabilities: ['code_review'],
      expertise: ['ts'],
    });
    // 智能体子图本期无边（assignedTo 属运行期事实，接线期补）
    expect(g.listEdges()).toEqual([]);
  });
});

describe('防御性拷贝：快照与读取接口不泄漏内部引用', () => {
  it('修改 snapshot/getNode/listNodes 返回值不污染内部节点（含 attrs）', () => {
    const g = new SystemGraph();
    g.addNode({ id: 'a', kind: 'task', label: 'orig', attrs: { k: 'v' } });
    g.addNode({ id: 'b', kind: 'task' });
    g.addEdge({
      from: 'a',
      to: 'b',
      kind: 'dependsOn',
      evidenceRef: 'e1',
    });

    const snap = g.snapshot();
    snap.nodes[0].label = 'mutated';
    (snap.nodes[0].attrs as Record<string, unknown>).k = 'changed';
    snap.edges[0].evidenceRef = 'changed';

    const fetched = g.getNode('a')!;
    fetched.label = 'fetched-mutated';
    (fetched.attrs as Record<string, unknown>).k = 'changed2';

    const listed = g.listNodes();
    listed.find((n) => n.id === 'a')!.label = 'listed-mutated';

    const stored = g.getNode('a')!;
    expect(stored.label).toBe('orig');
    expect(stored.attrs).toEqual({ k: 'v' });
    expect(g.listEdges()[0].evidenceRef).toBe('e1');
    expect(g.inEdges('b')[0].evidenceRef).toBe('e1');
  });

  it('修改 addEdge 原始对象或读取返回的边不改变图内边与根因评分', () => {
    const g = new SystemGraph();
    g.addNode({ id: 'a', kind: 'task' });
    g.addNode({ id: 'failed', kind: 'task' });
    const edge = {
      from: 'a',
      to: 'failed',
      kind: 'dependsOn' as const,
      evidenceRef: 'e1',
    };
    g.addEdge(edge);
    (edge as { kind: string }).kind = 'assignedTo';
    (edge as { evidenceRef?: string }).evidenceRef = 'hacked';

    expect(g.listEdges()).toEqual([
      { from: 'a', to: 'failed', kind: 'dependsOn', evidenceRef: 'e1' },
    ]);
    expect(g.inEdges('failed')).toEqual([
      { from: 'a', to: 'failed', kind: 'dependsOn', evidenceRef: 'e1' },
    ]);

    const inEdge = g.inEdges('failed')[0];
    inEdge.kind = 'assignedTo';
    inEdge.evidenceRef = 'tampered';
    expect(g.inEdges('failed')).toEqual([
      { from: 'a', to: 'failed', kind: 'dependsOn', evidenceRef: 'e1' },
    ]);

    const candidates = g.findRootCauseCandidates('failed');
    expect(candidates[0].score).toBe(EDGE_CAUSAL_WEIGHT.dependsOn);
    expect(candidates[0].pathEvidenceRefs).toEqual(['e1']);
  });

  it('修改 topologicalOrder 返回节点不影响图内节点', () => {
    const g = new SystemGraph();
    g.addNode({ id: 'a', kind: 'task', label: 'orig' });
    g.topologicalOrder()[0].label = 'mutated';
    expect(g.getNode('a')?.label).toBe('orig');
  });
});

describe('根因候选：同距离选择最高因果权重路径', () => {
  it('平行边场景选 dependsOn 而非先遍历到的 assignedTo', () => {
    const g = new SystemGraph();
    g.addNode({ id: 'a', kind: 'task' });
    g.addNode({ id: 'failed', kind: 'task' });
    g.addEdge({
      from: 'a',
      to: 'failed',
      kind: 'assignedTo',
      evidenceRef: 'weak',
    });
    g.addEdge({
      from: 'a',
      to: 'failed',
      kind: 'dependsOn',
      evidenceRef: 'strong',
    });

    const candidates = g.findRootCauseCandidates('failed');
    expect(candidates).toHaveLength(1);
    expect(candidates[0].nodeId).toBe('a');
    expect(candidates[0].score).toBe(EDGE_CAUSAL_WEIGHT.dependsOn);
    expect(candidates[0].pathEvidenceRefs).toEqual(['strong']);
    expect(candidates[0].path.map((e) => e.kind)).toEqual(['dependsOn']);
  });

  it('同距离多路径到达同一节点时选更强权重路径（含证据链）', () => {
    const g = new SystemGraph();
    for (const id of ['failed', 'p1', 'p2', 'z']) {
      g.addNode({ id, kind: 'task' });
    }
    g.addEdge({ from: 'p1', to: 'failed', kind: 'assignedTo' });
    g.addEdge({ from: 'p2', to: 'failed', kind: 'assignedTo' });
    g.addEdge({
      from: 'z',
      to: 'p1',
      kind: 'assignedTo',
      evidenceRef: 'weak-path',
    });
    g.addEdge({
      from: 'z',
      to: 'p2',
      kind: 'dependsOn',
      evidenceRef: 'strong-path',
    });

    const candidates = g.findRootCauseCandidates('failed');
    const zCandidates = candidates.filter((c) => c.nodeId === 'z');
    expect(zCandidates).toHaveLength(1);
    expect(zCandidates[0].distance).toBe(2);
    expect(zCandidates[0].score).toBe(EDGE_CAUSAL_WEIGHT.dependsOn / 2);
    expect(zCandidates[0].pathEvidenceRefs).toEqual(['strong-path']);
  });
});

describe('attrs 嵌套值深拷贝隔离', () => {
  it('修改快照/读取返回的嵌套数组与对象不污染内部 attrs', () => {
    const g = projectAgentGraph([
      {
        id: 'a',
        role: 'reviewer',
        capabilities: ['cap1'],
        expertise: ['ts'],
      },
    ]);
    const snap = g.snapshot();
    const snapAttrs = snap.nodes[0]!.attrs as {
      capabilities: string[];
      expertise: string[];
    };
    snapAttrs.capabilities.push('hacked');
    snapAttrs.expertise.push('js');
    expect(g.getNode('a')!.attrs).toEqual({
      capabilities: ['cap1'],
      expertise: ['ts'],
    });

    const view = g.getNode('a')!;
    (view.attrs as { capabilities: string[] }).capabilities.push('x');
    expect(g.getNode('a')!.attrs).toEqual({
      capabilities: ['cap1'],
      expertise: ['ts'],
    });
  });

  it('addNode 传入嵌套 attrs 后修改原对象不污染内部', () => {
    const attrs = { nested: { k: 'v' }, list: ['a'] };
    const g = new SystemGraph();
    g.addNode({ id: 'n', kind: 'task', attrs });
    attrs.list.push('b');
    (attrs.nested as { k: string }).k = 'x';
    expect(g.getNode('n')!.attrs).toEqual({
      nested: { k: 'v' },
      list: ['a'],
    });
  });
});
