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

function createByotServer({
    tenantId,
    appId,
    identifierUri = null,
    privateKeyPem,
    smsEndpoint,
    voiceEndpoint,
    mockApiKey,
    timeoutMs = 2000,
    skipAuth = false,
}) {
    const validateBearer = createJwksValidator({ tenantId, appId, identifierUri, skipAuth });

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
        tenantId: process.env.EPP_TENANT_ID,
        appId: process.env.EPP_APP_ID,
        identifierUri: process.env.EPP_IDENTIFIER_URI || null,
        privateKeyPem,
        smsEndpoint: process.env.EPP_SMS_ENDPOINT,
        voiceEndpoint: process.env.EPP_VOICE_ENDPOINT,
        mockApiKey: process.env.MOCK_API_KEY,
        timeoutMs: Number(process.env.EPP_TIMEOUT_MS || 2000),
    });
    server.listen(port, () => {
        console.log(`BYOT SendOtp endpoint listening on port ${port}`);
    });
}

module.exports = { createByotServer, decryptCompactJwe };
