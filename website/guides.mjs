import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve, posix } from 'node:path';
import { packages, repo, site } from './packages.mjs';

// Only reviewed guides are published. Design records remain linked as history.
const topics = [
  ['README', '文档地图', 'Documentation map'],
  ['ARCHITECTURE', '包与职责边界', 'Package boundaries'],
  ['HOST_INTEGRATION', '宿主集成', 'Host integration'],
  ['WORKFLOWS', '角色与工作流', 'Personas and workflows'],
  ['AGENTS', '代理定义与委派', 'Agent profiles and delegation'],
  ['PLUGINS', '插件', 'Plugins'],
  ['HOOKS', '生命周期钩子', 'Lifecycle hooks'],
  ['CATEGORIES', '分类与路由规划', 'Category roadmap'],
  ['SKILLS', '复用指令', 'Reusing instructions'],
];
const source = file => repo + '/blob/master/' + file;
const link = (label, url) => '[' + label + '](' + url + ')';
const slug = id => id === 'README' ? 'map' : id.toLowerCase().replaceAll('_', '-');

// Keep links between guides local; repository files live on GitHub.
function rewrite(text) {
  return text.replace(/^\x60{3}[^]*?^\x60{3}[^\n]*|\]\(([^)\s]+)\)/gm, (match, href) => {
    if (!href || /^(?:[a-z]+:|#|\/)/i.test(href)) return match;
    const [file, anchor] = href.split('#');
    const path = posix.join('docs', file);
    if (path.startsWith('../') || !existsSync(resolve(site, '..', path))) throw new Error('Broken guide link: ' + href);
    const topic = topics.find(([id]) => path === 'docs/' + id + '.md');
    const target = topic ? './' + slug(topic[0]) + '.md' : source(path);
    return '](' + target + (anchor ? '#' + anchor : '') + ')';
  });
}

for (const en of [false, true]) {
  const t = (zh, english) => en ? english : zh;
  const base = resolve(site, en ? 'i18n/en/docusaurus-plugin-content-docs/current' : 'docs');
  const dir = resolve(base, 'developer');
  mkdirSync(dir, { recursive: true });
  const index = [
    '---', 'slug: /developer', 'sidebar_position: 1', '---', '',
    '# ' + t('开发指南', 'Developer guides'), '',
    t('从包的职责开始，按需查阅宿主、工作流和扩展机制。正文保留仓库原文。',
      'Start with package boundaries, then explore hosts, workflows and extensions. Guides retain their source language.'), '',
  ];
  for (const [i, [id, zh, english]] of topics.entries()) {
    const file = 'docs/' + id + '.md';
    const label = t(zh, english);
    const page = slug(id) + '.md';
    index.push('- ' + link(label, './' + page));
    const body = rewrite(readFileSync(resolve(site, '..', file), 'utf8'));
    writeFileSync(resolve(dir, page), [
      '---', 'sidebar_position: ' + (i + 2), 'sidebar_label: ' + label, '---', '',
      body.trimEnd(), '', link(t('查看原文', 'View source'), source(file)), '',
    ].join('\n'));
  }
  index.push('', '## ' + t('设计记录（非当前规范）', 'Design history (not current specifications)'), '',
    '- ' + link(t('代理编排', 'Agent orchestration'), source('docs/AGENT_ORCHESTRATION_PLAN.md')),
    '- ' + link(t('设备网络', 'Device networking'), source('docs/LIBP2P_NETWORK_PLAN.md')), '',
    link(t('全部源码文档', 'All source documents'), repo + '/tree/master/docs') + ' · ' +
    link(t('包与 API', 'Packages and APIs'), '../reference.md'), '');
  writeFileSync(resolve(dir, 'overview.md'), index.join('\n'));

  const rows = ['# TypeScript API', '',
    t('选择包查看公开导出。README 介绍安装和用法，源码链接指向主分支。',
      'Choose a package to browse its public exports. READMEs cover setup and usage. Source links point to master.'), '',
    t('| 包 | 用途 | 参考 |', '| Package | Purpose | Reference |'), '| --- | --- | --- |'];
  for (const pkg of packages) {
    const path = 'packages/' + pkg.directory;
    const readme = existsSync(resolve(pkg.root, 'README.md')) ? ' · ' + link('README', source(path + '/README.md')) : '';
    rows.push('| ' + link(pkg.name, 'pathname:///' + pkg.output + '/index.html') + ' | ' + t(pkg.zh, pkg.en) +
      ' | ' + link(t('源码', 'Source'), repo + '/tree/master/' + path + '/src') + readme + ' |');
  }
  rows.push('', link(t('开发指南', 'Developer guides'), './developer/overview.md'), '·',
    link(t('项目说明', 'Project README'), source('README.md')), '·',
    link(t('版本记录', 'Changelog'), source('CHANGELOG.md')), '·',
    link('Rust protocol README', source('packages/memeloop-protocol-rust/README.md')), '');
  writeFileSync(resolve(base, 'reference.md'), rows.join('\n'));
}
