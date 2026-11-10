import { defineConfig } from '@playwright/test'

export const uiOrigin = 'http://127.0.0.1:5194'
export const apiPort = 3194
export const assetDir = 'node_modules/.cache/roundtable-security-dist'
export default defineConfig({
  testDir: './security', workers: 1, reporter: 'list',
  use: {
    baseURL: uiOrigin, viewport: { width: 1440, height: 900 },
    launchOptions: { executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE },
  },
  webServer: {
    command: `pnpm exec vite build --outDir ${assetDir} && pnpm exec vite preview --outDir ${assetDir} --host 127.0.0.1 --port 5194 --strictPort`,
    env: { VITE_API_BASE_URL: 'http://127.0.0.1:' + apiPort }, url: uiOrigin, reuseExistingServer: false,
  },
})
