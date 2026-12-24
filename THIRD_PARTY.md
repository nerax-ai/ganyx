# Third-party notices

The root MIT license applies to original project code. Existing copyright notices, package licenses and third-party terms remain in effect.

## Included archives

The 14 framework packages in apps/server/vendor are installation inputs. Each contains its own LICENSE. The private Synax documentation builds retain their original license and source information. Do not publish the packages to npm. See [distribution notes](docs/distribution.md) and [archive provenance](apps/server/vendor/provenance.json).

Three provider builds include Undici 7.29.0 (MIT, Matteo Collina and Undici contributors). Its [license](third-party/undici-MIT.txt) is also included inside those archives.

Lightning CSS and its platform packages are MPL-2.0 build dependencies fetched by npm. Their source is not included in this repository.

## Dependencies installed separately

The following are license identifiers and examples from the lockfile or local build installation, including development tools. They are not a complete inventory of optional platforms, remote services or separately produced binaries. Check upstream license and notice files for the versions you redistribute.

| Declared license | Examples |
| --- | --- |
| (MIT OR CC0-1.0) | type-fest |
| Apache-2.0 | @playwright/cli, detect-libc, playwright, playwright-core |
| BSD-2-Clause | json-schema-typed |
| BSD-3-Clause | fast-uri, fzf, qs, source-map-js |
| BlueOak-1.0.0 | lru-cache |
| CC0-1.0 | mdn-data |
| ISC | @ungap/structured-clone, inherits, isexe, minimatch |
| MIT | @antfu/install-pkg, @asteasolutions/zod-to-openapi, @babel/code-frame, @babel/helper-validator-identifier |
| MPL-2.0 | lightningcss, lightningcss-android-arm64, lightningcss-darwin-arm64, lightningcss-darwin-x64 |
| Python-2.0 | argparse |
