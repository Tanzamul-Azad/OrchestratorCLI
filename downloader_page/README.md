# Orchestrator installation site

The download page is static HTML, CSS and an optional script that expands the checksum instructions. The hero uses the artwork in [public](public/) and three SVG light paths. The development demo at `/demo` is excluded from production.

## Build

Run `npm ci` and `npm run build` here. Publish the contents of `dist` to Cloudflare Pages and GitHub Pages, including the font license. Keep `_headers` and `_redirects` in the Cloudflare upload. Both getorchestrator.tech and www.getorchestrator.tech serve the same Pages project. The public button uses the Windows installer attached to the corresponding prerelease in Tanzamul-Azad/OrchestratorCLI.

The [Windows staging script](../desktop/scripts/windows-beta.cjs) uses `--mode windows-beta` for a local directory with a sibling downloads folder. Keep installers on GitHub Releases. Never publish a development directory, CLI settings or chat data.

Before publishing another version, update the tag, file name, download size and digest in the site, README and release notes. Verify the final public download against the original installer.
