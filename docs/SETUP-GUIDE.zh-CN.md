# 配置与部署手册（Setup Guide）

> 🌐 [English](./SETUP-GUIDE.md) | **简体中文**

本文档提供从零开始部署、配置 Microsoft Entra ID BYOT 短信 MFA 以及端到端验证的完整操作步骤，并汇总实测过程中遇到的关键注意事项与排查方法。

---

## 1. 前置条件与权限矩阵

### 1.1 环境要求
- **云环境**：Azure Public Cloud（国际版）下的 **Microsoft Entra workforce 租户**（建议使用独立测试租户，避免影响生产用户）。
- **本地工具**：
  - [PowerShell 7+](https://learn.microsoft.com/powershell/scripting/install/install-powershell)（`pwsh`）
  - [Azure CLI 2.61+](https://learn.microsoft.com/cli/azure/install-azure-cli)（`az`）
  - [Node.js 20+](https://nodejs.org/)（本地运行测试用）

### 1.2 所需角色与权限

| 范围 | 所需角色/权限 | 用途 |
| --- | --- | --- |
| Azure 订阅 | `Owner`（或 `Contributor` + `Role Based Access Control Administrator`） | 创建独立资源组与托管资源 |
| Entra ID | 应用注册权限（如 `Application Developer`） | 创建 BYOT 专用应用注册 |
| Entra ID | **`Privileged Role Administrator`** | 给微软第一方服务主体（`25ec60fa-f18d-41a4-b398-50044c90ce13`）授予 `Epp.Invoke` 和 Graph `Application.Read.All` |
| Entra ID | **`Authentication Policy Administrator`** + 委托权限 `Policy.ReadWrite.AuthenticationMethod` | 通过 Graph Explorer 读写 SMS 认证方法策略 |
| Entra ID | 委托权限 `UserAuthenticationMethod.ReadWrite.All` | 为测试用户绑定手机号 |

> 若租户开启了 PIM，请先激活上述角色后再执行脚本。

---

## 2. 一键部署到 Azure Container Apps

所有云端资源都会集中在**唯一一个独立资源组**中，不依赖 Storage Account 或 Key Vault 公网访问，清理时只需删除该资源组即可。

### 步骤 1：登录测试租户

```powershell
az login
az account show --output table
```

确认当前租户和订阅为目标测试环境。

### 步骤 2：部署 Mock API、BYOT 端点及 Entra 应用配置

```powershell
pwsh .\scripts\Deploy-ContainerApps.ps1 `
    -Location eastus `
    -ResourceGroup rg-byotmock-api `
    -MinReplicas 1
```

脚本会自动完成以下全部工作，并将摘要保存到 `.\epp-output\deployment-summary.json`（已被 `.gitignore` 忽略，不会入库）：
1. 创建 `rg-byotmock-api` 与 Container Apps Environment `cae-byotmock`；
2. 部署 Mock 短信 API（`ca-byotmock-sms`）并生成随机 `MOCK_API_KEY`；
3. 生成 12 个月有效的 RSA-2048 X.509 加密证书（`CN=ExternalPhoneProvider`）；
4. 创建 Entra 应用注册、注册公钥证书与 `Epp.Invoke` 角色；
5. 部署 BYOT `SendOtp` 端点（`ca-byotmock-epp`），私钥和 API Key 均写入 Container Apps Secrets；
6. 将 Entra 应用的 `identifierUris` 绑定为 `api://<BYOT端点域名>/<ApplicationId>`，并授予微软第一方服务主体 `Epp.Invoke` 与 Graph `Application.Read.All`。

### 步骤 3：创建独立测试用户与专用安全组

```powershell
pwsh .\scripts\Setup-TestUser.ps1
```

脚本会创建：
- 测试用户：`byot-sms-test@<默认域名>`（密码保存在 `.\epp-output\test-user.json`）
- 专用安全组：`BYOT-SMS-Test-Users`（**仅包含该测试用户**，确保 SMS 策略隔离不影响其他用户）

### 步骤 4：通过 Graph Explorer 绑定手机号并启用 BYOT 策略

使用管理员账号打开 [Microsoft Graph Explorer](https://developer.microsoft.com/graph/graph-explorer)：

#### 4.1 为测试用户绑定手机号
在 **Modify permissions** 中同意 `UserAuthenticationMethod.ReadWrite.All`，执行：

- **Method**: `POST`
- **URL**: `https://graph.microsoft.com/v1.0/users/<TEST_USER_OBJECT_ID>/authentication/phoneMethods`
- **Body**:
  ```json
  {
    "phoneNumber": "+86 13800138001",
    "phoneType": "mobile"
  }
  ```

#### 4.2 备份现有 SMS 策略
在 **Modify permissions** 中同意 `Policy.Read.AuthenticationMethod`，先执行 `GET` 备份：

- **Method**: `GET`
- **URL**: `https://graph.microsoft.com/beta/policies/authenticationMethodsPolicy/authenticationMethodConfigurations/Sms`

#### 4.3 仅对专用组启用 BYOT SMS MFA
在 **Modify permissions** 中同意 `Policy.ReadWrite.AuthenticationMethod`，执行 `PATCH`：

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

> **重要提示**：
> - 先验证链路可将 `isEvaluationModeEnabled` 设为 `true`（仅验证鉴权和 JWE 解密，不调用 Mock API）；确认通过后再改为 `false` 进入 Live 模式。
> - 如果测试租户尚未强制 MFA，请在 Entra Admin Center → Users → **Per-user MFA** 中仅对 `byot-sms-test` 点击 **Enable**，或为 `BYOT-SMS-Test-Users` 组创建一条要求 MFA 的 Conditional Access 策略。

---

## 3. 端到端验证步骤

1. 打开部署输出的 **Mock 短信接收控制台** `https://<YOUR_MOCK_HOST>/`，输入 `MOCK_API_KEY` 点击 **连接并刷新**。
2. 打开浏览器 **无痕窗口**，访问 `https://myaccount.microsoft.com/`，使用测试账号密码登录。
3. 在 **Verify your identity** 页面点击 **Text +XX XXXXXXXXXXX**。
4. 观察 Mock 控制台：3 秒内应收到完整短信文本与 6 位 OTP（例如 `Use verification code 206932 for Microsoft authentication.`），真实手机**不会**收到微软短信。
5. 复制该 OTP 填回 Entra 登录框并提交，应顺利通过 MFA 进入 **My Account** 页面。
6. （可选）查看 BYOT 容器日志与 Entra 审核日志：
   ```powershell
   az containerapp logs show --name ca-byotmock-epp --resource-group rg-byotmock-api --type console --tail 30 --follow false
   ```
   ```powershell
   az rest --method GET --uri "https://graph.microsoft.com/v1.0/auditLogs/directoryAudits?`$filter=activityDisplayName eq 'ExternalTelephony'&`$top=5"
   ```

### 异常场景模拟（Mock API 内置）
- 目标手机号尾号为 `0000`：Mock API 返回 `status: "BLOCKED"` → BYOT 端点返回 `422 provider_blocked`。
- 目标手机号尾号为 `4290`：Mock API 返回 HTTP `429` → BYOT 端点返回 `429 provider_delivery_failed`。

---

## 4. 常见问题与真实踩坑排查

| 现象 / 报错 | 根因 | 解决方法 |
| --- | --- | --- |
| `PATCH` SMS 策略报 `The tenant is only under trial subscriptions and is not allowed to enable SMS sign-in.` | `includeTargets` 中将 `isUsableForSignIn` 设为了 `true`（该字段表示无密码短信登录，试用租户禁止） | 将 `isUsableForSignIn` 改为 **`false`**（仅开启短信 MFA） |
| 短信仍发到了真实手机，且 Entra 审核日志显示 `ExternalTelephony: AudienceBindingFailed` | Entra 应用注册的 `identifierUris` 未按端点域名绑定 | 将 `identifierUris` 设为 **`api://<端点域名>/<ApplicationId>`**，并确保服务端 JWT `aud` 白名单包含该 URI，等待 30～60 秒缓存刷新 |
| 短信发到真实手机，BYOT 容器日志显示在发起登录时才刚启动 | `minReplicas: 0` 导致容器冷启动耗时 ~17 秒，超过 Entra BYOT 超时限制而自动回退 | 测试期间将 `minReplicas` 设为 **`1`**（或触发登录前先访问 `/health` 预热） |
| Windows PowerShell 5.1 部署后控制台中文乱码 | PS 5.1 的 `Get-Content` 默认非 UTF-8 编码 | 使用 `[IO.File]::ReadAllBytes(...)` 直接读取原始 UTF-8 字节（`scripts/Deploy-ContainerApps.ps1` 已内置修复） |

---

## 5. 可选：切换到阿里云号码认证服务发送真实短信（`aliyun-dypns` Adapter）

`byot-epp-server` 内置了开箱即用、零外部依赖的 **阿里云号码认证服务（`dypnsapi.aliyuncs.com` / `SendSmsVerifyCode`）Adapter**（[`byot-epp-server/adapters/aliyun-dypns.js`](../byot-epp-server/adapters/aliyun-dypns.js)，原生 `ACS3-HMAC-SHA256` 签名），支持将 Entra 生成的原始 OTP（保留前导零）直接发送到中国大陆（`+86`）真实手机，**无需申请企业短信签名资质**。

### 步骤 5.1：在阿里云控制台完成准备
1. 登录 [阿里云号码认证服务控制台](https://dypns.console.aliyun.com/smsServiceOverview)，开通 **短信认证服务**。
2. 购买 **短信认证服务套餐包**（或确保阿里云账户有充足余额）。
3. 进入 **短信认证参数配置 → 赠送签名配置 / 赠送模板配置**，记下已审核通过的赠送签名（例如 `恒创联众`）和赠送模板 Code（例如 `100001`，包含 `${code}` 和 `${min}` 变量）。
   > 说明：控制台概览页「快速测试 → 测试手机号码（最多 5 个）」的限制仅针对网页测试按钮；直接通过 `SendSmsVerifyCode` API 使用赠送签名/模板并配合有效套餐包或余额，即可向**任意中国大陆 11 位手机号**下发真实短信。
4. 前往 **阿里云 RAM 访问控制**，创建一个最小权限的 RAM 子账号（勾选 OpenAPI 调用访问），授予 **`AliyunDypnsFullAccess`** 权限，并保存 `AccessKey ID` 和 `AccessKey Secret`。

### 步骤 5.2：将云端 `ca-byotmock-epp` 切换为 `aliyun-dypns`

将阿里云 AK/SK 存入 Azure Container Apps Secrets 并更新环境变量：

```powershell
# 1. 将阿里云 RAM 密钥写入 Container Apps Secrets
az containerapp secret set `
    --name ca-byotmock-epp `
    --resource-group rg-byotmock-api `
    --secrets "aliyun-access-key-id=<你的阿里云AccessKeyId>" "aliyun-access-key-secret=<你的阿里云AccessKeySecret>"

# 2. 切换 EPP_PROVIDER 为 aliyun-dypns
az containerapp update `
    --name ca-byotmock-epp `
    --resource-group rg-byotmock-api `
    --set-env-vars `
      "EPP_PROVIDER=aliyun-dypns" `
      "EPP_TIMEOUT_MS=2500" `
      "ALIYUN_DYPNS_ENDPOINT=https://dypnsapi.aliyuncs.com" `
      "ALIYUN_SIGN_NAME=<你的赠送签名名称>" `
      "ALIYUN_TEMPLATE_CODE=100001" `
      "ALIYUN_VALID_MINUTES=5" `
      "ALIYUN_ACCESS_KEY_ID=secretref:aliyun-access-key-id" `
      "ALIYUN_ACCESS_KEY_SECRET=secretref:aliyun-access-key-secret"
```

访问 `GET https://<你的BYOT端点域名>/health` 验证返回值包含 `"provider": "aliyun-dypns"` 后，即可用测试账号真机实测收短信登录。

### 步骤 5.3：随时切回 Mock 通道

```powershell
az containerapp update --name ca-byotmock-epp --resource-group rg-byotmock-api --set-env-vars "EPP_PROVIDER=mock"
```

---

## 6. 测试完毕后的清理

- **保留环境但省费用**：将两个容器缩容回 0：
  ```powershell
  az containerapp update -n ca-byotmock-epp -g rg-byotmock-api --min-replicas 0 --output none
  az containerapp update -n ca-byotmock-sms -g rg-byotmock-api --min-replicas 0 --output none
  ```
- **彻底删除所有云资源**：
  ```powershell
  az group delete --name rg-byotmock-api --yes --no-wait
  ```
