'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { OtpDelivery } = require('../src/functions/delivery');
const { OUTCOME } = require('../src/functions/providerResult');
const { selectProvider } = require('../src/functions/providers');

const delivery = new OtpDelivery({
    phoneNumber: '+8613800138001',
    message: 'Your verification code is 001234.',
    otp: '001234',
    channel: 'sms',
    messageId: 'msg-1',
    correlationId: 'corr-1',
    locale: 'zh-CN',
});

const makeResponse = (json, providerHttpStatus = 200, validJson = true) => ({
    json,
    providerHttpStatus,
    ok: providerHttpStatus >= 200 && providerHttpStatus < 300,
    validJson,
    elapsedMs: 5,
});

test('mock provider is selectable and declares apiKey credential spec', () => {
    const provider = selectProvider(' MOCK ');
    assert.ok(provider);
    assert.equal(provider.name, 'mock');
    assert.equal(provider.authenticationMode, 'apiKey');
    assert.deepEqual(provider.credentialSpec, {
        mode: 'apiKey',
        keyVaultSecretName: 'mock-api-key',
    });
});

test('mock provider builds SMS and voice requests preserving leading-zero OTP', () => {
    const provider = selectProvider('mock');
    const smsReq = provider.createRequest({
        channel: 'sms',
        endpoint: 'https://mock.example/api/sms',
        delivery,
        credential: { mode: 'apiKey', secret: 'secret-key-123', identity: '' },
        env: {},
    });
    assert.equal(smsReq.method, 'POST');
    assert.equal(smsReq.url, 'https://mock.example/api/sms');
    assert.equal(smsReq.headers['X-API-Key'], 'secret-key-123');
    const parsedSms = JSON.parse(smsReq.body);
    assert.deepEqual(parsedSms, {
        to: '+8613800138001',
        text: 'Your verification code is 001234.',
        otp: '001234',
        locale: 'zh-CN',
        channel: 'sms',
        correlationId: 'corr-1',
    });

    const voiceReq = provider.createRequest({
        channel: 'voice',
        endpoint: 'https://mock.example/api/voice',
        delivery,
        credential: { mode: 'apiKey', secret: 'secret-key-123', identity: '' },
        env: {},
    });
    assert.equal(JSON.parse(voiceReq.body).channel, 'voice');
});

test('mock provider maps ACCEPTED, BLOCKED, REJECTED, throttled, auth errors, and malformed responses', () => {
    const provider = selectProvider('mock');

    const accepted = provider.interpretResponse(makeResponse({ status: 'ACCEPTED', messageId: 'mock-42' }, 200));
    assert.equal(accepted.outcome, OUTCOME.CONTINUE);
    assert.equal(accepted.httpStatus, 200);
    assert.equal(accepted.providerMessageId, 'mock-42');
    assert.equal(accepted.failureReason, null);

    const blocked = provider.interpretResponse(makeResponse({ status: 'BLOCKED', messageId: 'mock-43' }, 200));
    assert.equal(blocked.outcome, OUTCOME.BLOCK);
    assert.equal(blocked.httpStatus, 422);
    assert.equal(blocked.failureReason, 'provider_blocked');

    const rejected = provider.interpretResponse(makeResponse({ status: 'REJECTED' }, 200));
    assert.equal(rejected.outcome, OUTCOME.FAIL);
    assert.equal(rejected.httpStatus, 502);
    assert.equal(rejected.failureReason, 'provider_rejected');

    const throttled = provider.interpretResponse(makeResponse({ status: 'THROTTLED' }, 429));
    assert.equal(throttled.outcome, OUTCOME.FAIL);
    assert.equal(throttled.httpStatus, 429);

    const unauthorized = provider.interpretResponse(makeResponse({ status: 'UNAUTHORIZED' }, 401));
    assert.equal(unauthorized.outcome, OUTCOME.FAIL);
    assert.equal(unauthorized.httpStatus, 400);

    const malformed = provider.interpretResponse(makeResponse(null, 200, false));
    assert.equal(malformed.outcome, OUTCOME.FAIL);
    assert.equal(malformed.httpStatus, 502);
    assert.equal(malformed.failureReason, 'invalid_provider_json');

    const unknown = provider.interpretResponse(makeResponse({ status: 'SOMETHING_ELSE' }, 200));
    assert.equal(unknown.outcome, OUTCOME.FAIL);
    assert.equal(unknown.httpStatus, 502);
    assert.equal(unknown.failureReason, 'unrecognized_provider_status');
});
