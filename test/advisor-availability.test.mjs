import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';
import { apply } from '../lib/index.js';

for (const [available, firstFails] of [[false, false], [true, false], [true, true]]) test(`advisor availability ${available}, initial failure ${firstFails}`, async () => {
  const routes = [];
  apply({ get: name => name === 'advisor' && available ? { getSession: () => null } : undefined, effect() {}, inject: (_, fn) => fn({ effect: cb => cb(), webServer: { register: route => routes.push(route) } }) });
  async function call(name) {
    const url = `/plugins/dsh-provider-balance/${name}?sessionId=s`;
    let response;
    await routes.find(route => url.startsWith(route.path + '?')).handler({ url, method: 'GET', headers: {host:'localhost'}, socket: { remoteAddress: '127.0.0.1' } }, {writeHead: status => assert.equal(status, 200), end: body => { response = JSON.parse(body); }});
    return response;
  }
  const balance = await call('advisor');
  assert.equal(balance.advisorAvailable, available);
  assert.equal((await call('advisor-target')).advisorAvailable, available);
  let definition, render, requestCount = 0, intervals = 0, stateIndex = 0, refIndex = 0;
  const effects = [], states = [], refs = [], listeners = new Map();
  const react = { createElement: () => ({}), useState(init) { const i = stateIndex++; if (!(i in states)) states[i] = init; return [states[i], value => { states[i] = value; }]; }, useRef(init) { const i = refIndex++; return refs[i] ??= {current:init}; }, useCallback: fn => fn, useEffect: fn => effects.push(fn) };
  vm.runInNewContext(fs.readFileSync(new URL('../lib/client.js', import.meta.url),'utf8'), { window: {addEventListener: (key, fn) => listeners.set(key, fn), __ModuleLoader__:{load: value => {definition=value;}}}, URL, document:{addEventListener: (key, fn) => listeners.set(key, fn), baseURI:'http://localhost/',getElementById:()=>({})}, fetch:async () => {if (++requestCount === 1 && firstFails) throw new Error("offline"); return {text:async () => JSON.stringify(balance)};}, setInterval:()=>++intervals });
  definition.factory(name => name === 'react' ? react : null).apply({ slots:{inject:(_,fn)=>fn(),register:(opts,fn)=>{if(opts.id==='dsh-provider-balance-advisor') render=fn;}} });
  assert.equal(render({sessionId:'s'}), null);
  effects.splice(0).forEach(fn => fn());
  await new Promise(setImmediate);
  stateIndex = refIndex = 0;
  assert.equal(render({sessionId:'s'}) !== null, available && !firstFails);
  effects[1]();
  if (firstFails) {
    assert.equal(intervals, 0);
    assert.equal(typeof listeners.get('focus'), 'function');
    listeners.get('visibilitychange')();
    listeners.get('focus')();
    await new Promise(setImmediate);
    effects.length = 0;
    stateIndex = refIndex = 0;
    assert.notEqual(render({sessionId:'s'}), null);
    effects[1]();
  } else if (!available) {
    assert.equal(listeners.has('focus'), false);
    assert.equal(listeners.has('visibilitychange'), false);
  }
  assert.equal(requestCount, firstFails ? 2 : 1);
  assert.equal(intervals, available ? 2 : 0);
});
