'use strict';

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const http = require('node:http');
const { createByotServer, getAdapter, listAdapters, normalizeChinaMobile, mapAliyunResponse } = require('../server');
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

test('Adapter registry lists built-in adapters and rejects unknown names', () => {
    assert.deepEqual(listAdapters().sort(), ['aliyun-dypns', 'mock']);
    assert.equal(getAdapter('mock').name, 'mock');
    assert.equal(getAdapter('ALIYUN-DYPNS').name, 'aliyun-dypns');
    assert.equal(getAdapter('nonexistent'), null);
});

test('Aliyun DYPNS helper normalizes China mobile numbers and maps response codes', () => {
    assert.deepEqual(normalizeChinaMobile('+86 138-0013-8001'), { countryCode: '86', phoneNumber: '13800138001' });
    assert.deepEqual(normalizeChinaMobile('13800138001'), { countryCode: '86', phoneNumber: '13800138001' });
    assert.equal(normalizeChinaMobile('+14255550199'), null);

    assert.equal(mapAliyunResponse(200, { Code: 'OK' }).httpStatus, 200);
    assert.equal(mapAliyunResponse(200, { Code: 'FREQUENCY_FAIL' }).httpStatus, 429);
    assert.equal(mapAliyunResponse(200, { Code: 'MOBILE_NUMBER_ILLEGAL' }).httpStatus, 400);
    assert.equal(mapAliyunResponse(500, { Code: 'INTERNAL_ERROR' }).httpStatus, 502);
});

test('Aliyun DYPNS provider signs ACS3 request and forwards leading-zero OTP', async () => {
    let captured = null;
    const fakeAliyun = http.createServer((req, res) => {
        const u = new URL(req.url, 'http://127.0.0.1');
        captured = {
            method: req.method,
            action: req.headers['x-acs-action'],
            version: req.headers['x-acs-version'],
            auth: req.headers.authorization,
            params: Object.fromEntries(u.searchParams.entries()),
        };
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ Code: 'OK', Message: 'OK', RequestId: 'req-aliyun-1' }));
    });
    await new Promise((r) => fakeAliyun.listen(0, '127.0.0.1', r));
    const fakeAliyunUrl = `http://127.0.0.1:${fakeAliyun.address().port}`;

    const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', {
        modulusLength: 2048,
        publicKeyEncoding: { type: 'spki', format: 'pem' },
        privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    });
    const aliyunByot = createByotServer({
        provider: 'aliyun-dypns',
        tenantId: 'test-tenant',
        appId: 'test-app',
        privateKeyPem: privateKey,
        aliyun: {
            endpoint: fakeAliyunUrl,
            accessKeyId: 'TEST_AK',
            accessKeySecret: 'TEST_SK',
            signName: 'TestSign',
            templateCode: '100001',
            validMinutes: '5',
        },
        skipAuth: true,
    });
    await new Promise((r) => aliyunByot.listen(0, '127.0.0.1', r));
    const aliyunByotUrl = `http://127.0.0.1:${aliyunByot.address().port}`;

    try {
        const jwe = encryptJwe({
            nonce: 'aliyun-nonce-789',
            phoneNumber: '+8613800138001',
            message: 'Use verification code 004321 for Microsoft authentication.',
            otp: '004321',
        }, publicKey);

        const res = await fetch(`${aliyunByotUrl}/api/SendOtp`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                type: 'microsoft.mfa.otpDeliver.v1',
                channel: 1,
                mode: 1,
                encryptedDeliveryContext: jwe,
                correlationId: 'corr-aliyun',
            }),
        });
        assert.equal(res.status, 200);
        assert.deepEqual(await res.json(), {
            nonce: 'aliyun-nonce-789',
            correlationId: 'corr-aliyun',
            providerStatus: 'accepted',
        });
        assert.equal(captured.method, 'POST');
        assert.equal(captured.action, 'SendSmsVerifyCode');
        assert.equal(captured.version, '2017-05-25');
        assert.ok(captured.auth.startsWith('ACS3-HMAC-SHA256 Credential=TEST_AK,'));
        assert.equal(captured.params.CountryCode, '86');
        assert.equal(captured.params.PhoneNumber, '13800138001');
        assert.equal(captured.params.SignName, 'TestSign');
        assert.equal(captured.params.TemplateCode, '100001');
        assert.deepEqual(JSON.parse(captured.params.TemplateParam), { code: '004321', min: '5' });
    } finally {
        await new Promise((r) => aliyunByot.close(r));
        await new Promise((r) => fakeAliyun.close(r));
    }
});
