'use strict';

const crypto = require('node:crypto');

function percentEncode(value) {
    return encodeURIComponent(String(value))
        .replace(/!/g, '%21')
        .replace(/'/g, '%27')
        .replace(/\(/g, '%28')
        .replace(/\)/g, '%29')
        .replace(/\*/g, '%2A');
}

function extractOtp(context) {
    if (typeof context.otp === 'string' && context.otp.trim()) {
        return context.otp.trim();
    }
    const match = String(context.message || '').match(/\b(\d{4,8})\b/);
    return match ? match[1] : null;
}

function normalizeChinaMobile(phoneNumber) {
    const cleaned = String(phoneNumber || '').replace(/[\s-]/g, '');
    if (cleaned.startsWith('+86')) {
        const local = cleaned.slice(3);
        return /^1\d{10}$/.test(local) ? { countryCode: '86', phoneNumber: local } : null;
    }
    if (cleaned.startsWith('86') && cleaned.length === 13 && /^1\d{10}$/.test(cleaned.slice(2))) {
        return { countryCode: '86', phoneNumber: cleaned.slice(2) };
    }
    if (/^1\d{10}$/.test(cleaned)) {
        return { countryCode: '86', phoneNumber: cleaned };
    }
    return null;
}

function buildAliyunAcs3Request({
    endpoint = 'https://dypnsapi.aliyuncs.com',
    action = 'SendSmsVerifyCode',
    version = '2017-05-25',
    accessKeyId,
    accessKeySecret,
    queryParams,
    now = new Date(),
    nonce = crypto.randomUUID(),
}) {
    const parsedUrl = new URL(endpoint);
    const host = parsedUrl.host;
    const canonicalUri = parsedUrl.pathname || '/';
    const isoDate = now.toISOString().replace(/\.\d{3}Z$/, 'Z');
    const hashedPayload = crypto.createHash('sha256').update('').digest('hex');

    const sortedKeys = Object.keys(queryParams).sort();
    const canonicalQuery = sortedKeys
        .map((k) => `${percentEncode(k)}=${percentEncode(queryParams[k])}`)
        .join('&');

    const signedHeaderMap = {
        host,
        'x-acs-action': action,
        'x-acs-content-sha256': hashedPayload,
        'x-acs-date': isoDate,
        'x-acs-signature-nonce': nonce,
        'x-acs-version': version,
    };
    const signedHeaderNames = Object.keys(signedHeaderMap).sort();
    const canonicalHeaders = signedHeaderNames
        .map((k) => `${k}:${signedHeaderMap[k]}\n`)
        .join('');
    const signedHeaders = signedHeaderNames.join(';');

    const canonicalRequest = [
        'POST',
        canonicalUri,
        canonicalQuery,
        canonicalHeaders,
        signedHeaders,
        hashedPayload,
    ].join('\n');

    const hashedCanonicalRequest = crypto.createHash('sha256').update(canonicalRequest, 'utf8').digest('hex');
    const stringToSign = `ACS3-HMAC-SHA256\n${hashedCanonicalRequest}`;
    const signature = crypto
        .createHmac('sha256', accessKeySecret)
        .update(stringToSign, 'utf8')
        .digest('hex');

    const authorization = `ACS3-HMAC-SHA256 Credential=${accessKeyId},SignedHeaders=${signedHeaders},Signature=${signature}`;
    const url = `${parsedUrl.origin}${canonicalUri}?${canonicalQuery}`;

    return {
        url,
        method: 'POST',
        headers: {
            Accept: 'application/json',
            'x-acs-action': action,
            'x-acs-version': version,
            'x-acs-date': isoDate,
            'x-acs-signature-nonce': nonce,
            'x-acs-content-sha256': hashedPayload,
            Authorization: authorization,
        },
    };
}

function mapAliyunResponse(httpStatus, json) {
    const code = typeof json?.Code === 'string' ? json.Code.toUpperCase() : 'UNKNOWN';
    if (httpStatus >= 200 && httpStatus < 300 && code === 'OK') {
        return { ok: true, httpStatus: 200, providerHttpStatus: httpStatus, providerStatus: code };
    }
    if (code === 'FREQUENCY_FAIL' || code === 'BUSINESS_LIMIT_CONTROL' || httpStatus === 429) {
        return { ok: false, httpStatus: 429, error: 'provider_delivery_failed', providerHttpStatus: httpStatus, providerStatus: code };
    }
    if (code === 'MOBILE_NUMBER_ILLEGAL' || code === 'INVALID_PARAMETERS') {
        return { ok: false, httpStatus: 400, error: 'provider_delivery_failed', providerHttpStatus: httpStatus, providerStatus: code };
    }
    if (httpStatus >= 400 && httpStatus < 500) {
        return { ok: false, httpStatus: 400, error: 'provider_delivery_failed', providerHttpStatus: httpStatus, providerStatus: code };
    }
    return { ok: false, httpStatus: 502, error: 'provider_delivery_failed', providerHttpStatus: httpStatus, providerStatus: code };
}

/**
 * Alibaba Cloud Phone Number Verification Service (DYPNS) Adapter.
 * Uses native ACS3-HMAC-SHA256 signing against SendSmsVerifyCode (zero external dependencies).
 */
const aliyunDypnsAdapter = Object.freeze({
    name: 'aliyun-dypns',

    async send({ channel, context, correlationId, timeoutMs, config }) {
        if (channel !== 'sms') {
            return { ok: false, httpStatus: 400, error: 'provider_delivery_failed', providerStatus: 'UNSUPPORTED_CHANNEL' };
        }
        const parsedPhone = normalizeChinaMobile(context.phoneNumber);
        const otp = extractOtp(context);
        if (!parsedPhone || !otp) {
            return { ok: false, httpStatus: 400, error: 'provider_delivery_failed', providerStatus: 'INVALID_INPUT' };
        }

        const aliyun = config.aliyun;
        if (!aliyun?.accessKeyId || !aliyun?.accessKeySecret || !aliyun?.signName || !aliyun?.templateCode) {
            return { ok: false, httpStatus: 502, error: 'provider_delivery_failed', providerStatus: 'MISCONFIGURED' };
        }

        const reqSpec = buildAliyunAcs3Request({
            endpoint: aliyun.endpoint || 'https://dypnsapi.aliyuncs.com',
            accessKeyId: aliyun.accessKeyId,
            accessKeySecret: aliyun.accessKeySecret,
            queryParams: {
                CountryCode: parsedPhone.countryCode,
                PhoneNumber: parsedPhone.phoneNumber,
                SignName: aliyun.signName,
                TemplateCode: aliyun.templateCode,
                TemplateParam: JSON.stringify({
                    code: otp,
                    min: String(aliyun.validMinutes || '5'),
                }),
                AutoRetry: '1',
                OutId: correlationId.slice(0, 64),
            },
        });

        try {
            const res = await fetch(reqSpec.url, {
                method: reqSpec.method,
                redirect: 'manual',
                signal: AbortSignal.timeout(timeoutMs),
                headers: reqSpec.headers,
            });
            let json = {};
            try {
                json = await res.json();
            } catch {
                return { ok: false, httpStatus: 502, error: 'provider_delivery_failed', providerHttpStatus: res.status, providerStatus: 'INVALID_JSON' };
            }
            return mapAliyunResponse(res.status, json);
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

module.exports = {
    aliyunDypnsAdapter,
    normalizeChinaMobile,
    buildAliyunAcs3Request,
    mapAliyunResponse,
};
