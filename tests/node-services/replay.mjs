import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { chromium } from 'playwright';
import pg from 'pg';
import { MongoClient } from 'mongodb';
import { serve } from './build/server.js';
import probe from '../../engine/qualification/cart-runtime.js';

const issue = () => randomBytes(32).toString('hex');
const bundle = readFileSync('build/cart.js');
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH });
async function verify(store) {
  let token = issue();
  const read = () => store.read();
  let web = await serve({ quantity: async increment => Number(increment) }, token);
  try {
    const restart = async () => {
      await web.close();
      token = issue();
      web = await serve(store, token);
      return { origin: web.origin, token };
    };
    const run = () => probe.checkCart({ browser, origin: web.origin, read, token, restart, bundle });
    await assert.rejects(run, /durability mismatch/);
    await restart();
    const stale = token;
    await assert.rejects(() => probe.checkCart({ browser, origin: web.origin, read, token, bundle,
      restart: async () => ({ origin: web.origin, token: stale }) }), /session was reused/);
    await store.reset();
    return await run();
  } finally { await web.close(); }
}

async function postgres(port) {
  const options = { host: '127.0.0.1', port, database: 'asef_test', user: 'postgres',
    password: readFileSync(process.env.PG_SECRET, 'utf8').trim(), connectionTimeoutMillis: 5000 };
  const db = new pg.Client(options);
  const observer = new pg.Client(options);
  try {
    await db.connect();
    await observer.connect();
    await db.query('CREATE TABLE cart (owner text PRIMARY KEY, quantity integer NOT NULL)');
    await db.query("INSERT INTO cart VALUES ('buyer', 0), ('other', 91)");
    await observer.query('SET default_transaction_read_only = on');
    return await verify({
      async reset() { await db.query("UPDATE cart SET quantity=0 WHERE owner='buyer'"); },
      async read() { return (await observer.query('SELECT quantity FROM cart ORDER BY owner')).rows.map(r => r.quantity); },
      async quantity(add) {
        const query = add ? "UPDATE cart SET quantity=quantity+1 WHERE owner='buyer' RETURNING quantity"
          : "SELECT quantity FROM cart WHERE owner='buyer'";
        return (await db.query(query)).rows[0].quantity;
      }
    });
  } finally { await Promise.all([db.end(), observer.end()]); }
}

async function mongo(port) {
  const uri = 'mongodb://127.0.0.1:' + port;
  const options = { serverSelectionTimeoutMS: 5000,
    auth: { username: 'fixture', password: readFileSync(process.env.MONGO_SECRET, 'utf8').trim() } };
  const db = new MongoClient(uri, options);
  const observer = new MongoClient(uri, options);
  try {
    const cart = db.db('asef_test').collection('cart');
    await cart.createIndex({ owner: 1 }, { unique: true });
    await cart.insertMany([{ owner: 'buyer', quantity: 0 }, { owner: 'other', quantity: 91 }]);
    return await verify({
      async reset() { await cart.updateOne({ owner: 'buyer' }, { $set: { quantity: 0 } }); },
      async read() {
        const rows = await observer.db('asef_test').collection('cart').find().sort({ owner: 1 }).toArray();
        return rows.map(r => r.quantity);
      },
      async quantity(add) {
        const owner = { owner: 'buyer' };
        return (add ? await cart.findOneAndUpdate(owner, { $inc: { quantity: 1 } }, { returnDocument: 'after' })
          : await cart.findOne(owner)).quantity;
      }
    });
  } finally { await Promise.all([db.close(), observer.close()]); }
}

try {
  const mode = process.argv[2];
  const port = Number(process.argv[3]);
  assert.ok(['mongo', 'postgres'].includes(mode) && Number.isInteger(port) && port > 0 && port < 65536);
  console.log(JSON.stringify({ mode, ...await (mode === 'mongo' ? mongo : postgres)(port) }));
} finally { await browser.close(); }
