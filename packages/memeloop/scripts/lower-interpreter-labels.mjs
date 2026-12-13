import { parse } from 'acorn';

const isFunction = node => /^(?:Function|ArrowFunction)/.test(node.type);
const isLoop = node => /^(?:For|While|DoWhile)/.test(node.type);
const children = node => Object.values(node).flatMap(value => Array.isArray(value)
  ? value.filter(child => child && typeof child.type === 'string')
  : value && typeof value.type === 'string' ? [value] : []);

function applyEdits(source, start, end, edits) {
  let result = '';
  let cursor = start;
  for (const edit of edits.filter(edit => edit.start >= start && edit.end <= end).sort((a, b) => a.start - b.start)) {
    if (edit.start < cursor) throw new Error('Overlapping interpreter edits');
    result += source.slice(cursor, edit.start) + edit.text;
    cursor = edit.end;
  }
  return result + source.slice(cursor, end);
}

/**
 * WASM2JS lowers a large br_table into deeply nested labelled blocks. Stock
 * Hermes rejects their parser depth. Lower only those generated block ladders
 * to a shallow dispatcher; the QuickJS interpreter and guest boundary stay intact.
 *
 * Each case is the next block's suffix. A break to label i resumes immediately
 * after its block, and ordinary completion falls through to the next suffix.
 * Reject escaping unlabelled jumps or lexical bindings rather than changing
 * their targets/scopes when introducing a switch and a loop.
 */
export function lowerInterpreterLabels(source, minimumDepth = 128) {
  const ast = parse(source, { ecmaVersion: 'latest', sourceType: 'module' });
  const replacements = [];
  let sequence = 0;
  let maximumLoweredDepth = 0;
  function visit(node) {
    if (node.type === 'LabeledStatement' && node.body.type === 'BlockStatement') {
      const chain = [node];
      let last = node;
      while (last.body.body[0]?.type === 'LabeledStatement' && last.body.body[0].body.type === 'BlockStatement') {
        last = last.body.body[0];
        chain.push(last);
      }
      if (chain.length >= minimumDepth) {
        let prefix;
        do { prefix = `__memeloopInterpreterDispatch${sequence++}`; } while (source.includes(prefix));
        const state = `${prefix}Position`;
        const targets = new Map(chain.map((label, index) => [label.label.name, chain.length - index]));
        const jumps = [];
        function scan(value, breakDepth = 0, loopDepth = 0) {
          if (value.type === 'FunctionDeclaration') throw new Error('Cannot lower interpreter label chain containing a block function');
          if (isFunction(value)) return;
          if ((value.type === 'VariableDeclaration' && value.kind !== 'var') || value.type === 'ClassDeclaration') {
            throw new Error('Cannot lower interpreter label chain containing lexical bindings');
          }
          if ((value.type === 'BreakStatement' && !value.label && breakDepth === 0)
            || (value.type === 'ContinueStatement' && !value.label && loopDepth === 0)) {
            throw new Error('Cannot lower interpreter label chain containing an escaping unlabelled jump');
          }
          if (value.type === 'BreakStatement' && value.label && targets.has(value.label.name)) {
            jumps.push({ start: value.start, end: value.end, text: `{${state}=${targets.get(value.label.name)};continue ${prefix};}` });
          }
          for (const child of children(value)) {
            scan(child, breakDepth + Number(isLoop(value) || value.type === 'SwitchStatement'), loopDepth + Number(isLoop(value)));
          }
        }
        scan(node);
        const segments = [last.body.body, ...chain.slice(0, -1).reverse().map(label => label.body.body.slice(1))];
        const cases = segments.map((statements, index) => `case ${index}:` + statements.map(statement => applyEdits(source, statement.start, statement.end, jumps)).join('\n')).join('\n');
        replacements.push({
          start: node.start,
          end: node.end,
          text: `{var ${state}=0;${prefix}:while(true){switch(${state}){${cases}\n}break ${prefix};}}`,
        });
        maximumLoweredDepth = Math.max(maximumLoweredDepth, chain.length);
        return;
      }
    }
    for (const child of children(node)) visit(child);
  }
  visit(ast);
  return { code: applyEdits(source, 0, source.length, replacements), loweredChains: replacements.length, maximumLoweredDepth };
}
