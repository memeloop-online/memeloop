/** @type {import('@docusaurus/types').Config} */
export default {
  title: 'MemeLoop',
  url: 'https://memeloop-online.github.io',
  baseUrl: '/memeloop/',
  i18n: { defaultLocale: 'zh-Hans', locales: ['zh-Hans', 'en'] },
  onBrokenLinks: 'throw',
  presets: [['classic', {
    blog: false,
    docs: { routeBasePath: '/', sidebarPath: './sidebars.js' },
  }]],
  themeConfig: {
    navbar: {
      title: 'MemeLoop',
      items: [
        { type: 'docSidebar', sidebarId: 'guide', label: '使用指南' },
        { type: 'doc', docId: 'workflows', label: '工作流' },
        { href: 'pathname:///api/index.html', label: 'TypeScript API' },
        { type: 'localeDropdown', position: 'right' },
        { href: 'https://github.com/memeloop-online/memeloop', label: 'GitHub', position: 'right' },
      ],
    },
  },
};
