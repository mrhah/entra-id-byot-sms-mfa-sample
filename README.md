# Microsoft Entra ID BYOT (Bring Your Own Telephony) SMS MFA + Mock SMS Provider

> 🌐 **English** | [简体中文](./README.zh-CN.md)

## Background

For security reasons (moving toward phishing-resistant passkeys by default), Microsoft is **retiring Microsoft-provided SMS and voice MFA delivery** in Microsoft Entra ID:
- **September 1, 2026**: Passkeys become the default authentication experience and are automatically enabled for users with SMS or voice enabled.
- **February 1, 2027**: Microsoft-provided SMS and voice delivery retires for all users (except Global Administrators and external users).
- **July 1, 2027**: Microsoft-provided SMS and voice delivery retires for Global Administrators and external users.

If your organization still needs **SMS or voice MFA** due to compliance, regional, or business requirements — and wants to deliver OTPs through **your own SMS/telephony provider** — you can integrate your provider via **BYOT (Bring Your Own Telephony)**.

**This repository provides end-to-end sample code** demonstrating how to implement and test Microsoft Entra ID BYOT, including a complete `SendOtp` gateway (JWT verification, Audience Binding, JWE decryption) and a Mock SMS Provider API so you can validate the full sign-in flow even before onboarding a real carrier.

