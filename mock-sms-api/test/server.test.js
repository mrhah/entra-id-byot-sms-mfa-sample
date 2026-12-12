'use strict';

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { createMockSmsServer } = require('../server');

const TEST_KEY = 'super-secret-mock-key-123';
let server;
let baseUrl;

before(async () => {
    server = createMockSmsServer({ apiKey: TEST_KEY });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();
    baseUrl = `http://127.0.0.1:${port}`;
});

after(async () => {
    await new Promise((resolve) => server.close(resolve));
});

test('console HTML defaults to English and includes Chinese i18n toggle', async () => {
    const res = await fetch(`${baseUrl}/`);
    assert.equal(res.status, 200);
    const html = await res.text();
    assert.ok(html.includes('<h1 id="title">Entra ID BYOT Mock SMS Console</h1>'));
    assert.ok(html.includes('Entra ID BYOT Mock 短信接收台'));
    assert.ok(html.includes('id="langToggle"'));
});

test('health endpoint responds without auth', async () => {
    const res = await fetch(`${baseUrl}/health`);
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.status, 'ok');
});

test('rejects missing or wrong API key', async () => {
    const res = await fetch(`${baseUrl}/api/sms`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-API-Key': 'wrong' },
        body: JSON.stringify({ to: '+15551234567', text: 'Code 001234', otp: '001234' }),
    });
    assert.equal(res.status, 401);
});

test('accepts SMS, preserves leading-zero OTP, and exposes it in /api/messages', async () => {
    const sendRes = await fetch(`${baseUrl}/api/sms`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-API-Key': TEST_KEY },
        body: JSON.stringify({
            to: '+8613800138001',
            text: 'Your verification code is 001234.',
            otp: '001234',
            locale: 'zh-CN',
            correlationId: 'corr-1',
        }),
    });
    assert.equal(sendRes.status, 200);
    const sendBody = await sendRes.json();
    assert.equal(sendBody.status, 'ACCEPTED');
    assert.ok(sendBody.messageId.startsWith('mock-'));

    const listRes = await fetch(`${baseUrl}/api/messages`, {
        headers: { 'X-API-Key': TEST_KEY },
    });
    assert.equal(listRes.status, 200);
    const listBody = await listRes.json();
    assert.equal(listBody.messages[0].otp, '001234');
    assert.equal(listBody.messages[0].to, '+8613800138001');
    assert.equal(listBody.messages[0].channel, 'sms');
});

test('simulates BLOCKED and 429 throttled numbers', async () => {
    const blockedRes = await fetch(`${baseUrl}/api/sms`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-API-Key': TEST_KEY },
        body: JSON.stringify({ to: '+15551230000', text: 'Code 123456', otp: '123456' }),
    });
    assert.equal(blockedRes.status, 200);
    assert.equal((await blockedRes.json()).status, 'BLOCKED');

    const throttleRes = await fetch(`${baseUrl}/api/voice`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-API-Key': TEST_KEY },
        body: JSON.stringify({ to: '+15551234290', text: 'Code 123456', otp: '123456' }),
    });
    assert.equal(throttleRes.status, 429);
    assert.equal((await throttleRes.json()).status, 'THROTTLED');
});
