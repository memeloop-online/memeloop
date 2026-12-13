import assert from 'node:assert/strict';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import { lowerInterpreterLabels } from '../../packages/memeloop/scripts/lower-interpreter-labels.mjs';

function ladder(depth, inner, suffix = index => `trace.push(${index});`) {
  let code = inner;
  for (let index = depth - 1; index >= 0; index--) code = `L${index}:{${code}}${suffix(index)}`;
  return code;
}

// These are trusted generated build fixtures, never model/guest source.
const run = (source, target) => JSON.stringify(runInNewContext(`${source};run(${target})`));

test('preserves every break target and fallthrough in a 260-label WASM2JS ladder', () => {
  const jumps = Array.from({ length: 260 }, (_, index) => `case ${index}: break L${index};`).join('');
  const source = `function run(target){var trace=[];${ladder(260, `trace.push(-1);switch(target){${jumps}}`)}return trace;}`;
  const lowered = lowerInterpreterLabels(source);
  assert.equal(lowered.loweredChains, 1);
  assert.equal(lowered.maximumLoweredDepth, 260);
  for (let target = -1; target <= 260; target++) assert.equal(run(lowered.code, target), run(source, target), `target ${target}`);
});

test('preserves inner loop/switch breaks, outer labelled control flow, and returns', () => {
  const inner = `for(var k=0;k<4;k++){if(k===1)continue;trace.push(k);if(k===2)break;}
    switch(target){case 0:break;case 1:continue outer;case 2:break outer;case 3:return trace;default:break L1;}`;
  const source = `function run(target){var trace=[];outer:for(var j=0;j<2;j++){${ladder(4, inner)}}return trace;}`;
  const lowered = lowerInterpreterLabels(source, 3);
  for (let target = 0; target <= 4; target++) assert.equal(run(lowered.code, target), run(source, target));
});

test('fails closed on escaping unlabelled jumps and lifted lexical declarations', () => {
  for (const inner of ['break;', 'continue;', 'let x=1;', 'const x=1;', 'class X{}', 'function f(){}']) {
    const source = `function run(){var trace=[];while(true){${ladder(4, inner)}}}`;
    assert.throws(() => lowerInterpreterLabels(source, 3), /Cannot lower interpreter label chain/);
  }
});

test('does not rewrite guest strings, shallow blocks, or function-local labels', () => {
  const source = `function run(){var trace=[];${ladder(4, `var f=function(){L1:{break L1;}};f();trace.push('break L1;');`) }return trace;}`;
  assert.equal(run(lowerInterpreterLabels(source, 3).code, 0), run(source, 0));
  assert.equal(lowerInterpreterLabels(source).code, source);
});
