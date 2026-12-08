import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

export default defineConfig({
  plugins: [react()],
  root: '/Users/alan/Workspaces/.worktrees/ims/t3-3ea7c0d2-4e00931ce079d46c/repos/ims-local',
  server: { port: 5199, strictPort: true },
  resolve: {
    alias: {
      '@renderer': '/Users/alan/Workspaces/.worktrees/ims/t3-3ea7c0d2-4e00931ce079d46c/repos/ims-local/src/renderer/src'
    }
  }
})
