import { cp, mkdir, rm } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { detectHost } from 'vite-hub'

// Local builds and CI run on Node with SQLite. A Cloudflare build (Workers Builds sets WORKERS_CI, `vitehub deploy
// --host cloudflare` sets VITEHUB_HOST) targets D1 and KV, and `pnpm run deploy` applies D1 migrations and uploads the
// Worker.
const host = detectHost() ?? 'node'

const root = new URL('./', import.meta.url)
const repo = new URL('../', root)
const generated = new URL('.generated/public/', root)

// The brand files, from where the README shows them, so the site and the README can't drift apart.
const brand = ['logo.svg', 'favicon.svg']

export default defineNuxtConfig({
  modules: [
    'vite-hub/nuxt',
    'vite-hub/docs/nuxt',
    'vite-doctor/nuxt',
    async (_, nuxt) => {
      await rm(generated, { recursive: true, force: true })
      await mkdir(generated, { recursive: true })
      for (const file of brand)
        await cp(new URL(`.github/assets/${file}`, repo), new URL(file, generated))
      nuxt.options.nitro.publicAssets ??= []
      nuxt.options.nitro.publicAssets.push({ dir: fileURLToPath(generated), maxAge: 60 * 60 * 24 })
    },
  ],
  app: {
    head: {
      link: [{ rel: 'icon', href: '/favicon.svg', type: 'image/svg+xml' }],
    },
  },
  docs: {
    site: {
      name: 'whatfrees',
      url: 'https://whatfrees.wordswithagents.com',
      description: 'Tells a coding agent what deleting each thing on the disk really frees, whether it is safe, and the command to run. It deletes nothing.',
      logo: { light: '/logo.svg' },
    },
    // The header links beside the logo. ViteHub Docs names the first one "Docs" and the rest by their labels.
    start: {
      section: 'guide',
      links: [
        { label: 'Guide', to: '/guide' },
        { label: 'Report', to: '/reference/report' },
        { label: 'API', to: '/reference/api' },
      ],
    },
    github: { repo: 'words-with-agents/whatfrees', dir: 'docs/content' },
    socials: [
      { label: 'whatfrees on npmx', icon: 'i-lucide-package', to: 'https://npmx.dev/package/whatfrees' },
      { label: '@_onmax on X', icon: 'i-simple-icons-x', to: 'https://x.com/_onmax' },
    ],
    seoAudit: 'error',
    // The install tabs' order and logos.
    parser: 'parser.ts',
  },
  vitehub: {
    name: 'whatfrees-docs',
    database: host === 'cloudflare'
      ? { driver: 'cloudflare', databaseName: 'whatfrees-docs', databaseId: 'c7996617-36de-46c0-b27e-4bf928325f2e', migrateOnDeploy: true }
      : true,
    kv: host === 'cloudflare'
      ? { driver: 'cloudflare', namespaceName: 'whatfrees-docs', namespaceId: '06e5cc6297b84fecb152cf465e516786' }
      : true,
    console: true,
  },
  nitro: {
    cloudflare: {
      wrangler: {
        routes: [
          { pattern: 'whatfrees.wordswithagents.com', custom_domain: true },
          { pattern: 'whatfrees.loadsheet.dev', custom_domain: true },
        ],
        workers_dev: false,
        // The public key of the ViteHub Console link, so the Console's signed requests verify: app a40d99c4 is
        // whatfrees.loadsheet.dev.
        vars: {
          VITEHUB_CONSOLE_KEY_CONSOLE_A40D99C4: '_0KtwJY8TMDv5TIwsIgI_DbreTiBBOgUFBFwHiWfUN0',
        },
      },
    },
  },
  fonts: {
    // The ViteHub theme names Geist only in --font-sans and --font-mono, which @nuxt/fonts 1.x doesn't scan.
    families: ['Geist', 'Geist Mono'].map(name => ({
      name,
      provider: 'google',
      weights: ['400 700'],
      styles: ['normal'],
      subsets: ['latin', 'latin-ext'],
      global: true,
    })),
  },
  compatibilityDate: '2026-11-01',
})
