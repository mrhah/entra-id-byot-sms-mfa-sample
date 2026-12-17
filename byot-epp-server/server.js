'use strict';

const http = require('node:http');
const crypto = require('node:crypto');

const MAX_BODY_BYTES = 64 * 1024;
const ALLOWED_CALLER_APP_ID = '25ec60fa-f18d-41a4-b398-50044c90ce13';

function b64urlDecode(str) {
    const pad = str.length % 4 === 0 ? '' : '='.repeat(4 - (str.length % 4));
    return Buffer.from(str.replace(/-/g, '+').replace(/_/g, '/') + pad, 'base64');
}

function sendJson(res, statusCode, payload) {
    const body = JSON.stringify(payload);
    res.writeHead(statusCode, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
        'Content-Length': Buffer.byteLength(body),
    });
    res.end(body);
}

function readJsonBody(req) {
    return new Promise((resolve, reject) => {
        const chunks = [];
        let size = 0;
        req.on('data', (chunk) => {
            size += chunk.length;
            if (size > MAX_BODY_BYTES) {
                reject(Object.assign(new Error('Payload too large'), { statusCode: 413 }));
                req.destroy();
                return;
            }
            chunks.push(chunk);
        });
        req.on('end', () => {
            try {
                const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
                if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
                    reject(Object.assign(new Error('invalid JSON object'), { statusCode: 400 }));
                    return;
                }
                resolve(parsed);
            } catch {
                reject(Object.assign(new Error('invalid JSON body'), { statusCode: 400 }));
            }
        });
        req.on('error', reject);
    });
}

function decryptCompactJwe(jweString, privateKeyPem) {
    if (typeof jweString !== 'string') throw new Error('JWE must be a string');
    const parts = jweString.split('.');
    if (parts.length !== 5) throw new Error('Invalid compact JWE format');
    const [protectedB64, encryptedKeyB64, ivB64, ciphertextB64, tagB64] = parts;

    const header = JSON.parse(b64urlDecode(protectedB64).toString('utf8'));
    if (header.alg !== 'RSA-OAEP-256' || header.enc !== 'A256GCM') {
        throw new Error(`Unsupported JWE alg/enc: ${header.alg}/${header.enc}`);
    }

    const cek = crypto.privateDecrypt(
        {
            key: privateKeyPem,
            padding: crypto.constants.RSA_PKCS1_OAEP_PADDING,
            oaepHash: 'sha256',
        },
        b64urlDecode(encryptedKeyB64),
    );
    if (cek.length !== 32) throw new Error('Invalid CEK length');

    const iv = b64urlDecode(ivB64);
    const ciphertext = b64urlDecode(ciphertextB64);
    const authTag = b64urlDecode(tagB64);
    const decipher = crypto.createDecipheriv('aes-256-gcm', cek, iv);
    decipher.setAAD(Buffer.from(protectedB64, 'ascii'));
    decipher.setAuthTag(authTag);
    const plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
    return JSON.parse(plaintext);
}

