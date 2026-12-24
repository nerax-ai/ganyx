# Dependencies and public distribution

This is a public source preview, not an npm publication. A successful standalone installation does not establish redistribution rights. This document records a technical review; it is neither legal advice nor authorization from the rights holders.

## Sources for standalone installation

`package-lock.json` pins external npm dependencies and their integrity values. Fourteen internal framework packages are provided in `apps/server/vendor/*.tgz`; installation requires no developer-local paths, private Git credentials, or Jev account. `provenance.json` records each package's version, actual source commit, dependency rewrites, and SHA256. These are unreleased task snapshots and do not mean upstream 0.2.0 has been publicly released.

`apps/server/pack-frameworks.mjs` is a maintenance tool that takes explicit source directories, not an installation step. It replaces workspace dependencies with version dependencies, pins security updates, and packages Node-compatible providers. Normal `npm ci` does not run it or require the source repositories. After source or dependency changes, regenerate the archives, lockfile, and evidence; do not overwrite snapshots while continuing to claim their old digests. `distribution.test.ts` verifies archive digests and lockfile integrity.

### Private Synax documentation build

The SDK, Core and Server archives at 0.2.1 are private Ganyx builds, not an upstream
release. Their runtime comes from the 0.2.0 source in `sourceCommit`. The packaging
step uses the English package guides at `readmeCommit` and resolves the three
workspace dependencies against the private versions. No runtime source changes are
required. Never publish these archives under the upstream package names.

The recorded commits belong to the original repositories. If a new history
does not contain them, verify and restore the archived Git bundles for Nerax,
Cortx, Synax and synax-plugins in separate directories. Use those restored
repositories for maintenance only. Do not substitute a new branch tip for an
original source or documentation commit.

To reproduce, build clean checkouts at the source commits in `provenance.json`.
Make sure the Synax checkout also contains the pinned documentation commit. In a
fresh staging copy of Ganyx with dependencies installed, run:

```sh
export GANYX_SYNAX_README_COMMIT=3182869b64f94e7e0711b7e1186e03a1eebbe24e
node apps/server/pack-frameworks.mjs /path/to/frameworks /path/to/synax-plugins
```

The script stages all packages. For a documentation-only refresh, compare all
three `dist` trees and licenses with the previous archives, then take only those
three archives and their matching provenance rows. Keep unrelated packages pinned.
Update file references and lock integrity together, remove superseded archives, and
verify the result with a clean `npm ci` and the distribution tests.

## Public source snapshot

Original Ganyx code and Nerax AI framework code are provided under MIT. The package archives are installation inputs, not standalone registry releases. For the eight previously unlicensed framework and provider archives the distribution step adds the MIT license, manifest license field, and the Undici notice where applicable. The original archive digest remains in originalArchiveSha256. Executable payloads have not been changed. Reapply these packaging changes after rebuilding any historical sources.

See [third-party notices](../THIRD_PARTY.md). Optional engines, external services, containers and deployment credentials are not bundled. A successful local build does not establish service certification or production readiness.
