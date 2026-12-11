import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { webcrypto } from 'node:crypto';

const encoder = new TextEncoder();
const secret = 'test-only-jwt-secret-with-more-than-32-characters';
const ownerEmail = 'owner@example.test';
const ownerPassword = 'test-only-owner-password-12';

function base64Url(bytesOrText) {
  const bytes = typeof bytesOrText === 'string' ? encoder.encode(bytesOrText) : bytesOrText;
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

async function makeToken(payload) {
  const header = base64Url(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const body = base64Url(JSON.stringify({ ...payload, iat: Math.floor(Date.now() / 1000), exp: Math.floor(Date.now() / 1000) + 600 }));
  const message = `${header}.${body}`;
  const key = await webcrypto.subtle.importKey('raw', encoder.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const signature = await webcrypto.subtle.sign('HMAC', key, encoder.encode(message));
  return `${message}.${base64Url(new Uint8Array(signature))}`;
}

test('owner lock persists, blocks other accounts, and cannot be bypassed with role headers', async () => {
  const savedFetch = globalThis.fetch;
  const users = [
    { id: 'owner', username: 'owner', email: ownerEmail, password: ownerPassword, role: 'ADMIN' },
    { id: 'operator', username: 'operator', email: 'operator@example.test', password: 'operator-password-12', role: 'SENDER' },
  ];
  globalThis.fetch = async (input) => String(input).includes('/data/provisioned_users.json')
    ? new Response(JSON.stringify(users), { status: 200, headers: { 'Content-Type': 'application/json' } })
    : new Response(null, { status: 204 });

  const bucketValues = new Map();
  const bucket = {
    async get(key) {
      const value = bucketValues.get(key);
      if (value === undefined) return null;
      return {
        async text() { return value; },
        async arrayBuffer() { return encoder.encode(value).buffer; },
        httpMetadata: { contentType: 'application/json' },
      };
    },
    async put(key, value) { bucketValues.set(key, String(value)); },
  };
  const env = {
    JWT_SECRET: secret,
    SYSTEM_OWNER_EMAIL: ownerEmail,
    SILICONLABS: bucket,
    ASSETS: { async fetch() { return new Response('not found', { status: 404 }); } },
  };
  const context = { waitUntil(promise) { void promise.catch(() => {}); } };

  try {
    const source = await readFile(new URL('../cloudflare-pages/_worker.js', import.meta.url), 'utf8');
    const { default: worker } = await import(`data:text/javascript;base64,${Buffer.from(source).toString('base64')}`);
    const ownerToken = await makeToken({ sub: 'owner', username: 'owner', email: ownerEmail, role: 'SUPER_ADMIN' });
    const adminToken = await makeToken({ sub: 'admin', username: 'admin', email: 'admin@example.test', role: 'ADMIN' });

    const ownerHeaders = { Authorization: `Bearer ${ownerToken}`, 'Content-Type': 'application/json' };
    const adminHeaders = { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' };

    let response = await worker.fetch(new Request('https://student-bridge.pages.dev/api/system/status'), env, context);
    assert.equal(response.status, 200);
    assert.equal((await response.json()).locked, false);

    response = await worker.fetch(new Request('https://student-bridge.pages.dev/api/system/lock', {
      method: 'POST', headers: adminHeaders, body: JSON.stringify({ locked: true }),
    }), env, context);
    assert.equal(response.status, 403, 'a different admin cannot operate the global lock');

    response = await worker.fetch(new Request('https://student-bridge.pages.dev/api/system/lock', {
      method: 'POST', headers: ownerHeaders, body: JSON.stringify({ locked: true, reason: 'maintenance' }),
    }), env, context);
    assert.equal(response.status, 200);
    assert.equal((await response.json()).locked, true);
    assert.equal(JSON.parse(bucketValues.get('settings/system-lock.json')).locked, true, 'lock state is durable in R2');

    response = await worker.fetch(new Request('https://student-bridge.pages.dev/api/system/status', {
      headers: { 'X-Station-Role': 'SUPER_ADMIN' },
    }), env, context);
    assert.equal((await response.json()).ownerAccess, false, 'a role header does not grant owner access');

    response = await worker.fetch(new Request('https://student-bridge.pages.dev/api/lock-probe', {
      headers: { 'X-Station-Role': 'SUPER_ADMIN' },
    }), env, context);
    assert.equal(response.status, 423, 'a role header cannot bypass the server lock');

    response = await worker.fetch(new Request('https://student-bridge.pages.dev/api/auth/login', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'operator@example.test', password: 'operator-password-12' }),
    }), env, context);
    assert.equal(response.status, 423, 'other accounts cannot sign in while locked');

    response = await worker.fetch(new Request('https://student-bridge.pages.dev/api/auth/login', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: ownerEmail, password: ownerPassword }),
    }), env, context);
    assert.equal(response.status, 200, `the owner can still sign in to unlock: ${await response.clone().text()}`);
    const ownerLogin = await response.json();
    assert.equal(ownerLogin.user.role, 'SUPER_ADMIN');

    response = await worker.fetch(new Request('https://student-bridge.pages.dev/api/users', {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Station-Role': 'ADMIN' },
      body: JSON.stringify({ email: 'attacker@example.test', username: 'attacker', role: 'ADMIN', password: 'attacker-password-12' }),
    }), env, context);
    assert.equal(response.status, 423, 'the locked gate precedes all protected API routes');

    response = await worker.fetch(new Request('https://student-bridge.pages.dev/api/system/lock', {
      method: 'POST', headers: ownerHeaders, body: JSON.stringify({ locked: false }),
    }), env, context);
    assert.equal(response.status, 200);
    assert.equal((await response.json()).locked, false);

    response = await worker.fetch(new Request('https://student-bridge.pages.dev/api/users', {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Station-Role': 'ADMIN' },
      body: JSON.stringify({ email: 'attacker@example.test', username: 'attacker', role: 'ADMIN', password: 'attacker-password-12' }),
    }), env, context);
    assert.equal(response.status, 401, 'a role header alone cannot authenticate user management');
  } finally {
    globalThis.fetch = savedFetch;
  }
});
