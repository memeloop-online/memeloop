import type { IToolRegistry } from 'memeloop';
import { createNodeRuntime, type NodeRuntimeOptions } from './nodeRuntime.js';

// Compile only: never start a runtime.
export function checkConfigureTools(custom: IToolRegistry, options: NodeRuntimeOptions) {
  void createNodeRuntime({
    configureTools(registry) {
      registry.registerTool('legacy', () => true);
      registry.registerTool({
        name: 'echo',
        description: 'Echo a value',
        parameters: { type: 'object' },
        execute(parameters) {
          // @ts-expect-error Arguments are unknown until validated.
          const unchecked: string = parameters.value;
          return unchecked;
        },
      });
    },
  });
  void createNodeRuntime({
    toolRegistry: custom,
    configureTools(registry) {
      registry.registerTool('legacy', () => true);
      // @ts-expect-error Injected hosts need not implement descriptor registration.
      registry.registerTool({ name: 'echo', description: 'Echo', parameters: {}, execute() {} });
    },
  });
  void createNodeRuntime(options);
}
