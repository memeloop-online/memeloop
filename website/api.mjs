import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { Application } from 'typedoc';
import { packages, site, sources } from './packages.mjs';

for (const pkg of packages) {
  const { root, name, version, output } = pkg;
  const entryPoints = sources(pkg);
  console.log(name, entryPoints.length, 'public source entries');
  const app = await Application.bootstrap({
    name: (name === 'memeloop' ? 'MemeLoop' : name) + ' ' + version,
    tsconfig: resolve(root, name === 'memeloop' ? 'tsconfig.build.json' : 'tsconfig.json'),
    entryPoints,
    basePath: resolve(root, 'src'),
    readme: 'none',
    // Unused imports are lint concerns; keep structural type diagnostics enabled.
    compilerOptions: { noUnusedLocals: false, noUnusedParameters: false },
    excludePrivate: true,
    excludeInternal: true,
    navigationLinks: {
      'API 索引': '/memeloop/reference', 'API index': '/memeloop/en/reference',
      '开发指南': '/memeloop/developer', 'Developer guides': '/memeloop/en/developer',
    },
  });
  // Type-check the public graph and ambient shims, not unrelated tests from tsconfig.include.
  const options = app.options;
  const ambient = options.getFileNames().filter(path => path.endsWith('.d.ts') && !path.includes('__tests__'));
  options.setCompilerOptions([...entryPoints, ...ambient], options.getCompilerOptions(app.logger), options.getProjectReferences());
  const project = await app.convert();
  if (!project?.children?.length || app.logger.hasErrors() ||
      (entryPoints.length > 1 && project.children.length < entryPoints.length)) {
    throw new Error('Incomplete TypeDoc project: ' + name);
  }
  await app.generateDocs(project, resolve(site, 'static', output));
  const index = readFileSync(resolve(site, 'static', output, 'index.html'), 'utf8');
  if (app.logger.hasErrors() || !index.includes('<title>' + (name === 'memeloop' ? 'MemeLoop' : name) + ' ')) {
    throw new Error('TypeDoc failed: ' + name);
  }
}
