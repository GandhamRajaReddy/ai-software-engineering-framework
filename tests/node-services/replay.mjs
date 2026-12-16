import assert from 'node:assert/strict';
import { randomBytes, createHmac, createHash, pbkdf2Sync } from 'node:crypto';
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

// Send a SCRAM verifier rather than a password in CREATE ROLE text.
// Disposable passwords are generated exclusively from hexadecimal characters.
function scram(password) {
  const salt = randomBytes(16);
  const key = pbkdf2Sync(password, salt, 4096, 32, 'sha256');
  const derive = label => createHmac('sha256', key).update(label).digest();
  const stored = createHash('sha256').update(derive('Client Key')).digest('base64');
  return 'SCRAM-SHA-256$4096:' + salt.toString('base64') + '$' + stored + ':' + derive('Server Key').toString('base64');
}

async function postgres(port) {
  const client = (user, password) => new pg.Client({ host: '127.0.0.1', port, database: 'asef_test',
    user, password, connectionTimeoutMillis: 5000 });
  const admin = client('postgres', readFileSync(process.env.PG_SECRET, 'utf8').trim());
  const writer = issue(), reader = issue();
  try {
    await admin.connect();
    await admin.query('CREATE TABLE cart (owner text PRIMARY KEY, quantity integer NOT NULL)');
    await admin.query("INSERT INTO cart VALUES ('buyer', 0), ('other', 91)");
    await admin.query("CREATE ROLE cart_app LOGIN PASSWORD '" + scram(writer) + "'");
    await admin.query("CREATE ROLE cart_reader LOGIN PASSWORD '" + scram(reader) + "'");
    await admin.query('GRANT SELECT ON cart TO cart_app, cart_reader');
    await admin.query('GRANT UPDATE(quantity) ON cart TO cart_app');
    await admin.query('ALTER TABLE cart ENABLE ROW LEVEL SECURITY');
    await admin.query("CREATE POLICY own_cart ON cart TO cart_app USING (owner='buyer') WITH CHECK (owner='buyer')");
    await admin.query('CREATE POLICY observe ON cart FOR SELECT TO cart_reader USING (true)');
  } finally { await admin.end(); }

  const db = client('cart_app', writer);
  const observer = client('cart_reader', reader);
  try {
    await db.connect();
    await observer.connect();
    await assert.rejects(observer.query('UPDATE cart SET quantity=0'), { code: '42501' });
    await assert.rejects(db.query('DELETE FROM cart'), { code: '42501' });
    await assert.rejects(db.query("UPDATE cart SET owner='other'"), { code: '42501' });
    assert.equal((await db.query("UPDATE cart SET quantity=0 WHERE owner='other'")).rowCount, 0);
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
  const client = (username, password, authSource = 'asef_test') => new MongoClient(uri, {
    serverSelectionTimeoutMS: 5000, authSource, auth: { username, password } });
  const admin = client('fixture', readFileSync(process.env.MONGO_SECRET, 'utf8').trim(), 'admin');
  const writer = issue(), reader = issue();
  try {
    const database = admin.db('asef_test');
    const seed = database.collection('cart');
    await seed.createIndex({ owner: 1 }, { unique: true });
    await seed.insertMany([{ owner: 'buyer', quantity: 0 }, { owner: 'other', quantity: 91 }]);
    for (const [name, pwd, actions] of [
      ['cart_app', writer, ['find', 'update']], ['cart_reader', reader, ['find']]
    ]) {
      const resource = { db: 'asef_test', collection: 'cart' };
      await database.command({ createRole: name, privileges: [{ resource, actions }], roles: [] });
      await database.command({ createUser: name, pwd, roles: [name] });
    }
  } finally { await admin.close(); }

  const db = client('cart_app', writer);
  const observer = client('cart_reader', reader);
  try {
    const cart = db.db('asef_test').collection('cart');
    const observed = observer.db('asef_test').collection('cart');
    await assert.rejects(observed.updateOne({ owner: 'buyer' }, { $inc: { quantity: 1 } }), { code: 13 });
    await assert.rejects(cart.deleteOne({ owner: 'buyer' }), { code: 13 });
    await assert.rejects(db.db('asef_test').collection('private').findOne({}), { code: 13 });
    return await verify({
      async reset() { await cart.updateOne({ owner: 'buyer' }, { $set: { quantity: 0 } }); },
      async read() {
        const rows = await observed.find().sort({ owner: 1 }).toArray();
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
  console.log(JSON.stringify({ mode, restrictedAccounts: true, ...await (mode === 'mongo' ? mongo : postgres)(port) }));
} finally { await browser.close(); }
