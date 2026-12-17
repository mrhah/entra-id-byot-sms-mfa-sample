'use strict';

/**
 * Mock SMS/Voice Provider Adapter.
 * Forwards decrypted Entra BYOT OTP payloads to the companion mock-sms-api service.
 */
const mockAdapter = Object.freeze({
    name: 'mock',

    async send({ channel, context, correlationId, timeoutMs, config }) {
        const endpoint = channel === 'voice' ? config.voiceEndpoint : config.smsEndpoint;
        if (!endpoint || !config.mockApiKey) {
            return { ok: false, httpStatus: 502, error: 'provider_delivery_failed', providerStatus: 'MISCONFIGURED' };
        }

        try {
            const res = await fetch(endpoint, {
                method: 'POST',
                redirect: 'manual',
                signal: AbortSignal.timeout(timeoutMs),
                headers: {
                    'Content-Type': 'application/json',
                    Accept: 'application/json',
                    'X-API-Key': config.mockApiKey,
                },
                body: JSON.stringify({
                    to: context.phoneNumber,
                    text: context.message,
                    otp: typeof context.otp === 'string' ? context.otp : null,
                    locale: typeof context.locale === 'string' ? context.locale : null,
                    channel,
                    correlationId,
                }),
            });

            let json = {};
            try {
                json = await res.json();
            } catch {
                return { ok: false, httpStatus: 502, error: 'provider_delivery_failed', providerHttpStatus: res.status, providerStatus: 'INVALID_JSON' };
            }

            const status = typeof json?.status === 'string' ? json.status.toUpperCase() : 'UNKNOWN';
            if (res.ok && status === 'ACCEPTED') {
                return { ok: true, httpStatus: 200, providerHttpStatus: res.status, providerStatus: status };
            }
            if (status === 'BLOCKED') {
                return { ok: false, httpStatus: 422, error: 'provider_blocked', providerHttpStatus: res.status, providerStatus: status };
            }
            if (res.status === 429) {
                return { ok: false, httpStatus: 429, error: 'provider_delivery_failed', providerHttpStatus: res.status, providerStatus: status };
            }
            if (res.status >= 400 && res.status < 500) {
                return { ok: false, httpStatus: 400, error: 'provider_delivery_failed', providerHttpStatus: res.status, providerStatus: status };
            }
            return { ok: false, httpStatus: 502, error: 'provider_delivery_failed', providerHttpStatus: res.status, providerStatus: status };
        } catch (err) {
            const isTimeout = err?.name === 'TimeoutError' || err?.name === 'AbortError';
            return {
                ok: false,
                httpStatus: isTimeout ? 504 : 502,
                error: 'provider_delivery_failed',
                providerStatus: isTimeout ? 'TIMEOUT' : 'NETWORK_ERROR',
            };
        }
    },
});

module.exports = mockAdapter;
