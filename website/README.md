# MemeLoop documentation

From the repository root, install the workspace dependencies with `pnpm install --frozen-lockfile`.
Then run `npm ci --prefix website` and `npm start --prefix website`.

`npm run build --prefix website` builds the Docusaurus site in `website/build/`.
TypeDoc reads the entry points from `packages/memeloop/tsconfig.build.json`, so new
package entry points and their TSDoc comments are picked up on the next build.
Simplified Chinese is the default locale. Keep the English guides under
`i18n/en/docusaurus-plugin-content-docs/current/` in sync with `docs/`.
Add new pages to `sidebars.js` and edit the TypeScript source for API reference text.
Run `node website/examples/embed.mjs` with `memeloop@0.3.29` installed to
check the offline inventory example before updating its screenshot.

Pull requests build a Pages artifact. The `master` workflow publishes it at
https://memeloop-online.github.io/memeloop/ using GitHub Actions as the Pages source.
