import solid from '@solidjs/vite-plugin'
import { defineConfig } from 'vite'
import { workerstack } from 'workerstack/vite'

export default defineConfig({
  // The app runs as a Worker in dev and in the build; see workerstack().
  plugins: [workerstack(), solid()],
})
