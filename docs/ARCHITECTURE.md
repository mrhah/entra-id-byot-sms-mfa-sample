# Architecture

> 🌐 **English** | [简体中文](./ARCHITECTURE.zh-CN.md)

This document describes the architecture, security protocol, data flow, and cloud hosting design of this Microsoft Entra ID **BYOT (Bring Your Own Telephony)** SMS/Voice MFA implementation.

---

## 1. End-to-End Sequence & Data Flow

With BYOT, **Microsoft Entra ID still generates and validates every OTP**. Your customer-hosted BYOT endpoint only authenticates Microsoft as the caller, decrypts the payload, and forwards the original message/OTP to your telephony provider.

```mermaid
sequenceDiagram
    autonumber
    participant User as Test User Browser
    participant Entra as Microsoft Entra ID<br/>(Phone Provider SP: 25ec60fa...)
    participant Graph as Microsoft Graph
    participant EPP as BYOT SendOtp Endpoint<br/>(ca-byotmock-epp)
    participant Mock as Mock SMS Provider API<br/>(ca-byotmock-sms)

    User->>Entra: Sign in with username + password, trigger SMS MFA
    Entra->>Graph: Read BYOT app's public encryption certificate (Application.Read.All)
    Entra->>Entra: Generate OTP and encrypt payload as Compact JWE (RSA-OAEP-256 + A256GCM)
    Entra->>Entra: Validate Audience Binding (api://<host>/<appId>) and issue JWT with Epp.Invoke
    Entra->>EPP: POST /api/SendOtp (Bearer JWT + encryptedDeliveryContext)
    EPP->>EPP: Validate JWT (RS256/JWKS, iss, aud, azp/appid, roles=Epp.Invoke)
    EPP->>EPP: Decrypt Compact JWE with private key -> phoneNumber / message / otp / nonce
    alt mode == 2 (Evaluation Mode)
        EPP-->>Entra: 200 OK { nonce, correlationId, providerStatus: "accepted" }
    else mode == 1 (Live Mode)
        EPP->>Mock: POST /api/sms (X-API-Key + { to, text, otp, locale, correlationId })
        Mock-->>EPP: 200 OK { status: "ACCEPTED", messageId }
        EPP-->>Entra: 200 OK { nonce, correlationId, providerStatus: "accepted" }
    end
    User->>Mock: (Testing) View and copy OTP from Mock SMS Web Console
    User->>Entra: Enter OTP on Microsoft sign-in page to complete MFA
```

---

## 2. Security Model & Protocol Contract

### 2.1 Inbound Caller Authentication (JWT)

Entra ID calls `POST /api/SendOtp` with `Authorization: Bearer <JWT>`. The endpoint validates all 6 claims (see [`byot-epp-server/server.js`](../byot-epp-server/server.js)):

| Check | Requirement |
| --- | --- |
| Signature & JWKS | `RS256`, verified against `https://login.microsoftonline.com/<tenantId>/discovery/v2.0/keys` (refreshes keys on `kid` miss) |
| Lifetime | Validates `exp` and `nbf` (±60s clock skew) |
| Issuer (`iss`) | `https://login.microsoftonline.com/<tenantId>/v2.0` or `https://sts.windows.net/<tenantId>/` |
| Audience (`aud`) | `appId`, `api://<appId>`, or **Audience Binding URI `api://<endpoint-host>/<appId>`** |
| Caller (`azp`/`appid`) | Must equal Microsoft's first-party phone provider Service Principal **`25ec60fa-f18d-41a4-b398-50044c90ce13`** |
| App Role (`roles`) | Must include **`Epp.Invoke`** |

### 2.2 Audience Binding (Critical)

