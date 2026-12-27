import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { Application } from 'typedoc';

for (const target of [
  { directory: 'memeloop', config: 'tsconfig.build.json', output: 'api' },
  { directory: 'memeloop-tiddlywiki', config: 'tsconfig.json', output: 'wiki-api', files: ['src/index.ts', 'src/node.ts'] },
]) {
  const root = resolve(import.meta.dirname, '../packages', target.directory);
  const tsconfig = resolve(root, target.config);
  const files = target.files ?? JSON.parse(await readFile(tsconfig, 'utf8')).files;
  const { name, version } = JSON.parse(await readFile(resolve(root, 'package.json'), 'utf8'));
  const app = await Application.bootstrap({
    name: `${name === 'memeloop' ? 'MemeLoop' : name} ${version}`,
    tsconfig,
    entryPoints: files.filter(file => !file.endsWith('.d.ts')).map(file => resolve(root, file).replaceAll('\\', '/')),
    basePath: resolve(root, 'src'),
    readme: 'none',
    excludePrivate: true,
    excludeInternal: true,
    navigationLinks: { '开发指南': '/memeloop/', 'Developer guide': '/memeloop/en/' },
  });
  const project = await app.convert();
  if (!project?.children?.length || app.logger.hasErrors()) throw new Error(`TypeDoc could not load ${name}`);
  await app.generateDocs(project, resolve(import.meta.dirname, 'static', target.output));
}
