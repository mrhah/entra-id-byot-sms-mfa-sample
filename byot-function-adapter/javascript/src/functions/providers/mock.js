'use strict';

const { OUTCOME, ProviderResult, classifyFailure } = require('../providerResult');

const SUCCESS = new Set(['ACCEPTED', 'SENT', 'DELIVERED']);
const REJECTED = new Set(['REJECTED', 'FAILED']);

const provider = Object.freeze({
    name: 'mock',
    authenticationMode: 'apiKey',
    credentialSpec: Object.freeze({
        mode: 'apiKey',
        keyVaultSecretName: 'mock-api-key',
    }),

    createRequest({ channel, endpoint, delivery, credential }) {
        const correlationId = delivery.correlationId || delivery.messageId;
        return {
            url: endpoint,
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                Accept: 'application/json',
                'X-API-Key': credential.secret,
            },
            body: JSON.stringify({
                to: delivery.phoneNumber,
                text: delivery.message,
                otp: delivery.otp ?? null,
                locale: delivery.locale ?? null,
                channel: channel === 'voice' ? 'voice' : 'sms',
                correlationId,
            }),
        };
    },

    interpretResponse(response) {
        const payload = response.json && typeof response.json === 'object' && !Array.isArray(response.json)
            ? response.json
            : {};
        const status = typeof payload.status === 'string' && payload.status.trim()
            ? payload.status.trim().toUpperCase()
            : 'UNKNOWN';
        const recognized = SUCCESS.has(status) || REJECTED.has(status) || status === 'BLOCKED';
        let mappedOutcome = OUTCOME.FAIL;
        if (SUCCESS.has(status)) mappedOutcome = OUTCOME.CONTINUE;
        if (status === 'BLOCKED') mappedOutcome = OUTCOME.BLOCK;
        const outcome = !response.ok && mappedOutcome === OUTCOME.CONTINUE
            ? OUTCOME.FAIL
            : mappedOutcome;

        return new ProviderResult({
            outcome,
            statusRecognized: recognized,
            providerHttpStatus: response.providerHttpStatus,
            providerMessageId: typeof payload.messageId === 'string' && payload.messageId ? payload.messageId : null,
            providerStatusName: status,
            failureReason: classifyFailure({
                providerHttpStatus: response.providerHttpStatus,
                outcome,
                statusRecognized: recognized,
                validJson: response.validJson,
            }),
        });
    },
});

module.exports = provider;