Before sending any outbound HTTP request, Entra ID enforces **Audience Binding** to ensure a token issued for an application can only be sent to a host bound to that application:
- The Entra App Registration's `identifierUris` **must contain** `api://<endpoint-hostname>/<ApplicationId>`.
- Example: if the endpoint URL is `https://ca-byotmock-epp.xxx.eastus.azurecontainerapps.io/api/SendOtp`, `identifierUris` must be `api://ca-byotmock-epp.xxx.eastus.azurecontainerapps.io/<ApplicationId>`.
- Without this exact binding, Entra aborts before calling the endpoint, logs `ExternalTelephony: AudienceBindingFailed` in Audit Logs, and falls back to Microsoft's built-in SMS.

### 2.3 Payload Encryption (Compact JWE)

Entra ID encrypts delivery payloads at the application layer in addition to HTTPS:
- **Certificate**: An RSA-2048 X.509 certificate (`CN=ExternalPhoneProvider`, `type: "AsymmetricX509Cert"`, `usage: "Encrypt"`) registered in `keyCredentials`. **Never set `tokenEncryptionKeyId`** (bearer access tokens must be signed, not encrypted).
- **Algorithms**: Compact 5-part JWE with protected header `{"alg":"RSA-OAEP-256","enc":"A256GCM"}`.
- **Decryption**:
  1. Unwrap the 32-byte Content Encryption Key (CEK) using the RSA-2048 private key (`RSA_PKCS1_OAEP_PADDING` + `sha256`).
  2. Decrypt with `AES-256-GCM` using the IV, AAD (raw ASCII bytes of the base64url protected header), and auth tag.
  3. Parse plaintext JSON: `{ nonce, phoneNumber, message, otp, locale, riskContext }`.
- **Nonce Echo**: On HTTP `200`, the endpoint must echo back the exact decrypted `nonce`.

### 2.4 HTTP Status Code Mapping

| Provider Outcome | BYOT Endpoint Status | Response Field |
| --- | --- | --- |
| Evaluation passed or provider returned `ACCEPTED` | `200 OK` | `providerStatus: "accepted"` + original `nonce` |
| Explicit risk or policy block (`BLOCKED`) | `422 Unprocessable Entity` | `error: "provider_blocked"` |
| Provider throttling (HTTP `429`) | `429 Too Many Requests` | `error: "provider_delivery_failed"` |
| Other provider `4xx` (including `401`/`403`) | `400 Bad Request` | `error: "provider_delivery_failed"` |
| Network, invalid JSON, unrecognized status, or `5xx` | `502 Bad Gateway` | `error: "provider_delivery_failed"` |
| Provider request timeout | `504 Gateway Timeout` | `error: "provider_delivery_failed"` |

---

## 3. Cloud Hosting Design (Azure Container Apps)

All Azure resources live inside **one dedicated Resource Group** on **Azure Container Apps Consumption**:
- **Resources**: 1 Container Apps Environment (`cae-byotmock`) + 2 Container Apps (`ca-byotmock-epp` and `ca-byotmock-sms`). No Storage Account, Key Vault, or Log Analytics required.
- **Secrets**: The RSA-2048 private key (`epp-private-key-b64`) and `MOCK_API_KEY` (`mock-api-key`) are stored as Container Apps Secrets.
- **Cost & Latency**: Consumption includes a monthly free grant. Keep `minReplicas: 1` during active testing to avoid cold-start timeouts; scale back to `minReplicas: 0` or delete the Resource Group when idle.

---

## 4. Non-Functional Constraints & Security Boundaries

1. **Strict Timeout & Cold-Start Budget**: Entra ID waits only briefly for BYOT responses (keep provider timeout around `1500ms`–`2000ms`). Cold-starting from 0 replicas (~15–20s) causes Entra to time out and **fall back to Microsoft's built-in SMS**.
2. **Preserve Leading Zeros**: Always treat `otp` as a string (e.g., `"001234"`). Never coerce it to a number or generate a replacement code.
3. **Zero Sensitive Logging**: `byot-epp-server` never logs or returns phone numbers, OTPs, messages, nonces, bearer tokens, private keys, or raw provider responses. The Mock SMS Web Console is strictly for testing when no real carrier is connected.
