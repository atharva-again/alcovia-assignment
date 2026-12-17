import { serve } from '@hono/node-server';
import { createApp } from './app.ts';

const app = createApp(process.env.ACTION_LOG_PATH);
serve(
  { fetch: app.fetch, hostname: process.env.HOST ?? '127.0.0.1', port: Number(process.env.PORT ?? 3000) },
  ({ port }) => console.log(`Listening on port ${port}`),
);
