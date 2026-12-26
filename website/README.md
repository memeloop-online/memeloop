# MemeLoop documentation

From the repository root, install the workspace dependencies with `pnpm install --frozen-lockfile`.
Then run `npm ci --prefix website` and `npm start --prefix website`.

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