function createJwksValidator({ tenantId, appId, identifierUri = null, allowedCallerAppId = ALLOWED_CALLER_APP_ID, skipAuth = false }) {
    let cachedKeys = null;
    let cachedAt = 0;

    async function fetchKeys(force = false) {
        const now = Date.now();
        if (!force && cachedKeys && now - cachedAt < 3600_000) return cachedKeys;
        const uri = `https://login.microsoftonline.com/${tenantId}/discovery/v2.0/keys`;
        const res = await fetch(uri, { signal: AbortSignal.timeout(5000) });
        if (!res.ok) throw new Error(`JWKS fetch failed (${res.status})`);
        const data = await res.json();
        cachedKeys = Array.isArray(data.keys) ? data.keys : [];
        cachedAt = now;
        return cachedKeys;
    }

    return async function validateBearer(authHeader) {
        if (skipAuth) return { ok: true };
        if (typeof authHeader !== 'string' || !authHeader.startsWith('Bearer ')) {
            return { ok: false, status: 401, reason: 'missing bearer token' };
        }
        const token = authHeader.slice(7).trim();
        const parts = token.split('.');
        if (parts.length !== 3) return { ok: false, status: 401, reason: 'malformed jwt' };

        let header;
        let claims;
        try {
            header = JSON.parse(b64urlDecode(parts[0]).toString('utf8'));
            claims = JSON.parse(b64urlDecode(parts[1]).toString('utf8'));
        } catch {
            return { ok: false, status: 401, reason: 'invalid jwt encoding' };
        }

        if (header.alg !== 'RS256' || !header.kid) {
            return { ok: false, status: 401, reason: 'unsupported jwt alg' };
        }

        let keys = await fetchKeys(false);
        let jwk = keys.find((k) => k.kid === header.kid);
        if (!jwk) {
            keys = await fetchKeys(true);
            jwk = keys.find((k) => k.kid === header.kid);
        }
        if (!jwk) return { ok: false, status: 401, reason: 'signing key not found' };

        const publicKey = crypto.createPublicKey({ key: jwk, format: 'jwk' });
        const verified = crypto.verify(
            'RSA-SHA256',
            Buffer.from(`${parts[0]}.${parts[1]}`, 'ascii'),
            publicKey,
            b64urlDecode(parts[2]),
        );
        if (!verified) return { ok: false, status: 401, reason: 'invalid signature' };

        const nowSec = Math.floor(Date.now() / 1000);
        if (typeof claims.exp !== 'number' || claims.exp + 60 < nowSec) {
            return { ok: false, status: 401, reason: 'token expired' };
        }
        if (typeof claims.nbf === 'number' && claims.nbf - 60 > nowSec) {
            return { ok: false, status: 401, reason: 'token not yet valid' };
        }

        const validIssuers = new Set([
            `https://login.microsoftonline.com/${tenantId}/v2.0`,
            `https://sts.windows.net/${tenantId}/`,
        ]);
        if (!validIssuers.has(claims.iss)) {
            return { ok: false, status: 401, reason: 'invalid issuer' };
        }

        const validAudiences = new Set([appId, `api://${appId}`]);
        if (identifierUri) validAudiences.add(identifierUri);
        if (!validAudiences.has(claims.aud)) {
            return { ok: false, status: 401, reason: 'invalid audience' };
        }

        const caller = claims.azp || claims.appid;
        if (caller !== allowedCallerAppId) {
            return { ok: false, status: 403, reason: 'caller not allowed' };
        }

        const roles = Array.isArray(claims.roles) ? claims.roles : [];
        if (!roles.includes('Epp.Invoke')) {
            return { ok: false, status: 403, reason: 'missing Epp.Invoke role' };
        }

        return { ok: true };
    };
}

function normalizeChannel(val) {
    if (val === 1 || String(val).toLowerCase() === 'sms') return 'sms';
    if (val === 2 || String(val).toLowerCase() === 'voice') return 'voice';
    return null;
}

function normalizeMode(val) {
    if (val === 1 || String(val).toLowerCase() === 'live') return 'live';
    if (val === 2 || String(val).toLowerCase() === 'evaluation') return 'evaluation';
    return null;
}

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
        return { ok: true, httpStatus: 200, providerStatus: code };
    }
    if (code === 'FREQUENCY_FAIL' || code === 'BUSINESS_LIMIT_CONTROL' || httpStatus === 429) {
        return { ok: false, httpStatus: 429, error: 'provider_delivery_failed', providerStatus: code };
    }
    if (code === 'MOBILE_NUMBER_ILLEGAL' || code === 'INVALID_PARAMETERS') {
        return { ok: false, httpStatus: 400, error: 'provider_delivery_failed', providerStatus: code };
    }
    if (httpStatus >= 400 && httpStatus < 500) {
        return { ok: false, httpStatus: 400, error: 'provider_delivery_failed', providerStatus: code };
    }
    return { ok: false, httpStatus: 502, error: 'provider_delivery_failed', providerStatus: code };
}

