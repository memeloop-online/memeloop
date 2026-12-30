# MemeLoop documentation

From the repository root, install dependencies, build the CLI dependencies and start the site:

```sh
pnpm install --frozen-lockfile
pnpm --filter 'memeloop-cli^...' --workspace-concurrency=1 run build
npm ci --prefix website
npm start --prefix website
```

### 发布范围

运行 `npm run build --prefix website` 生成双语站点。Documentation 工作流在匹配路径的 PR 上构建并检查两种语言的入口，只有 master 构建可将 website/build 部署到 GitHub Pages。中文位于 /memeloop/，英文位于 /memeloop/en/。

- developer/：维护 docs/ 原文和 guides.mjs 的公开清单。站点生成两份导航，正文不自动翻译；历史计划链接到 GitHub。修改原文后重启开发服务器。
- reference/：packages.mjs 列出公开包、源码与 README。api.mjs 从 exports 的声明映射到源入口，保留 api/ 和 wiki-api/。新增非标准入口时同步映射和工作流验证。不要编辑或提交生成目录。

单独重新生成开发指南：

```sh
npm run guides --prefix website
```

`npm run build --prefix website` builds the Docusaurus site in `website/build/`.
TypeDoc reads the entry points from `packages/memeloop/tsconfig.build.json`, so new
package entry points and their TSDoc comments are picked up on the next build.

## Where to edit

Use [the topic map](../docs/README.md) before adding a page. The Simplified
Chinese guide in `website/docs/` is the source for user instructions. Mirror
each page under `website/i18n/en/docusaurus-plugin-content-docs/current/`
with the same filename, links and examples. Keep version-dependent behavior
explicit. Use relative `.md` links between pages so Docusaurus selects the locale.

Add page IDs to `sidebars.js`; translate new navbar labels in
`i18n/en/docusaurus-theme-classic/navbar.json`. Use TypeScript comments for
API signatures. Run [embed.mjs](examples/embed.mjs) against the SDK from the
same revision, following the [embedding guide](docs/embed.md), before replacing
its screenshot. The demo's host disables script discovery to test native calls.

Pull requests build a Pages artifact. The `master` workflow publishes it at
https://memeloop-online.github.io/memeloop/ using GitHub Actions as the Pages source.
