import react from '@vitejs/plugin-react';
import { defineConfig, loadEnv } from 'vite';
import { createRoomRelay } from './server/rooms.ts';

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), 'MJ_');
  const host = env.MJ_HOST || 'localhost';
  const port = Number(env.MJ_PORT || '4173');
  const base = env.MJ_BASE_PATH || '/';

  return {
    plugins: [react(), {
      name: 'mahjong-room-relay',
      configureServer({ httpServer, middlewares }) {
        if (!httpServer) return;
        const relay = createRoomRelay(httpServer, base);
        middlewares.use((request, response, next) => {
          if (!relay(request, response)) next();
        });
      },
      configurePreviewServer({ httpServer, middlewares }) {
        const relay = createRoomRelay(httpServer, base);
        middlewares.use((request, response, next) => {
          if (!relay(request, response)) next();
        });
      },
    }],
    base,
    server: {
      host: env.MJ_BIND_HOST || host,
      port,
      strictPort: true,
      allowedHosts: [host],
    },
    preview: { host, port, strictPort: true },
  };
});