**Official Microsoft references:**
- [Passkeys by default and retirement of Microsoft-provided SMS and voice authentication](https://learn.microsoft.com/en-us/entra/identity/authentication/concept-sms-voice-retirement)
- [Choose your own telephony provider for SMS and voice authentication](https://learn.microsoft.com/en-us/entra/identity/authentication/concept-telephony-providers)
- [Set up SMS and voice with your own telephony provider by using APIs (BYOT)](https://learn.microsoft.com/en-us/entra/identity/authentication/bring-your-own-telephony-set-up)

---

## Live End-to-End Demo

See the full flow in action: **Entra ID Sign-in → Select SMS MFA (BYOT) → Receive OTP in Mock SMS Console → Verify & Sign in** *(tenant domain and phone number redacted)*:

https://github.com/user-attachments/assets/3bb3b993-1393-4884-8d65-c2ae74e60535

---

## What's Included

A complete, end-to-end verified **Microsoft Entra ID BYOT (Bring Your Own Telephony)** implementation for SMS/Voice MFA testing, including:

1. **Mock SMS Provider API ([`mock-sms-api/`](./mock-sms-api/))**: Zero-dependency Node.js service with constant-time API key authentication, a live OTP Web Console (English default with one-click `EN / 中文` toggle), and built-in failure simulation (`BLOCKED` → `422`, throttling → `429`).
2. **BYOT `SendOtp` Endpoint & Pluggable Provider Adapters ([`byot-epp-server/`](./byot-epp-server/))**: Implements the full Microsoft Entra ID BYOT contract — Entra JWKS `RS256` verification, `Epp.Invoke` role & Microsoft first-party caller validation, Audience Binding validation, `RSA-OAEP-256` + `A256GCM` compact JWE decryption, and Evaluation/Live modes — with two built-in zero-dependency adapters selectable via `EPP_PROVIDER`:
   - **`mock`** ([`adapters/mock.js`](./byot-epp-server/adapters/mock.js)): Default adapter for zero-cost testing against `mock-sms-api`.
   - **`aliyun-dypns`** ([`adapters/aliyun-dypns.js`](./byot-epp-server/adapters/aliyun-dypns.js)): Real SMS delivery sample using **Alibaba Cloud Phone Number Verification Service (`SendSmsVerifyCode` / `ACS3-HMAC-SHA256`)** — delivers Entra's original OTP to China mainland mobile numbers without enterprise SMS signature approval.
   - Easily extensible: add any custom carrier (Twilio, Tencent Cloud, Infobip, etc.) by dropping a new file in [`byot-epp-server/adapters/`](./byot-epp-server/adapters/) and registering it in [`adapters/index.js`](./byot-epp-server/adapters/index.js).
3. **One-Command Deployment & Test Isolation Scripts ([`scripts/`](./scripts/))**: Deploys everything into a single dedicated Resource Group on **Azure Container Apps Consumption** (no public Storage or Key Vault dependency, minimal cost), generates the RSA-2048 encryption certificate, configures the Entra App Registration & first-party permissions, and provisions an isolated test user + security group.

---

## Project Structure

```text
entra-byot-sms-mock/
├── README.md                          # Overview & Quick Start (English)
├── README.zh-CN.md                    # Overview & Quick Start (简体中文)
├── docs/
│   ├── ARCHITECTURE.md                # Architecture, security model & protocol contract (English)
│   ├── ARCHITECTURE.zh-CN.md          # Architecture (简体中文)
│   ├── SETUP-GUIDE.md                 # End-to-end setup, Graph API & troubleshooting (English)
│   └── SETUP-GUIDE.zh-CN.md           # Setup Guide (简体中文)
├── mock-sms-api/
│   ├── package.json
│   ├── server.js                      # Mock SMS/Voice API + bilingual Web Console
│   └── test/server.test.js            # Mock API unit tests
├── byot-epp-server/
│   ├── package.json
│   ├── server.js                      # BYOT POST /api/SendOtp core (JWT, JWE, adapter routing)
│   ├── adapters/
│   │   ├── index.js                   # Pluggable SMS provider adapter registry (EPP_PROVIDER)
│   │   ├── mock.js                    # Mock SMS Provider adapter (default)
│   │   └── aliyun-dypns.js            # Alibaba Cloud DYPNS (SendSmsVerifyCode) adapter
│   └── test/server.test.js            # End-to-end JWE decryption & adapter tests
└── scripts/
    ├── Deploy-ContainerApps.ps1       # Deploy Mock API + BYOT endpoint + Entra setup
    └── Setup-TestUser.ps1             # Create isolated test user & dedicated security group
```

---

## Quick Start

### 1. Run Local Unit & End-to-End Tests

Requires **Node.js 20+** (no third-party runtime npm dependencies):

```powershell
# Run Mock SMS API tests
node --test .\mock-sms-api\test\server.test.js

# Run BYOT SendOtp JWE decryption + Mock API forwarding tests
node --test .\byot-epp-server\test\server.test.js
```

### 2. Deploy to a Test Tenant (Azure Container Apps)

Requires **PowerShell 7+** and **Azure CLI 2.61+**:

```powershell
# 1. Sign in to your target test Entra tenant
az login

# 2. Deploy Mock SMS API + BYOT SendOtp endpoint + Entra app/certificate/permissions
pwsh .\scripts\Deploy-ContainerApps.ps1 -Location eastus -ResourceGroup rg-byotmock-api -MinReplicas 1

# 3. Create an isolated test user & dedicated security group (SMS MFA scoped to this user only)
pwsh .\scripts\Setup-TestUser.ps1
```

Then follow the [Setup Guide](./docs/SETUP-GUIDE.md) in Microsoft Graph Explorer to:
1. Register a phone number on the test user;
2. `PATCH` the SMS authentication method policy scoped to the dedicated security group (with `isUsableForSignIn: false`).

---

## Documentation

- **[Architecture (`docs/ARCHITECTURE.md`)](./docs/ARCHITECTURE.md)** ([中文版](./docs/ARCHITECTURE.zh-CN.md)): End-to-end sequence diagram, JWT & Audience Binding verification, JWE decryption details, Azure Container Apps hosting design, and security boundaries.
- **[Setup Guide (`docs/SETUP-GUIDE.md`)](./docs/SETUP-GUIDE.md)** ([中文版](./docs/SETUP-GUIDE.zh-CN.md)): Required permissions matrix, one-command deployment, Graph API policy templates, end-to-end verification steps, and real-world troubleshooting.
