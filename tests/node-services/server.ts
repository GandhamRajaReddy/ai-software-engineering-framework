import express from 'express';
import { resolve } from 'node:path';
import { once } from 'node:events';

export interface Store {
  quantity(increment: boolean): Promise<number>;
}

export async function serve(store: Store, token: string) {
  const app = express();
  app.disable('x-powered-by');
  app.use(express.json());
  app.get('/', (_, res) => { res.type('html').send('<main></main><script src="/cart.js"></script>'); });
  app.get('/cart.js', (_, res) => { res.sendFile(resolve('build/cart.js')); });
  app.all('/api/cart', async (req, res) => {
    if (req.headers.cookie !== 'session=' + token) return res.sendStatus(401);
    if (req.body?.owner !== undefined && req.body.owner !== 'buyer') return res.sendStatus(403);
    if (!['GET', 'POST'].includes(req.method)) return res.sendStatus(405);
    return res.json({ quantity: await store.quantity(req.method === 'POST') });
  });
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw Error('missing listener');
  return { origin: 'http://127.0.0.1:' + address.port,
    async close() { server.close(); await once(server, 'close'); } };
}
