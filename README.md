<p align="center">
  <a href="https://github.com/hernsa/ocnano">
    <picture>
      <source srcset=".github/assets/logo-ornate-dark.svg" media="(prefers-color-scheme: dark)">
      <source srcset=".github/assets/logo-ornate-light.svg" media="(prefers-color-scheme: light)">
      <img src=".github/assets/logo-ornate-light.svg" alt="OC Nano logo">
    </picture>
  </a>
</p>
<p align="center">The open source AI coding agent.</p>

OC Nano is a fork of [OpenCode](https://github.com/anomalyco/opencode) focused on reducing memory use. It uses a Rust native addon for selected operations, with a fallback when the addon is unavailable. Memory savings depend on the workload and platform; the addon does not replace the whole backend.
<p align="center">
  <a href="https://opencode.ai/discord"><img alt="Discord" src="https://img.shields.io/discord/1391832426048651334?style=flat-square&label=discord" /></a>
  <a href="https://github.com/hernsa/ocnano/actions/workflows/release-ocnano-desktop.yml"><img alt="Desktop release status" src="https://img.shields.io/github/actions/workflow/status/hernsa/ocnano/release-ocnano-desktop.yml?style=flat-square" /></a>
</p>

<p align="center">
  <a href="README.md">English</a> |
  <a href="README.zh.md">简体中文</a> |
  <a href="README.zht.md">繁體中文</a> |
  <a href="README.ko.md">한국어</a> |
  <a href="README.de.md">Deutsch</a> |
  <a href="README.es.md">Español</a> |
  <a href="README.fr.md">Français</a> |
  <a href="README.it.md">Italiano</a> |
  <a href="README.da.md">Dansk</a> |
  <a href="README.ja.md">日本語</a> |
  <a href="README.pl.md">Polski</a> |
  <a href="README.ru.md">Русский</a> |
  <a href="README.bs.md">Bosanski</a> |
  <a href="README.ar.md">العربية</a> |
  <a href="README.no.md">Norsk</a> |
  <a href="README.br.md">Português (Brasil)</a> |
  <a href="README.th.md">ไทย</a> |
  <a href="README.tr.md">Türkçe</a> |
  <a href="README.uk.md">Українська</a> |
  <a href="README.bn.md">বাংলা</a> |
  <a href="README.gr.md">Ελληνικά</a> |
  <a href="README.vi.md">Tiếng Việt</a>
</p>

[![OC Nano Terminal UI](services/site/public/v1/docs/assets/lander/screenshot.png)](https://opencode.ai)

---

### Installation

Build the CLI from this checkout using the Bun version in `package.json`. On macOS or Linux, install the resulting executable with `./install --binary /path/to/ocnano`.

```bash
bun install --frozen-lockfile
bun run --cwd packages/cli build --single --skip-install
```

The install script places the CLI in `$HOME/.ocnano/bin`.

### Windows Desktop (development builds)

The [OC Nano releases page](https://github.com/hernsa/ocnano/releases) lists Windows x64 development installers. The tagged release workflow publishes the installer, `SHA256SUMS`, and `SOURCE_COMMIT`. Verify the workflow attestation before running a download. The Windows installers are unsigned by Authenticode.

```powershell
$tag = '<release tag>'
gh attestation verify .\ocnano-desktop-win-x64.exe --repo hernsa/ocnano --signer-workflow hernsa/ocnano/.github/workflows/release-ocnano-desktop.yml --source-ref "refs/tags/$tag"
```

Release maintainers should restrict creation, movement, and deletion of `ocnano-desktop-dev-*` tags and enable GitHub release immutability. The workflow verifies that the tag still identifies the built commit and that the commit is on the default branch.

To add Authenticode for stable releases, use a separate Windows signing job in a protected GitHub environment. Give its Microsoft Entra OIDC identity the Artifact Signing Certificate Profile Signer role for the fork's public-trust certificate profile. Have it verify the built bytes, sign and timestamp the app and CLI executables before packing, then sign and timestamp the installer. Verify the resulting signature and publish checksums and provenance for the final signed bytes. The development workflow can continue without signing credentials. [Microsoft signing setup](https://learn.microsoft.com/en-us/azure/artifact-signing/how-to-signing-integrations) · [GitHub Actions OIDC setup](https://github.com/Azure/artifact-signing-action/blob/main/docs/OIDC.md)

### OC Nano Native Addon (`oc-nano`)

OC Nano can use the [Rust native addon](https://github.com/hernsa/oc-nano) to reuse generated Code Mode tool schemas. The loader falls back when the addon is unavailable. Session history, attachment admission, and live MCP connections are managed by the core runtime. Files selected for a prompt are read afresh, and the SQLite page-cache target is 8 MiB per connection.

### Windows memory behavior

New Windows desktop background services disable the Bun JIT by default to reduce backend memory. This can make CPU-heavy work slower. Set `BUN_JSC_useJIT=true` in the desktop's environment before launching it to keep JIT enabled. An already-running compatible service retains its existing settings until restarted. The desktop's default is removed from the environment passed to coding tools.

In one 20-turn Windows test with a local deterministic model, settled backend private memory was 327 MiB with this setting, compared with 482 MiB for the previous OC Nano build and 583 MiB for OpenCode 2.4.2. The OC Nano workload took about 21% longer with JIT disabled. These single-run results are not a guarantee for other workloads or whole-app memory use.

### Agents

OC Nano includes two built-in agents you can switch between with the `Tab` key.

- **build** - Default, full-access agent for development work
- **plan** - Read-only agent for analysis and code exploration
  - Denies file edits by default
  - Asks permission before running bash commands
  - Ideal for exploring unfamiliar codebases or planning changes

Also included is a **general** subagent for complex searches and multistep tasks.
This is used internally and can be invoked using `@general` in messages.

Learn more about [agents](https://opencode.ai/docs/agents).

### Documentation

For more info on how to configure OC Nano, [**head over to our docs**](https://opencode.ai/docs).

### Contributing

If you're interested in contributing to OC Nano, please read our [contributing docs](./CONTRIBUTING.md) before submitting a pull request.

### Building on OC Nano

If you are working on a project that's related to OC Nano and is using "ocnano" as part of its name, for example "ocnano-dashboard" or "ocnano-mobile", please add a note to your README to clarify that it is not built by the OC Nano team and is not affiliated with us in any way.

---

**Join our community** [Discord](https://discord.gg/ocnano) | [X.com](https://x.com/ocnano)
