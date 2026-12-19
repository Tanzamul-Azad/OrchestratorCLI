import { defineConfig } from 'vite'
import path from 'path'
import tailwindcss from '@tailwindcss/vite'
import react from '@vitejs/plugin-react'


function figmaAssetResolver() {
  return {
    name: 'figma-asset-resolver',
    resolveId(id) {
      if (id.startsWith('figma:asset/')) {
        const filename = id.replace('figma:asset/', '')
        return path.resolve(__dirname, 'src/assets', filename)
      }
    },
  }
}

export default defineConfig(({ mode }) => ({
  base: './',
  plugins: [
    {
      name: 'windows-download',
      transformIndexHtml(html) {
        // Keep the public page on the last published installer during candidate builds.
        const local = mode === 'windows-beta'
        const project = 'https://github.com/Tanzamul-Azad/OrchestratorCLI'
        const version = local ? process.env.BETA_VERSION : '1.0.0-rc.3'
        const hash = local ? process.env.BETA_SHA256 : '6fb79345411bd3bbc054d35c27e82291e7bb6f26d54d46adb0b8697a68065c64'
        const bytes = local ? Number(process.env.BETA_BYTES) : 169592338
        if (!version || !/^\d+\.\d+\.\d+-(beta|rc)\.\d+$/.test(version) ||
            !hash || !/^[0-9a-f]{64}$/.test(hash) || !Number.isSafeInteger(bytes) || bytes <= 0) {
          throw new Error('Invalid installer version, SHA-256 or size')
        }
        const base = local ? './downloads' : project + '/releases/download/v' + version
        const notes = local ? './downloads/README.txt' : project + '/releases/tag/v' + version
        return html.split('DOWNLOAD_ROOT').join(base)
          .split('INSTALLER_VERSION').join(version).replace('RELEASE_NOTES_URL', notes)
          .replace('INSTALLER_DIGEST', hash).replace('INSTALLER_SIZE', (bytes / 1e6).toFixed(1))
      },
    },
    figmaAssetResolver(),
    // The React and Tailwind plugins are both required for Make, even if
    // Tailwind is not being actively used – do not remove them
    react(),
    tailwindcss(),
  ],
  resolve: {
    alias: {
      // Alias @ to the src directory
      '@': path.resolve(__dirname, './src'),
    },
  },

  // File types to support raw imports. Never add .css, .tsx, or .ts files to this.
  assetsInclude: ['**/*.svg', '**/*.csv'],
}))
