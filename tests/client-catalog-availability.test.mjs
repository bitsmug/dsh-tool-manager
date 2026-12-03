import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const source = readFileSync(new URL('../src/client.js', import.meta.url), 'utf8')
  .replace('exports.apply = apply;', 'exports.testApi = { groupDraftIssues, groupEditorRisk, toolSourceBadge, mergeLiveCatalog, catalogProbeNotice, groupMemberLabel }; exports.apply = apply;');
let plugin;
vm.runInNewContext(source, { window: { __ModuleLoader__: { load: (entry) => {
  plugin = entry.factory((name) => name === 'react' ? { createElement: (type, props, ...children) => ({ type, props, children }) } : {});
} } } });
const { groupDraftIssues, groupEditorRisk, toolSourceBadge, mergeLiveCatalog, catalogProbeNotice, groupMemberLabel } = plugin.testApi;
const group = { name: '旧组', description: '描述', patterns: ['gone*'], loading: 'always', disabled: ['gone_one'] };
const policy = { groups: [group], disabled: ['gone_two'] };
const preset = (p, tools = []) => ({ policy: p, tools });

test('only unchanged saved invisible groups escape empty validation', () => {
  assert.equal(groupDraftIssues(preset(policy), policy).empty.length, 0);
  for (const patch of [{name:'新名'}, {description:'新描述'}, {patterns:['gone_other']}, {loading:'off'}, {disabled:['gone_two']}]) {
    assert.equal(groupDraftIssues(preset({ ...policy, groups: [{ ...group, ...patch }] }), policy).empty.length, 1);
  }
  assert.equal(groupDraftIssues(preset({ ...policy, disabled: [] }), policy).empty.length, 1);
  assert.equal(groupDraftIssues(preset(policy), { groups: [], disabled: [] }).empty.length, 1);
  assert.equal(groupDraftIssues(preset({ groups: [{ name:'empty', patterns:[] }], disabled:[] }), { groups: [{name:'empty',patterns:[]}], disabled:[] }).empty.length, 1);
});

test('exemption does not suppress conflicts, including in MCP mode', () => {
  const p = { mode:'mcp', disabled:['x', 'gone_two'], groups:[{name:'A', patterns:['x']}, {name:'B', patterns:['x']}, group] };
  const issues = groupDraftIssues(preset(p, [{name:'x'}]), policy);
  assert.equal(issues.disabledMembers.length, 3, 'a configured but absent disabled name still conflicts');
  assert.equal(issues.duplicates.length, 1);
  assert.equal(issues.empty.length, 2);
});

test('editor rejects wildcards and unavailable patterns or disabled names', () => {
  const p = preset({ groups: [], disabled: [] }, [{name:'visible'}]);
  assert.equal(groupEditorRisk({patterns:['visible']}, p), false);
  for (const g of [{patterns:['gone']}, {patterns:['vis*']}, {patterns:['visible'], disabled:['gone']}]) assert.equal(groupEditorRisk(g, p), true);
});

test('source badge identifies only session extras and explains observation scope', () => {
  const badge = toolSourceBadge({source:'session'});
  assert.equal(badge.children[0], '会话工具');
  assert.match(badge.props.title, /活跃会话/);
  assert.match(badge.props.title, /其他会话不一定可用/);
  assert.match(badge.props['aria-label'], /其他会话不一定可用/);
  assert.match(source, /会话工具可能因会话而异/);
  assert.equal(toolSourceBadge({}), null);
  assert.equal(toolSourceBadge({source:'preset'}), null);
  const probe = toolSourceBadge({source:'probe'});
  assert.equal(probe.children[0], '探测工具');
  assert.match(probe.props.title, /内部探测会话/);
  assert.match(probe.props.title, /不保证实际会话可用/);
  const recent = toolSourceBadge({source:'recent'});
  assert.equal(recent.children[0], '近期');
  assert.match(recent.props.className, /recent/);
  assert.match(source, /hasRecentTools\(preset\) \? h\("span"[^\n]+近期工具可能已不可用/);
  assert.match(source, /preset\.recentSessionTruncated === true \? h\("div"[^\n]+近期会话观察可能不完整/);
});

test('group member accessibility labels include inherited and individual status', () => {
  assert.equal(groupMemberLabel('read','文件','always',false), 'read，文件，常驻组');
  assert.equal(groupMemberLabel('read','文件','ondemand',true), 'read，文件，按需组，已关闭');
  assert.equal(groupMemberLabel('read','文件','off',false), 'read，文件，关闭组');
});

test('group controls expose expansion state and a live target only when expanded', () => {
  assert.match(source, /"aria-expanded": open/);
  assert.match(source, /open \? \{ "aria-controls": "tm-group-" \+ key \} : \{\}/);
  assert.match(source, /className: "tm_group_body", id: "tm-group-" \+ key/);
});

test('probe status notices are conditional and distinguish outcomes', () => {
  assert.equal(catalogProbeNotice({}), null);
  assert.equal(catalogProbeNotice({catalogProbeStatus:'unknown'}), null);
  assert.equal(catalogProbeNotice({catalogProbeStatus:'ok'}), null);
  assert.match(catalogProbeNotice({catalogProbeStatus:'unavailable'}), /不可用/);
  assert.match(catalogProbeNotice({catalogProbeStatus:'unavailable', tools:[{source:'recent'}]}), /已保留近期观察.*不保证当前可用/);
  assert.doesNotMatch(catalogProbeNotice({catalogProbeStatus:'unavailable', tools:[{source:'session'}]}), /近期观察/);
  assert.match(catalogProbeNotice({catalogProbeStatus:'failed'}), /失败/);
  assert.match(catalogProbeNotice({catalogProbeStatus:'failed',catalogProbeError:'factory missing'}), /原因：factory missing/);
});

test('catalog refresh merges probe metadata without overwriting drafts or missing fields', () => {
  const current = { revision: 1, presets: [{ id:'a', policy:{ disabled:['x'] }, tools:[{name:'old'}], catalogProbeStatus:'ok' }] };
  const refresh = (extra) => mergeLiveCatalog(current, { revision: 2, presets:[{id:'a', tools:[{name:'new', source:'probe'}], ...extra}] });
  for (const status of ['ok', 'unavailable', 'failed']) {
    const result = refresh({catalogProbeStatus:status});
    assert.equal(result.presets[0].catalogProbeStatus, status);
    assert.equal(result.presets[0].tools[0].source, 'probe');
    assert.equal(result.presets[0].policy, current.presets[0].policy);
    assert.equal(result.revision, 1);
  }
  assert.equal(refresh({}).presets[0].catalogProbeStatus, 'ok');
  assert.equal(refresh({catalogProbeStatus:'invalid'}).presets[0].catalogProbeStatus, 'ok');
  assert.equal(refresh({liveSessionCount: 1}).presets[0].catalogProbeStatus, undefined, 'a live session supersedes a cold probe status');
  const failure = refresh({catalogProbeStatus:'failed', catalogProbeError:'factory missing'});
  assert.equal(failure.presets[0].catalogProbeError, 'factory missing');
  const recovered = mergeLiveCatalog(failure,{presets:[{id:'a',tools:[{name:'new',source:'probe'}],catalogProbeStatus:'ok'}]});
  assert.equal(recovered.presets[0].catalogProbeError, undefined);
  assert.equal(mergeLiveCatalog(current, {presets:[{id:'a', broken:true, tools:[], catalogProbeStatus:'failed'}]}).presets[0], current.presets[0]);
});
