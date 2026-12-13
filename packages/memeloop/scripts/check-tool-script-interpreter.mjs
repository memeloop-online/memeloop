import { newQuickJSWASMModuleFromVariant } from 'quickjs-emscripten-core';
import variant from '../dist/tool-script-interpreter.mjs';

// Run this against the built artifact. The same entry can be bundled with the
// consumer's React Native Babel preset for the standalone stock Hermes CLI.
async function checkInterpreter() {
  const engine = await newQuickJSWASMModuleFromVariant(variant);
  const runtime = engine.newRuntime();
  runtime.setMemoryLimit(32 * 1024 * 1024);
  const vm = runtime.newContext();
  const calls = [];
  try {
    const tools = vm.newObject();
    const call = vm.newFunction('call', (nameHandle, argumentsHandle) => {
      const name = vm.getString(nameHandle);
      const arguments_ = vm.dump(argumentsHandle);
      if (name !== 'sum') throw new Error('Unknown tool');
      calls.push({ name, arguments: arguments_ });
      return vm.newNumber(arguments_.values.reduce((sum, value) => sum + value, 0));
    });
    vm.setProp(tools, 'call', call);
    vm.setProp(vm.global, 'tools', tools);
    call.dispose();
    tools.dispose();
    const result = vm.unwrapResult(vm.evalCode(`JSON.stringify({
      answer: tools.call('sum', {values:[19,23]}) * 2,
      hostProcess: typeof process,
      network: typeof fetch
    })`));
    const guest = JSON.parse(result.consume(value => vm.getString(value)));
    if (guest.answer !== 84 || guest.hostProcess !== 'undefined' || guest.network !== 'undefined' || calls.length !== 1) {
      throw new Error('Guest arithmetic, callback or isolation check failed');
    }
    let interrupts = 0;
    runtime.setInterruptHandler(() => ++interrupts > 8);
    const interrupted = vm.evalCode('for (;;) {}');
    if (!interrupted.error) {
      interrupted.dispose();
      throw new Error('Guest loop did not interrupt');
    }
    const interruption = vm.dump(interrupted.error);
    interrupted.dispose();
    runtime.removeInterruptHandler();
    const next = vm.unwrapResult(vm.evalCode('6 * 7'));
    const recovered = next.consume(value => vm.getNumber(value));
    if (recovered !== 42 || !/interrupt/i.test(interruption.message)) throw new Error('Interpreter failed to recover after interruption');
    return { status: 'PASS', guest, calls, interruption: interruption.message, recovered };
  } finally {
    vm.dispose();
    runtime.dispose();
  }
}

checkInterpreter().then(result => console.log(JSON.stringify(result))).catch(error => {
  console.error(error);
  setTimeout(() => { throw error; }, 0);
});
