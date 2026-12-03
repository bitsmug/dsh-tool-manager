import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const source = readFileSync(new URL('../src/client.js', import.meta.url), 'utf8')
  .replace('exports.apply = apply;', 'exports.testApi = { mergeLiveCatalog, groupOpenForQuery, runCatalogRefresh }; exports.apply = apply;');
let plugin;
vm.runInNewContext(source, { window: { __ModuleLoader__: { load: (entry) => {
  plugin = entry.factory((name) => name === 'react' ? { createElement() {} } : {});
} } } });
const { mergeLiveCatalog, groupOpenForQuery, runCatalogRefresh } = plugin.testApi;

test('catalog merge preserves snapshot revision and every draft policy', () => {
  const a = { id: 'a', policy: { disabled: ['draft'], groups: [{ _key: 'x', patterns: ['x'] }] }, tools: [{ name: 'old' }], transport: 'native' };
  const b = { id: 'b', policy: { mode: 'mcp', groups: [] }, tools: [{ name: 'old-b' }] };
  const draft = { revision: 5, generation: { model: 'draft' }, presets: [a, b] };
  const updated = mergeLiveCatalog(draft, { revision: 99, generation: null, presets: [
    { id: 'a', policy: { disabled: [] }, tools: [{ name: 'new', source: 'session' }], liveSessionCount: 2, transport: 'ptc', constantTokens: 42 },
    { id: 'b', tools: [{ name: 'new-b' }] }, { id: 'new', tools: [] },
  ] });
  assert.equal(updated.revision, 5);
  assert.equal(updated.generation, draft.generation);
  assert.equal(updated.presets.length, 2);
  assert.equal(updated.presets[0].policy, a.policy);
  assert.equal(updated.presets[1].policy, b.policy);
  assert.equal(updated.presets[0].tools[0].name, 'new');
  assert.equal(updated.presets[0].liveSessionCount, 2);
  assert.equal(updated.presets[1].tools[0].name, 'new-b');
  assert.equal(updated.presets[0].transport, 'ptc');
  assert.equal(updated.presets[0].constantTokens, 42);
  assert.equal(a.tools[0].name, 'old');
});

test('partial failures and missing fields do not erase existing catalog', () => {
  const presets = [
    { id: 'a', tools: [{ name: 'a' }], policy: {}, transport: 'ptc', constantTokens: 12 },
    { id: 'b', tools: [{ name: 'b' }], policy: {} },
    { id: 'c', tools: [{ name: 'c' }], policy: {} },
    { id: 'd', tools: [{ name: 'd' }], policy: {} },
  ];
  const current = { revision: 1, presets };
  const result = mergeLiveCatalog(current, { presets: [
    { id: 'a', tools: [{ name: 'fresh' }], constantTokens: null },
    { id: 'b', broken: 'failed', tools: [] },
    { id: 'c', tools: [{ bad: true }] },
  ] });
  assert.equal(result.presets[0].tools[0].name, 'fresh');
  assert.equal(result.presets[0].constantTokens, 12);
  for (let i = 1; i < 4; i++) assert.equal(result.presets[i], presets[i]);
  assert.equal(mergeLiveCatalog(current, { presets: null }), current);
  assert.equal(mergeLiveCatalog(current, null), current);
  assert.equal(mergeLiveCatalog(current, { presets: [{ id: 'a', tools: [] }] }).presets[0].tools.length, 0);
});

test('unchanged catalogs retain references even when the registry order changes', () => {
  const tools = [{ name:'read', description:'Read', parameters:{} }, { name:'web', description:'Web', parameters:{type:'object',properties:{q:{type:'string'}}} }];
  const first = { id:'a', policy:{disabled:['draft'],groups:[]}, tools, liveSessionCount:0, catalogProbeStatus:'ok', transport:'native' };
  const second = { id:'b', policy:{disabled:[],groups:[]}, tools:[{name:'other'}] };
  const draft = { revision:7, presets:[first,second] };
  const reordered = JSON.parse(JSON.stringify({ presets:[{id:'a',tools:[tools[1],tools[0]], liveSessionCount:0,catalogProbeStatus:'ok',transport:'native'}, {id:'b',tools:[{name:'other'}]}] }));
  reordered.presets[0].tools[0].parameters = {properties:{q:{type:'string'}},type:'object'};
  assert.equal(mergeLiveCatalog(draft, reordered), draft);
  assert.equal(draft.presets[0].tools, tools);
  reordered.presets[1].tools[0].description = 'changed';
  const updated = mergeLiveCatalog(draft, reordered);
  assert.notEqual(updated, draft);
  assert.equal(updated.presets[0], first);
  assert.equal(updated.presets[1].policy, second.policy);
  assert.equal(updated.revision, 7);
  assert.equal(updated.presets[1].tools[0].description, 'changed');
});

test('catalog metadata changes and duplicate names are not mistaken for an unchanged snapshot', () => {
  const original = { revision:1, presets:[{id:'a',tools:[{name:'x'},{name:'y'}],catalogProbeStatus:'ok',liveSessionCount:0}] };
  assert.notEqual(mergeLiveCatalog(original,{presets:[{id:'a',tools:[{name:'x'},{name:'y'}],catalogProbeStatus:'failed'}]}),original);
  assert.notEqual(mergeLiveCatalog(original,{presets:[{id:'a',tools:[{name:'x'},{name:'x'}]}]}),original);
  const live = mergeLiveCatalog(original,{presets:[{id:'a',tools:[{name:'x'},{name:'y'}],liveSessionCount:1}]});
  assert.equal(live.presets[0].catalogProbeStatus,undefined);
  const priced = { revision:1, presets:[{id:'a',tools:[{name:'x'}],transport:'ptc',constantTokens:42}] };
  const native = mergeLiveCatalog(priced,{presets:[{id:'a',tools:[{name:'x'}],transport:'native'}]});
  assert.equal(native.presets[0].constantTokens,undefined, 'a complete native snapshot can remove obsolete PTC pricing');
});

