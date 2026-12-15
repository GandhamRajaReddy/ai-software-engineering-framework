'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { FileLock } = require('../engine/persistence/persistence-adapter');

function workspace(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'asef-lock-read-contention-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  return path.join(directory, 'state.lock');
}

function accessError(code) {
  return Object.assign(new Error(code), { code });
}

function createLiveOwner(filename) {
  const owner = { pid: process.pid, token: 'existing-owner', acquiredAt: Date.now() };
  fs.writeFileSync(filename, JSON.stringify(owner));
  return owner;
}

test('transient EPERM while reading an existing lock retries instead of stealing ownership', t => {
  const filename = workspace(t);
  createLiveOwner(filename);
  const originalOpen = fs.openSync;
  let attempts = 0;
  t.mock.method(fs, 'openSync', (file, mode, ...args) => {
    if (file === filename && mode === 'r' && ++attempts === 1) throw accessError('EPERM');
    return originalOpen(file, mode, ...args);
  });
  assert.throws(() => new FileLock(filename, { timeoutMs: 80 }).acquire(), /Timed out waiting for lock/);
  assert.ok(attempts >= 2, 'the transient denial must be retried');
  assert.equal(JSON.parse(fs.readFileSync(filename, 'utf8')).token, 'existing-owner');
});

test('a lock disappearing during a transient unreadable-owner window can be acquired normally', t => {
  const filename = workspace(t);
  createLiveOwner(filename);
  const originalOpen = fs.openSync;
  let denials = 0;
  t.mock.method(fs, 'openSync', (file, mode, ...args) => {
    if (file === filename && mode === 'r' && denials++ === 0) {
      fs.unlinkSync(filename);
      throw accessError('EPERM');
    }
    return originalOpen(file, mode, ...args);
  });
  const lock = new FileLock(filename, { timeoutMs: 250 });
  assert.equal(lock.acquire(), true);
  assert.equal(denials, 1);
  assert.equal(JSON.parse(fs.readFileSync(filename, 'utf8')).pid, process.pid);
  lock.release();
  assert.equal(fs.existsSync(filename), false);
});

test('persistent EPERM on lock metadata fails closed within the existing deadline', t => {
  const filename = workspace(t);
  createLiveOwner(filename);
  const prior = fs.readFileSync(filename, 'utf8');
  const originalOpen = fs.openSync;
  let attempts = 0;
  t.mock.method(fs, 'openSync', (file, mode, ...args) => {
    if (file === filename && mode === 'r') {
      attempts++;
      throw accessError('EPERM');
    }
    return originalOpen(file, mode, ...args);
  });
  assert.throws(() => new FileLock(filename, { timeoutMs: 40 }).acquire(),
    /Cannot inspect lock.*EPERM.*ownership unknown/i);
  assert.ok(attempts >= 1);
  assert.equal(fs.readFileSync(filename, 'utf8'), prior);
});

test('persistent EACCES on lock metadata does not authorize reclaim', t => {
  const filename = workspace(t);
  createLiveOwner(filename);
  const originalOpen = fs.openSync;
  t.mock.method(fs, 'openSync', (file, mode, ...args) => {
    if (file === filename && mode === 'r') throw accessError('EACCES');
    return originalOpen(file, mode, ...args);
  });
  assert.throws(() => new FileLock(filename, { timeoutMs: 40 }).acquire(),
    /Cannot inspect lock.*EACCES.*ownership unknown/i);
  assert.equal(JSON.parse(fs.readFileSync(filename, 'utf8')).token, 'existing-owner');
});

test('publishing EPERM is not suppressed as transient owner-read contention', t => {
  const filename = workspace(t);
  const originalLink = fs.linkSync;
  t.mock.method(fs, 'linkSync', (from, to) => {
    if (to === filename) throw accessError('EPERM');
    return originalLink(from, to);
  });
  assert.throws(() => new FileLock(filename, { timeoutMs: 40 }).acquire(), /EPERM/);
  assert.equal(fs.existsSync(filename), false);
});

test('ordinary live-owner contention retains its previous timeout', t => {
  const filename = workspace(t);
  createLiveOwner(filename);
  assert.throws(() => new FileLock(filename, { timeoutMs: 40 }).acquire(), /Timed out waiting for lock/);
  assert.equal(JSON.parse(fs.readFileSync(filename, 'utf8')).token, 'existing-owner');
});
