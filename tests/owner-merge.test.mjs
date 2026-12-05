import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  MAX_TOOL_DESCRIPTION_CHARS,
  autoGroupsByOwner,
  buildOwnerMergePrompt,
  ownerBlocks,
  ownerMergeFallback,
  parseOwnerMergeResult,
} from '../dist/suggest.js';

const TOOLS = [
  { name: 'search_semantic', description: 'Search papers via Semantic Scholar.', owner: 'scope/semantic' },
  { name: 'get_semantic_paper', description: 'Fetch one paper detail.', owner: 'scope/semantic' },
  { name: 'bgjob_submit', description: 'Submit a background job.', owner: 'bgjobs' },
  { name: 'mystery_tool', description: 'No provider recovered.' },
];

function plan(tools = TOOLS) {
  const { blocks, unowned } = ownerBlocks(tools);
  return { blocks, unowned };
}

test('stage one groups tools by provider and keeps the rest aside', () => {
  const { blocks, unowned } = plan();
  assert.deepEqual(blocks.map((block) => block.owner), ['bgjobs', 'scope/semantic']);
  assert.deepEqual(blocks[1], {
    owner: 'scope/semantic',
    label: 'semantic',
    tools: ['search_semantic', 'get_semantic_paper'],
  });
  assert.deepEqual(unowned, ['mystery_tool']);
});

test('one provider may be split into several sub-groups', () => {
  const { blocks, unowned } = plan();
  const output = JSON.stringify({
    groups: [{
      name: '论文与任务',
      description: '检索论文并提交后台任务',
      loading: 'ondemand',
      subGroups: [
        { owner: 'scope/semantic', name: '检索', tools: ['search_semantic'] },
        { owner: 'scope/semantic', name: '详情', tools: ['get_semantic_paper'] },
        { owner: 'bgjobs', name: '后台', tools: ['bgjob_submit'] },
      ],
    }],
    ungrouped: [],
  });
  const result = parseOwnerMergeResult(output, blocks, [], unowned);
  assert.deepEqual(result.groups[0].tools, ['search_semantic', 'get_semantic_paper', 'bgjob_submit']);
  assert.equal(result.groups[0].subGroups.length, 3);
  assert.deepEqual(result.ungrouped, ['mystery_tool']);
});

test('a tool may not appear in two sub-groups', () => {
  const { blocks } = plan();
  const output = JSON.stringify({
    groups: [{
      name: '重复',
      description: '同一个工具出现两次',
      subGroups: [
        { owner: 'scope/semantic', name: 'A', tools: ['search_semantic'] },
        { owner: 'scope/semantic', name: 'B', tools: ['search_semantic'] },
      ],
    }],
  });
  assert.throws(() => parseOwnerMergeResult(output, blocks, []), /被分到多个子组/);
});

test('a.sub-group may not claim another provider tools', () => {
  const { blocks } = plan();
  const output = JSON.stringify({
    groups: [{
      name: '越界',
      description: '越界',
      subGroups: [{ owner: 'bgjobs', name: '错', tools: ['search_semantic'] }],
    }],
  });
  assert.throws(() => parseOwnerMergeResult(output, blocks, []), /不属于归属/);
});

test('an unknown provider is rejected', () => {
  const { blocks } = plan();
  const output = JSON.stringify({
    groups: [{
      name: '未知',
      description: '未知',
      subGroups: [{ owner: 'ghost-owner', name: 'x', tools: ['search_semantic'] }],
    }],
  });
  assert.throws(() => parseOwnerMergeResult(output, blocks, []), /未知归属/);
});

test('a group without sub-groups derives its provider only when unanimous', () => {
  const { blocks } = plan();
  const single = JSON.stringify({
    groups: [{
      name: '单块',
      description: '只有一个归属',
      tools: ['search_semantic', 'get_semantic_paper'],
    }],
  });
  const result = parseOwnerMergeResult(single, blocks, []);
  assert.deepEqual(result.groups[0].subGroups, [{
    owner: 'scope/semantic',
    name: '单块',
    tools: ['search_semantic', 'get_semantic_paper'],
  }]);

  const mixed = JSON.stringify({
    groups: [{
      name: '混合',
      description: '跨归属却没写子组',
      tools: ['search_semantic', 'bgjob_submit'],
    }],
  });
  assert.throws(() => parseOwnerMergeResult(mixed, blocks, []), /跨了多个归属/);
});

test('the group tools derive from its sub-groups, never from the model list', () => {
  const { blocks } = plan();
  const output = JSON.stringify({
    groups: [{
      name: '派生',
      description: '顶层 tools 被忽略',
      tools: ['mystery_tool'],
      subGroups: [{ owner: 'bgjobs', name: '后台', tools: ['bgjob_submit'] }],
    }],
  });
  const result = parseOwnerMergeResult(output, blocks, []);
  assert.deepEqual(result.groups[0].tools, ['bgjob_submit']);
  assert.ok(!result.groups[0].tools.includes('mystery_tool'));
});

test('group names must be unique and must not clash with existing groups', () => {
  const { blocks } = plan();
  const duplicate = JSON.stringify({
    groups: [
      { name: '同名', description: 'a', subGroups: [{ owner: 'bgjobs', name: 'x', tools: ['bgjob_submit'] }] },
      { name: '同名', description: 'b', subGroups: [{ owner: 'scope/semantic', name: 'y', tools: ['search_semantic'] }] },
    ],
  });
  assert.throws(() => parseOwnerMergeResult(duplicate, blocks, []), /重复的分组名称/);

  const clash = JSON.stringify({
    groups: [{ name: '已有组', description: 'a', subGroups: [{ owner: 'bgjobs', name: 'x', tools: ['bgjob_submit'] }] }],
  });
  assert.throws(() => parseOwnerMergeResult(clash, blocks, ['已有组']), /与现有分组重复/);
});

test('the merge prompt keeps descriptions and forbids invention', () => {
  const { blocks } = plan();
  const long = 'x'.repeat(MAX_TOOL_DESCRIPTION_CHARS + 40);
  const prompt = buildOwnerMergePrompt({
    blocks,
    tools: [
      { name: 'search_semantic', description: long, owner: 'scope/semantic' },
      { name: 'get_semantic_paper', description: 'Fetch one paper detail.', owner: 'scope/semantic' },
      { name: 'bgjob_submit', description: 'Submit a background job.', owner: 'bgjobs' },
    ],
    otherGroupNames: [],
  });
  assert.match(prompt, /search_semantic/);
  assert.match(prompt, /Fetch one paper detail\./);
  assert.match(prompt, /不得编造/);
  assert.match(prompt, /允许把一个块拆成多个 subGroup/);
  assert.match(prompt, /…/, 'long descriptions are truncated, not dropped');
  assert.ok(!prompt.includes(long), 'the full long description is never sent');
  assert.equal(prompt.split('"owner": "scope/semantic"').length - 1, 1, 'owner is stated once per block');
});

test('the deterministic fallback is the plain provider grouping', () => {
  const { result, blocks, unowned } = ownerMergeFallback(TOOLS, ['已有组']);
  assert.equal(blocks.length, 2);
  assert.deepEqual(unowned, ['mystery_tool']);
  assert.deepEqual(result.groups.map((group) => group.name), ['bgjobs', 'semantic']);
  assert.deepEqual(result.ungrouped, ['mystery_tool']);
  // The refactor must not change the historical one-provider-per-group result.
  assert.deepEqual(autoGroupsByOwner(TOOLS, ['已有组']), result);
});
