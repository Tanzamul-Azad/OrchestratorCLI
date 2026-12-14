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
        const base = mode === 'windows-beta' ? './downloads' :
          'https://github.com/Tanzamul-Azad/OrchestratorCLI/releases/download/v0.9.2-beta.8'
        const hash = process.env.BETA_SHA256 || '3392c782e67ea1ce0d4920e0bd3740491ae18b842f1314b6c5e4138aad188cec'
        const bytes = Number(process.env.BETA_BYTES || 169473595)
        if (!/^[0-9a-f]{64}$/.test(hash) || !(bytes > 0)) throw new Error('Missing beta checksum or size')
        return html.split('DOWNLOAD_ROOT').join(base)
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
