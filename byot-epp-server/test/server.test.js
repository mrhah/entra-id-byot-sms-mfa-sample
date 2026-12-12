'use strict';

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { createByotServer } = require('../server');
const { createMockSmsServer } = require('../../mock-sms-api/server');

const MOCK_KEY = 'test-mock-key-xyz';
let mockServer;
let byotServer;
let byotUrl;
let mockUrl;
let publicKeyPem;

function encryptJwe(payloadObj, pubPem) {
    const protectedB64 = Buffer.from(JSON.stringify({ alg: 'RSA-OAEP-256', enc: 'A256GCM' })).toString('base64url');
    const cek = crypto.randomBytes(32);
    const encryptedKey = crypto.publicEncrypt(
        { key: pubPem, padding: crypto.constants.RSA_PKCS1_OAEP_PADDING, oaepHash: 'sha256' },
        cek,
    );
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', cek, iv);
    cipher.setAAD(Buffer.from(protectedB64, 'ascii'));
    const ciphertext = Buffer.concat([cipher.update(JSON.stringify(payloadObj), 'utf8'), cipher.final()]);
    const tag = cipher.getAuthTag();
    return [protectedB64, encryptedKey.toString('base64url'), iv.toString('base64url'), ciphertext.toString('base64url'), tag.toString('base64url')].join('.');
}

before(async () => {
    const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', {
        modulusLength: 2048,
        publicKeyEncoding: { type: 'spki', format: 'pem' },
        privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    });
    publicKeyPem = publicKey;

    mockServer = createMockSmsServer({ apiKey: MOCK_KEY });
    await new Promise((r) => mockServer.listen(0, '127.0.0.1', r));
    mockUrl = `http://127.0.0.1:${mockServer.address().port}`;

    byotServer = createByotServer({
        tenantId: 'test-tenant',
        appId: 'test-app',
        privateKeyPem: privateKey,
        smsEndpoint: `${mockUrl}/api/sms`,
        voiceEndpoint: `${mockUrl}/api/voice`,
        mockApiKey: MOCK_KEY,
        skipAuth: true,
    });
    await new Promise((r) => byotServer.listen(0, '127.0.0.1', r));
    byotUrl = `http://127.0.0.1:${byotServer.address().port}`;
});

after(async () => {
    await new Promise((r) => byotServer.close(r));
    await new Promise((r) => mockServer.close(r));
});

test('Evaluation mode decrypts JWE and returns nonce without calling Mock SMS API', async () => {
    const jwe = encryptJwe({
        nonce: 'eval-nonce-123',
        phoneNumber: '+14255550199',
        message: 'Your code is 001234',
        otp: '001234',
    }, publicKeyPem);

    const res = await fetch(`${byotUrl}/api/SendOtp`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
            type: 'microsoft.mfa.otpDeliver.v1',
            channel: 1,
            mode: 2,
            encryptedDeliveryContext: jwe,
            correlationId: 'corr-eval',
        }),
    });
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), {
        nonce: 'eval-nonce-123',
        correlationId: 'corr-eval',
        providerStatus: 'accepted',
    });

    const msgs = await (await fetch(`${mockUrl}/api/messages`, { headers: { 'X-API-Key': MOCK_KEY } })).json();
    assert.equal(msgs.count, 0);
});

test('Live mode decrypts JWE, forwards leading-zero OTP to Mock SMS API, and returns nonce', async () => {
    const jwe = encryptJwe({
        nonce: 'live-nonce-456',
        phoneNumber: '+14255550199',
        message: 'Your verification code is 009876.',
        otp: '009876',
        locale: 'en-US',
    }, publicKeyPem);

    const res = await fetch(`${byotUrl}/api/SendOtp`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
            type: 'microsoft.mfa.otpDeliver.v1',
            channel: 1,
            mode: 1,
            encryptedDeliveryContext: jwe,
            correlationId: 'corr-live',
        }),
    });
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), {
        nonce: 'live-nonce-456',
        correlationId: 'corr-live',
        providerStatus: 'accepted',
    });

    const msgs = await (await fetch(`${mockUrl}/api/messages`, { headers: { 'X-API-Key': MOCK_KEY } })).json();
    assert.equal(msgs.count, 1);
    assert.equal(msgs.messages[0].otp, '009876');
    assert.equal(msgs.messages[0].to, '+14255550199');
});
