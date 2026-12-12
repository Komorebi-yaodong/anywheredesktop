import { parentPort } from 'node:worker_threads'
import { newQuickJSWASMModuleFromVariant } from 'quickjs-emscripten-core'
import variant from '@jitl/quickjs-singlefile-cjs-release-sync'

// Each check has a fresh worker and WASM heap. Only JSON crosses the guest/host boundary.
async function execute({ source, input, timeoutMs }) {
  const module = await newQuickJSWASMModuleFromVariant(variant.default ?? variant)
  const vm = module.newContext()
  const deadline = Date.now() + timeoutMs
  vm.runtime.setMemoryLimit(16 * 1024 * 1024)
  vm.runtime.setMaxStackSize(512 * 1024)
  vm.runtime.setInterruptHandler(() => Date.now() >= deadline)
  let sequence = 0
  const requests = new Map()
  const bridge = vm.newFunction('request', (encoded) => {
    const raw = vm.getString(encoded)
    if (raw.length > 524288 || ++sequence > 32) return vm.throw('script_io_limit')
    const deferred = vm.newPromise()
    requests.set(sequence, deferred)
    parentPort.postMessage({ kind: 'request', id: sequence, raw })
    return deferred.handle
  })
  vm.setProp(vm.global, '__request', bridge)
  bridge.dispose()
  // Stream diagnostics before the check settles, including the lines preceding a timeout.
  let logCount = 0
  const log = vm.newFunction('log', (line) => {
    if (logCount++ < 12)
      parentPort.postMessage({ kind: 'log', line: vm.getString(line).slice(0, 250) })
  })
  vm.setProp(vm.global, '__log', log)
  log.dispose()
  const program = `
    (async function (request, log, ctx) {
      'use strict';
      delete globalThis.__request;
      delete globalThis.__log;
      let lines = 0;
      ctx.log = (...values) => {
        if (lines++ < 12) log(values.map(String).join(' ').slice(0, 250));
      };
      const call = async (op, ...args) => {
        const result = JSON.parse(await request(JSON.stringify({op, args})));
        if (result.error) throw new Error(result.error);
        return result.value;
      };
      ctx.http = {
        get: (url, options) => call('http', {...options, url, method:'GET'}),
        post: (url, body, options) => call('http', {...options, url, method:'POST', body}),
        request: options => call('http', options)
      };
      ctx.fs = {};
      for (const op of ['exists','stat','readText','readJSON','writeText','writeJSON','appendText','list','mkdir','copy','move']) {
        ctx.fs[op] = (...args) => call(op, ...args);
      }
      const output = await (async function () {
        ${source}
        if (typeof main !== 'function') throw new Error('main(ctx) required');
        return main(ctx);
      })();
      return JSON.stringify({output});
    })(globalThis.__request, globalThis.__log, JSON.parse(${JSON.stringify(JSON.stringify(input))}))`
  const evaluated = vm.evalCode(program, 'trigger.js', { type: 'global' })
  if (evaluated.error) throw new Error(vm.dump(evaluated.error)?.message || 'script_syntax_error')
  function pump() {
    const jobs = vm.runtime.executePendingJobs()
    if (jobs.error) throw new Error('script_job_failed')
    const state = vm.getPromiseState(evaluated.value)
    if (state.type === 'pending') {
      if (!requests.size) throw new Error('script_unresolved_promise')
      return
    }
    if (state.type === 'rejected')
      throw new Error(vm.dump(state.error)?.message || 'script_rejected')
    if (requests.size) throw new Error('await_all_script_io')
    const json = vm.getString(state.value)
    if (json.length > 262144) throw new Error('script_output_too_large')
    parentPort.postMessage({ kind: 'done', json })
  }
  parentPort.on('message', ({ id, json }) => {
    const pending = requests.get(id)
    if (!pending) return
    requests.delete(id)
    const response = vm.newString(json)
    pending.resolve(response)
    response.dispose()
    try {
      pump()
    } catch (error) {
      fail(error)
    }
  })
  pump()
}

function fail(error) {
  parentPort.postMessage({
    kind: 'error',
    message: String(error?.message || 'script_failed').slice(0, 300)
  })
}
parentPort.once('message', (options) => execute(options).catch(fail))
