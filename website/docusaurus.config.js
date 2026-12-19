/** @type {import('@docusaurus/types').Config} */
export default {
  title: 'MemeLoop',
  url: 'https://memeloop-online.github.io',
  baseUrl: '/memeloop/',
  i18n: { defaultLocale: 'zh-Hans', locales: ['zh-Hans'] },
  onBrokenLinks: 'throw',
  presets: [['classic', {
    blog: false,
    docs: { routeBasePath: '/', sidebarPath: false },
  }]],
  themeConfig: {
    navbar: {
      title: 'MemeLoop',
      items: [
        { to: '/', label: '开发指南' },
        { href: 'pathname:///api/index.html', label: 'TypeScript API' },
        { href: 'https://github.com/memeloop-online/memeloop', label: 'GitHub', position: 'right' },
      ],
    },
  },
};
