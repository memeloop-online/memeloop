import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { Application } from 'typedoc';

const root = resolve(import.meta.dirname, '../packages/memeloop');
const tsconfig = resolve(root, 'tsconfig.build.json');
const { files } = JSON.parse(await readFile(tsconfig, 'utf8'));
const { version } = JSON.parse(await readFile(resolve(root, 'package.json'), 'utf8'));
const app = await Application.bootstrap({
  name: `MemeLoop ${version}`,
  tsconfig,
  entryPoints: files.filter(file => !file.endsWith('.d.ts')).map(file => resolve(root, file).replaceAll('\\', '/')),
  basePath: resolve(root, 'src'),
  readme: 'none',
  excludePrivate: true,
  excludeInternal: true,
  navigationLinks: { '开发指南': '/memeloop/', 'Developer guide': '/memeloop/en/' },
});
const project = await app.convert();
if (!project?.children?.length || app.logger.hasErrors()) throw new Error('TypeDoc could not load the MemeLoop TypeScript project');
await app.generateDocs(project, resolve(import.meta.dirname, 'static/api'));