function createByotServer({
    provider = 'mock',
    tenantId,
    appId,
    identifierUri = null,
    privateKeyPem,
    smsEndpoint,
    voiceEndpoint,
    mockApiKey,
    aliyun = null,
    timeoutMs = 2000,
    skipAuth = false,
}) {
    const validateBearer = createJwksValidator({ tenantId, appId, identifierUri, skipAuth });
    const activeProvider = String(provider || 'mock').trim().toLowerCase();

    return http.createServer(async (req, res) => {
        const url = new URL(req.url || '/', 'http://localhost');
        const method = (req.method || 'GET').toUpperCase();
        const requestId = crypto.randomUUID();

        if (method === 'GET' && url.pathname === '/health') {
            return sendJson(res, 200, { status: 'ok', service: 'byot-epp-sendotp' });
        }

        if (method !== 'POST' || url.pathname !== '/api/SendOtp') {
            return sendJson(res, 404, { error: 'not_found', requestId });
        }

        try {
            const auth = await validateBearer(req.headers.authorization);
            if (!auth.ok) {
                console.log(JSON.stringify({ event: 'auth_failed', requestId, status: auth.status, reason: auth.reason }));
                return sendJson(res, auth.status, { error: 'unauthorized', requestId });
            }
        } catch {
            return sendJson(res, 401, { error: 'unauthorized', requestId });
        }

        let body;
        try {
            body = await readJsonBody(req);
        } catch (err) {
            return sendJson(res, err.statusCode || 400, { error: 'bad_request', requestId });
        }

        const correlationId = (typeof body.correlationId === 'string' && body.correlationId.trim())
            || (typeof req.headers['x-ms-correlation-id'] === 'string' && req.headers['x-ms-correlation-id'].trim())
            || requestId;

        const channel = normalizeChannel(body.channel);
        const mode = normalizeMode(body.mode);
        if (body.type !== 'microsoft.mfa.otpDeliver.v1' || !channel || !mode || typeof body.encryptedDeliveryContext !== 'string') {
            return sendJson(res, 400, { error: 'bad_request', requestId, correlationId });
        }

        let context;
        try {
            context = decryptCompactJwe(body.encryptedDeliveryContext, privateKeyPem);
        } catch {
            console.log(JSON.stringify({ event: 'decryption_failed', requestId, correlationId }));
            return sendJson(res, 400, { error: 'decryption_failed', requestId, correlationId });
        }

        if (!context || typeof context.nonce !== 'string' || !context.nonce.trim()
            || typeof context.phoneNumber !== 'string' || !context.phoneNumber.trim()
            || typeof context.message !== 'string' || !context.message.trim()) {
            return sendJson(res, 400, { error: 'bad_request', requestId, correlationId });
        }

        if (mode === 'evaluation') {
            console.log(JSON.stringify({ event: 'evaluation_succeeded', requestId, correlationId, channel }));
            return sendJson(res, 200, {
                nonce: context.nonce,
                correlationId,
                providerStatus: 'accepted',
            });
        }

        if (activeProvider === 'aliyun-dypns') {
            if (channel !== 'sms') {
                return sendJson(res, 400, { error: 'provider_delivery_failed', requestId, correlationId });
            }
            const parsedPhone = normalizeChinaMobile(context.phoneNumber);
            const otp = extractOtp(context);
            if (!parsedPhone || !otp) {
                console.log(JSON.stringify({ event: 'aliyun_invalid_input', requestId, correlationId, hasPhone: Boolean(parsedPhone), hasOtp: Boolean(otp) }));
                return sendJson(res, 400, { error: 'provider_delivery_failed', requestId, correlationId });
            }
            if (!aliyun?.accessKeyId || !aliyun?.accessKeySecret || !aliyun?.signName || !aliyun?.templateCode) {
                console.log(JSON.stringify({ event: 'aliyun_misconfigured', requestId, correlationId }));
                return sendJson(res, 502, { error: 'provider_delivery_failed', requestId, correlationId });
            }
            const templateParam = JSON.stringify({
                code: otp,
                min: String(aliyun.validMinutes || '5'),
            });
            const reqSpec = buildAliyunAcs3Request({
                endpoint: aliyun.endpoint || 'https://dypnsapi.aliyuncs.com',
                accessKeyId: aliyun.accessKeyId,
                accessKeySecret: aliyun.accessKeySecret,
                queryParams: {
                    CountryCode: parsedPhone.countryCode,
                    PhoneNumber: parsedPhone.phoneNumber,
                    SignName: aliyun.signName,
                    TemplateCode: aliyun.templateCode,
                    TemplateParam: templateParam,
                    AutoRetry: '1',
                    OutId: correlationId.slice(0, 64),
                },
            });
            try {
                const providerRes = await fetch(reqSpec.url, {
                    method: reqSpec.method,
                    redirect: 'manual',
                    signal: AbortSignal.timeout(timeoutMs),
                    headers: reqSpec.headers,
                });
                let providerJson = {};
                try {
                    providerJson = await providerRes.json();
                } catch {
                    return sendJson(res, 502, { error: 'provider_delivery_failed', requestId, correlationId });
                }
                const mapped = mapAliyunResponse(providerRes.status, providerJson);
                console.log(JSON.stringify({
                    event: 'provider_response',
                    provider: 'aliyun-dypns',
                    requestId,
                    correlationId,
                    channel,
                    providerHttpStatus: providerRes.status,
                    providerStatus: mapped.providerStatus,
                }));
                if (mapped.ok) {
                    return sendJson(res, 200, {
                        nonce: context.nonce,
                        correlationId,
                        providerStatus: 'accepted',
                    });
                }
                return sendJson(res, mapped.httpStatus, { error: mapped.error, requestId, correlationId });
            } catch (err) {
                const isTimeout = err?.name === 'TimeoutError' || err?.name === 'AbortError';
                console.log(JSON.stringify({ event: 'provider_error', provider: 'aliyun-dypns', requestId, correlationId, isTimeout }));
                return sendJson(res, isTimeout ? 504 : 502, { error: 'provider_delivery_failed', requestId, correlationId });
            }
        }

        const endpoint = channel === 'voice' ? voiceEndpoint : smsEndpoint;
        try {
            const providerRes = await fetch(endpoint, {
                method: 'POST',
                redirect: 'manual',
                signal: AbortSignal.timeout(timeoutMs),
                headers: {
                    'Content-Type': 'application/json',
                    Accept: 'application/json',
                    'X-API-Key': mockApiKey,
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

            let providerJson = {};
            try {
                providerJson = await providerRes.json();
            } catch {
                return sendJson(res, 502, { error: 'provider_delivery_failed', requestId, correlationId });
            }

            const status = typeof providerJson?.status === 'string' ? providerJson.status.toUpperCase() : 'UNKNOWN';
            console.log(JSON.stringify({
                event: 'provider_response',
                requestId,
                correlationId,
                channel,
                providerHttpStatus: providerRes.status,
                providerStatus: status,
            }));

            if (providerRes.ok && status === 'ACCEPTED') {
                return sendJson(res, 200, {
                    nonce: context.nonce,
                    correlationId,
                    providerStatus: 'accepted',
                });
            }
            if (status === 'BLOCKED') {
                return sendJson(res, 422, { error: 'provider_blocked', requestId, correlationId });
            }
            if (providerRes.status === 429) {
                return sendJson(res, 429, { error: 'provider_delivery_failed', requestId, correlationId });
            }
            if (providerRes.status >= 400 && providerRes.status < 500) {
                return sendJson(res, 400, { error: 'provider_delivery_failed', requestId, correlationId });
            }
            return sendJson(res, 502, { error: 'provider_delivery_failed', requestId, correlationId });
        } catch (err) {
            const isTimeout = err?.name === 'TimeoutError' || err?.name === 'AbortError';
            console.log(JSON.stringify({ event: 'provider_error', requestId, correlationId, isTimeout }));
            return sendJson(res, isTimeout ? 504 : 502, { error: 'provider_delivery_failed', requestId, correlationId });
        }
    });
}

if (require.main === module) {
    const port = Number(process.env.PORT || 8080);
    const privateKeyPem = Buffer.from(process.env.EPP_PRIVATE_KEY_B64 || '', 'base64').toString('utf8');
    const server = createByotServer({
        provider: process.env.EPP_PROVIDER || 'mock',
        tenantId: process.env.EPP_TENANT_ID,
        appId: process.env.EPP_APP_ID,
        identifierUri: process.env.EPP_IDENTIFIER_URI || null,
        privateKeyPem,
        smsEndpoint: process.env.EPP_SMS_ENDPOINT,
        voiceEndpoint: process.env.EPP_VOICE_ENDPOINT,
        mockApiKey: process.env.MOCK_API_KEY,
        aliyun: {
            endpoint: process.env.ALIYUN_DYPNS_ENDPOINT || 'https://dypnsapi.aliyuncs.com',
            accessKeyId: process.env.ALIYUN_ACCESS_KEY_ID || '',
            accessKeySecret: process.env.ALIYUN_ACCESS_KEY_SECRET || '',
            signName: process.env.ALIYUN_SIGN_NAME || '',
            templateCode: process.env.ALIYUN_TEMPLATE_CODE || '',
            validMinutes: process.env.ALIYUN_VALID_MINUTES || '5',
        },
        timeoutMs: Number(process.env.EPP_TIMEOUT_MS || 2000),
    });
    server.listen(port, () => {
        console.log(`BYOT SendOtp endpoint listening on port ${port} (provider=${process.env.EPP_PROVIDER || 'mock'})`);
    });
}

module.exports = {
    createByotServer,
    decryptCompactJwe,
    normalizeChinaMobile,
    buildAliyunAcs3Request,
    mapAliyunResponse,
};
