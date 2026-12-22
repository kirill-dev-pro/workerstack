import viteReact from '@vitejs/plugin-react'
import { defineConfig } from 'vite'
import { workerstack } from 'workerstack/vite'

// SSR by default: workerstack() adds TanStack Start and the Cloudflare plugin.
export default defineConfig({ plugins: [workerstack(), viteReact()] })