test('recent truncation refresh handles both boolean transitions and missing fields', () => {
  const tools = [{name:'x', source:'recent'}];
  const policy = {disabled:['draft'], groups:[]};
  const initial = {revision:7, presets:[{id:'a', tools, policy}]};
  const refresh = (current, extra) => mergeLiveCatalog(current, {revision:99, presets:[{id:'a', tools, policy:{}, ...extra}]});
  const truncated = refresh(initial, {recentSessionTruncated:true});
  assert.equal(truncated.presets[0].recentSessionTruncated, true);
  assert.equal(refresh(truncated, {}), truncated);
  assert.equal(refresh(truncated, {recentSessionTruncated:null}), truncated);
  const complete = refresh(truncated, {recentSessionTruncated:false});
  assert.notEqual(complete, truncated);
  assert.equal(complete.presets[0].recentSessionTruncated, false);
  assert.equal(complete.presets[0].policy, policy);
  assert.equal(complete.presets[0].tools, tools);
  assert.equal(complete.revision, 7);
  assert.equal(refresh(complete, {recentSessionTruncated:false}), complete);
  assert.equal(refresh(complete, {recentSessionTruncated:true}).presets[0].recentSessionTruncated, true);
});

test('automatic refresh is silent while manual refresh reports progress and shares a lock', async () => {
  const progress = [], errors = [], accepted = [], lock = { current:false };
  let release, calls = 0;
  const gate = new Promise(resolve => { release = resolve; });
  const actions = { setRefreshing: v => progress.push(v), clearError: () => errors.push('clear'), request: () => ++calls === 1 ? gate : Promise.resolve('after-click'), accept: value => accepted.push(value), failure: e => errors.push(e.message) };
  const auto = runCatalogRefresh(false,lock,actions);
  assert.equal(lock.current,true);
  assert.deepEqual(progress,[], 'automatic polling is silent');
  const joined = runCatalogRefresh(true,lock,actions);
  const repeated = runCatalogRefresh(true,lock,actions);
  assert.equal(repeated, joined, 'repeated clicks share one manual refresh');
  assert.deepEqual(progress,[true], 'a manual click waits for the in-flight request visibly');
  release('updated'); await Promise.all([auto,joined,repeated]);
  assert.equal(lock.current,false);
  assert.equal(calls,2, 'manual refresh samples again after the click');
  assert.deepEqual(progress,[true,false]);
  assert.deepEqual(accepted,['updated','after-click']);
  await runCatalogRefresh(true,lock,{...actions,request:()=>Promise.resolve('manual')});
  assert.deepEqual(progress,[true,false,true,false]);
  assert.deepEqual(errors,['clear','clear']);
});

test('manual refresh retries after an obsolete in-flight poll', async () => {
  const lock = {current:false}, progress = [], accepted = [];
  let release, oldLive = true, calls = 0;
  const old = new Promise(resolve => { release = resolve; });
  const actions = {setRefreshing:v=>progress.push(v),clearError:()=>{},request:()=>{ calls++; return old; },accept:()=>{},failure:()=>{},usable:()=>oldLive};
  const auto = runCatalogRefresh(false,lock,actions);
  await Promise.resolve();
  oldLive = false;
  const manual = runCatalogRefresh(true,lock,{...actions, usable:()=>true, request:()=>{ calls++; return Promise.resolve('fresh'); }, accept:value=>accepted.push(value)});
  release('old'); await Promise.all([auto,manual]);
  assert.equal(calls,2);
  assert.deepEqual(accepted,['fresh']);
  assert.deepEqual(progress,[true,false]);
  assert.equal(lock.current,false);
});

test('a queued manual refresh reports cancellation when editing starts', async () => {
  const lock={current:false}, progress=[], cancelled=[];
  let release, allowed=true, calls=0;
  const pending=new Promise(resolve=>{release=resolve;});
  const actions={setRefreshing:v=>progress.push(v),clearError:()=>{},request:()=>{calls++;return pending;},accept:()=>{},failure:()=>{},usable:()=>allowed,cancelled:()=>cancelled.push(true)};
  const auto=runCatalogRefresh(false,lock,actions);
  await Promise.resolve();
  const manual=runCatalogRefresh(true,lock,actions);
  allowed=false; release('old');
  await Promise.all([auto,manual]);
  assert.equal(calls,1);
  assert.deepEqual(cancelled,[true]);
  assert.deepEqual(progress,[true,false]);
});

test('automatic refresh still reports errors and releases its lock', async () => {
  const lock = {current:false}, progress = [], errors = [];
  await runCatalogRefresh(false,lock,{setRefreshing:v=>progress.push(v),clearError:()=>{},request:()=>Promise.reject(new Error('offline')),accept:()=>{},failure:e=>errors.push(e.message)});
  assert.equal(lock.current,false);
  assert.deepEqual(progress,[]);
  assert.deepEqual(errors,['offline']);
});

test('search opens matching member groups without changing expansion state', () => {
  const expanded = {};
  const members = [{ name: 'session_tool', description: 'Useful capability' }];
  assert.equal(groupOpenForQuery(expanded, 'g', members, 'session'), true);
  assert.equal(groupOpenForQuery(expanded, 'g', members, 'capability'), true);
  assert.equal(groupOpenForQuery(expanded, 'g', members, 'other'), false);
  assert.equal(groupOpenForQuery(expanded, 'g', members, ''), false);
  assert.deepEqual(expanded, {});
  assert.equal(groupOpenForQuery({ g: true }, 'g', members, ''), true);
});
