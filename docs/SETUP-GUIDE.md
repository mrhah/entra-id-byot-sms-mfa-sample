# Setup & Deployment Guide

> 🌐 **English** | [简体中文](./SETUP-GUIDE.zh-CN.md)

This guide walks through deploying the Mock SMS API and BYOT `SendOtp` endpoint, configuring Microsoft Entra ID, isolating a dedicated test user, and verifying end-to-end SMS MFA delivery.

---

## 1. Prerequisites & Permissions

### 1.1 Environment
- **Cloud**: **Microsoft Entra workforce tenant** in **Azure Public Cloud** (use a dedicated test tenant to avoid impacting production users).
- **Local Tools**:
  - [PowerShell 7+](https://learn.microsoft.com/powershell/scripting/install/install-powershell) (`pwsh`)
  - [Azure CLI 2.61+](https://learn.microsoft.com/cli/azure/install-azure-cli) (`az`)
  - [Node.js 20+](https://nodejs.org/) (for local unit tests)

### 1.2 Required Roles & Permissions

| Scope | Required Access | Purpose |
| --- | --- | --- |
| Azure Subscription | `Owner` (or `Contributor` + `Role Based Access Control Administrator`) | Create the dedicated Resource Group and Container Apps |
| Entra ID | Application registration permission (e.g., `Application Developer`) | Create the dedicated BYOT App Registration |
| Entra ID | **`Privileged Role Administrator`** | Grant Microsoft's first-party SP (`25ec60fa-f18d-41a4-b398-50044c90ce13`) `Epp.Invoke` and Graph `Application.Read.All` |
| Entra ID | **`Authentication Policy Administrator`** + delegated `Policy.ReadWrite.AuthenticationMethod` | Read and update the SMS authentication method policy via Graph Explorer |
| Entra ID | Delegated `UserAuthenticationMethod.ReadWrite.All` | Register a phone number on the test user |

> Activate eligible PIM roles before running the scripts.

---

## 2. One-Command Deployment to Azure Container Apps

All cloud resources are isolated inside **one single Resource Group** so cleanup is a single command.

### Step 1: Sign In to Your Test Tenant

```powershell
az login
az account show --output table
```

### Step 2: Deploy Mock SMS API, BYOT Endpoint & Entra Configuration

```powershell
pwsh .\scripts\Deploy-ContainerApps.ps1 `
    -Location eastus `
    -ResourceGroup rg-byotmock-api `
    -MinReplicas 1
```

This script automatically:
1. Creates Resource Group `rg-byotmock-api` and Container Apps Environment `cae-byotmock`;
2. Deploys the Mock SMS API (`ca-byotmock-sms`) with a randomly generated `MOCK_API_KEY`;
3. Generates a 12-month RSA-2048 X.509 encryption certificate (`CN=ExternalPhoneProvider`);
4. Creates the Entra App Registration, uploads the public certificate, and adds the `Epp.Invoke` app role;
5. Deploys the BYOT `SendOtp` endpoint (`ca-byotmock-epp`) storing the private key and API key as Container Apps Secrets;
6. Sets `identifierUris` to `api://<endpoint-host>/<appId>` (Audience Binding) and grants Microsoft's first-party SP `Epp.Invoke` and Graph `Application.Read.All`.

All outputs are saved locally to `.\epp-output\deployment-summary.json` (git-ignored).

### Step 3: Create an Isolated Test User & Dedicated Security Group

```powershell
pwsh .\scripts\Setup-TestUser.ps1
```

Creates:
- Test user: `byot-sms-test@<default-domain>` (credentials saved to `.\epp-output\test-user.json`, git-ignored)
- Security group: `BYOT-SMS-Test-Users` (contains **only** this test user)

### Step 4: Bind Phone Number & Enable BYOT SMS Policy in Graph Explorer

Sign in to [Microsoft Graph Explorer](https://developer.microsoft.com/graph/graph-explorer) as your test tenant administrator:

#### 4.1 Register a Phone Number on the Test User
Consent to `UserAuthenticationMethod.ReadWrite.All` under **Modify permissions**:

- **Method**: `POST`
- **URL**: `https://graph.microsoft.com/v1.0/users/<TEST_USER_OBJECT_ID>/authentication/phoneMethods`
- **Body**:
  ```json
  {
    "phoneNumber": "+1 4255550199",
    "phoneType": "mobile"
  }
  ```

#### 4.2 Back Up the Current SMS Policy
Consent to `Policy.Read.AuthenticationMethod` and run `GET`:

- **Method**: `GET`
- **URL**: `https://graph.microsoft.com/beta/policies/authenticationMethodsPolicy/authenticationMethodConfigurations/Sms`

#### 4.3 Enable BYOT SMS MFA Scoped Only to the Test Group
Consent to `Policy.ReadWrite.AuthenticationMethod` and run `PATCH`:

- **Method**: `PATCH`
- **URL**: `https://graph.microsoft.com/beta/policies/authenticationMethodsPolicy/authenticationMethodConfigurations/Sms`
- **Body**:
  ```json
  {
    "@odata.type": "#microsoft.graph.smsAuthenticationMethodConfiguration",
    "state": "enabled",
    "includeTargets": [
      {
        "targetType": "group",
        "id": "<BYOT_TEST_GROUP_OBJECT_ID>",
        "isRegistrationRequired": false,
        "isUsableForSignIn": false
      }
    ],
    "telecomProviderSettings": {
      "url": "https://<YOUR_BYOT_EPP_HOST>/api/SendOtp",
      "appId": "<YOUR_BYOT_APP_CLIENT_ID>",
      "isEvaluationModeEnabled": false,
      "migrationPercentage": 100
    }
  }
  ```

> **Tips**:
> - Set `isEvaluationModeEnabled: true` first if you want to validate JWT authentication + JWE decryption without calling the Mock SMS API, then switch to `false` for live delivery.
> - If MFA is not enforced globally in your test tenant, enable **Per-user MFA** for `byot-sms-test` only (Entra Admin Center → Users → Per-user MFA), or add a Conditional Access policy targeting `BYOT-SMS-Test-Users`.

---

## 3. End-to-End Verification

1. Open the **Mock SMS Web Console** (`https://<YOUR_MOCK_HOST>/`), paste `MOCK_API_KEY`, and click **Connect & Refresh** (top-right button toggles `EN / 中文`).
2. In an **InPrivate / Incognito** browser window, go to `https://myaccount.microsoft.com/` and sign in as `byot-sms-test`.
3. On **Verify your identity**, select **Text +XX XXXXXXXXXXX**.
4. Within 3 seconds, the Mock Console displays the full Microsoft SMS text and 6-digit OTP (no real carrier SMS is sent).
5. Click **Copy**, paste the OTP into the Entra sign-in prompt, and verify you land on **My Account**.
6. *(Optional)* Inspect container logs and Entra Audit Logs:
   ```powershell
   az containerapp logs show --name ca-byotmock-epp --resource-group rg-byotmock-api --type console --tail 30 --follow false
   ```
   ```powershell
   az rest --method GET --uri "https://graph.microsoft.com/v1.0/auditLogs/directoryAudits?`$filter=activityDisplayName eq 'ExternalTelephony'&`$top=5"
   ```

### Built-In Error Simulation (Mock API)
- Phone numbers ending in `0000` → Mock API returns `status: "BLOCKED"` → BYOT returns `422 provider_blocked`.
- Phone numbers ending in `4290` → Mock API returns HTTP `429` → BYOT returns `429 provider_delivery_failed`.

---

## 4. Troubleshooting

| Symptom / Error | Root Cause | Fix |
| --- | --- | --- |
| `PATCH` returns `The tenant is only under trial subscriptions and is not allowed to enable SMS sign-in.` | `isUsableForSignIn` was set to `true` (passwordless SMS sign-in, blocked on trial tenants) | Set `isUsableForSignIn` to **`false`** (SMS MFA only) |
| SMS falls back to real carrier; Audit Logs show `ExternalTelephony: AudienceBindingFailed` | App Registration `identifierUris` is not bound to the endpoint host | Set `identifierUris` to **`api://<endpoint-host>/<ApplicationId>`**, ensure `EPP_IDENTIFIER_URI` matches, wait 30–60s for cache refresh |
| SMS falls back to real carrier; container logs show replica just started | `minReplicas: 0` caused a ~17s cold start, exceeding Entra's timeout | Set `minReplicas: 1` during testing (or hit `/health` right before signing in) |
| Garbled Chinese characters in Web Console when deploying from Windows PowerShell 5.1 | PS 5.1 `Get-Content` defaults to non-UTF-8 encoding | Read raw bytes with `[IO.File]::ReadAllBytes(...)` (already built into `scripts/Deploy-ContainerApps.ps1`) |

---

## 5. Optional: Switch to Real SMS Delivery via Alibaba Cloud DYPNS (`aliyun-dypns` Adapter)

`byot-epp-server` includes a ready-to-use, zero-dependency adapter ([`byot-epp-server/adapters/aliyun-dypns.js`](../byot-epp-server/adapters/aliyun-dypns.js)) for **Alibaba Cloud Phone Number Verification Service (`dypnsapi.aliyuncs.com` / `SendSmsVerifyCode`)** signed with native `ACS3-HMAC-SHA256`. It forwards Entra's original OTP (preserving leading zeros) to real China mainland (`+86`) mobile numbers without requiring enterprise SMS signature approval.

### Step 5.1: Prepare Alibaba Cloud Console
1. Sign in to the [Alibaba Cloud Phone Number Verification Service (DYPNS) Console](https://dypns.console.aliyun.com/smsServiceOverview) and activate **SMS Verification Service (短信认证服务)**.
2. Purchase an **SMS Verification Service Package (短信认证服务套餐包)** or ensure your Alibaba Cloud account has sufficient balance.
3. Under **SMS Verification Parameter Configuration → Complimentary Signatures & Templates (赠送签名配置 / 赠送模板配置)**, note an approved complimentary `SignName` (e.g., `恒创联众`) and `TemplateCode` (e.g., `100001`, which uses `${code}` and `${min}`).
   > Note: The "Test Phone Numbers" whitelist on the console Overview page applies only to the web "Quick Test" button. Calling the `SendSmsVerifyCode` API with an approved complimentary signature/template and a valid package delivers to any valid China mainland 11-digit mobile number.
4. In **Alibaba Cloud RAM Console**, create a least-privilege RAM user with **OpenAPI Access**, attach the `AliyunDypnsFullAccess` policy, and save its `AccessKey ID` and `AccessKey Secret`.

### Step 5.2: Switch `ca-byotmock-epp` to `aliyun-dypns`

Store the Alibaba Cloud credentials as Container Apps Secrets and update the environment variables:

```powershell
# 1. Add Alibaba Cloud RAM credentials as Container Apps Secrets
az containerapp secret set `
    --name ca-byotmock-epp `
    --resource-group rg-byotmock-api `
    --secrets "aliyun-access-key-id=<YOUR_ALIYUN_ACCESS_KEY_ID>" "aliyun-access-key-secret=<YOUR_ALIYUN_ACCESS_KEY_SECRET>"

# 2. Switch EPP_PROVIDER to aliyun-dypns
az containerapp update `
    --name ca-byotmock-epp `
    --resource-group rg-byotmock-api `
    --set-env-vars `
      "EPP_PROVIDER=aliyun-dypns" `
      "EPP_TIMEOUT_MS=2500" `
      "ALIYUN_DYPNS_ENDPOINT=https://dypnsapi.aliyuncs.com" `
      "ALIYUN_SIGN_NAME=<YOUR_SIGN_NAME>" `
      "ALIYUN_TEMPLATE_CODE=100001" `
      "ALIYUN_VALID_MINUTES=5" `
      "ALIYUN_ACCESS_KEY_ID=secretref:aliyun-access-key-id" `
      "ALIYUN_ACCESS_KEY_SECRET=secretref:aliyun-access-key-secret"
```

Verify the active provider via `GET https://<YOUR_BYOT_EPP_HOST>/health` — it should return `"provider": "aliyun-dypns"`.

### Step 5.3: Switch Back to `mock` Anytime

```powershell
az containerapp update --name ca-byotmock-epp --resource-group rg-byotmock-api --set-env-vars "EPP_PROVIDER=mock"
```

---

## 6. Cleanup

- **Scale to zero when idle**:
  ```powershell
  az containerapp update -n ca-byotmock-epp -g rg-byotmock-api --min-replicas 0 --output none
  az containerapp update -n ca-byotmock-sms -g rg-byotmock-api --min-replicas 0 --output none
  ```
- **Delete all deployed Azure resources**:
  ```powershell
  az group delete --name rg-byotmock-api --yes --no-wait
  ```
