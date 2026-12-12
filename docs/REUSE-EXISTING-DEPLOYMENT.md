# 复用已有 Mock 短信 API 的跨租户测试指南

如果你在其他 Entra ID 测试租户中做 BYOT 验证，**无需重新部署 Mock 短信服务**，可以直接复用已经部署好的共享 Mock 短信 API（`ca-byotmock-sms`），只需在自己的租户内一键部署一个轻量的 BYOT `SendOtp` 端点（`ca-byotmock-epp`）即可。

---

## 为什么只需自建 `SendOtp` 端点，而可复用 Mock 短信 API？

- **Mock 短信 API（`ca-byotmock-sms`）与租户无关**：仅通过 `X-API-Key` 鉴权，任何租户都可以直接复用同一个公网 HTTPS 地址与网页控制台。
- **BYOT `SendOtp` 端点（`ca-byotmock-epp`）与租户强绑定**：Entra BYOT 要求在目标租户内存在带 RSA-2048 加密公钥证书（`keyCredentials`）和 `api://<端点域名>/<AppId>`（Audience Binding）的专用应用注册，并由目标租户的微软第一方服务主体通过 `Application.Read.All` 读取公钥及签发单租户 JWT。

---

## 前置准备

1. 向已有环境部署人获取两项共享信息（注意不要将真实密钥提交到 Git）：
   - `SHARED_MOCK_BASE_URL`：已有 Mock 短信服务的根地址（例如 `https://<mock-host>`）
   - `SHARED_MOCK_API_KEY`：访问该 Mock 服务与控制台的 API Key
2. 本地已安装 **PowerShell 7+** 和 **Azure CLI 2.61+**。
3. 目标测试租户账号具备：Azure 订阅 `Owner`（或 `Contributor` + `RBAC Admin`），以及 Entra ID `Application Developer`、`Privileged Role Administrator`、`Authentication Policy Administrator` 角色。

---

## 操作步骤

### 第 1 步：登录你的测试租户

```powershell
az login --tenant "<YOUR_TENANT_ID>"
az account show --output table
```

### 第 2 步：一键部署你租户的 BYOT 端点（直接指向共享 Mock API）

运行 [`scripts/Deploy-ContainerApps.ps1`](../scripts/Deploy-ContainerApps.ps1) 并传入 `-ExistingMockBaseUrl` 和 `-ExistingMockApiKey`：

```powershell
pwsh .\scripts\Deploy-ContainerApps.ps1 `
    -Location eastus `
    -ResourceGroup rg-byotmock-epp `
    -MinReplicas 1 `
    -ExistingMockBaseUrl "https://<SHARED_MOCK_HOST>" `
    -ExistingMockApiKey "<SHARED_MOCK_API_KEY>"
```

脚本会跳过 Mock API 部署，仅在你的独立资源组 `rg-byotmock-epp` 中完成：
1. 生成你租户专属的 RSA-2048 X.509 加密证书（`CN=ExternalPhoneProvider`）；
2. 创建 Entra 应用注册、注册公钥证书与 `Epp.Invoke` 角色；
3. 部署 `ca-byotmock-epp`（将共享 Mock API 地址与 Key 写入配置/Secret）；
4. 绑定 `identifierUris` 为 `api://<你的epp域名>/<你的AppId>`，并授予微软第一方服务主体（`25ec60fa-f18d-41a4-b398-50044c90ce13`）`Epp.Invoke` 与 Graph `Application.Read.All`。

记录输出的 **`BYOT Endpoint URL`** 和 **`BYOT App ClientID`**（也保存在本地 `epp-output/deployment-summary.json`）。

### 第 3 步：创建独立测试用户与专用安全组

```powershell
pwsh .\scripts\Setup-TestUser.ps1
```

记录输出的测试用户 UPN、Object ID、初始密码和专用安全组 `BYOT-SMS-Test-Users` 的 Object ID。

### 第 4 步：在 Graph Explorer 绑定手机号并启用 BYOT 策略

使用你租户的管理员登录 [Microsoft Graph Explorer](https://developer.microsoft.com/graph/graph-explorer)：

1. **绑定测试手机号**（同意 `UserAuthenticationMethod.ReadWrite.All`）：
   - **Method**: `POST`
   - **URL**: `https://graph.microsoft.com/v1.0/users/<TEST_USER_OBJECT_ID>/authentication/phoneMethods`
   - **Body**:
     ```json
     {
       "phoneNumber": "+86 13800138001",
       "phoneType": "mobile"
     }
     ```
2. **仅对专用组启用 BYOT SMS MFA**（先 `GET` 备份原策略，同意 `Policy.ReadWrite.AuthenticationMethod` 后执行 `PATCH`）：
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
         "url": "<你的 BYOT Endpoint URL>",
         "appId": "<你的 BYOT App ClientID>",
         "isEvaluationModeEnabled": false,
         "migrationPercentage": 100
       }
     }
     ```
3. 如果租户未全局强制 MFA，在 Entra Admin Center → **Users** → **Per-user MFA** 中仅对该测试用户点击 **Enable**。

### 第 5 步：端到端登录验证

1. 打开共享的 **Mock 短信接收控制台** `https://<SHARED_MOCK_HOST>/`，输入 `SHARED_MOCK_API_KEY` 并点击 **连接并刷新**。
2. 打开浏览器 **无痕窗口**，访问 `https://myaccount.microsoft.com/`，用测试账号登录并点击 **Text +XX XXXXXXXXXXX**。
3. 3 秒内，在共享 Mock 控制台按你绑定的手机号找到刚收到的 6 位 OTP 验证码，复制填回登录页即可完成完整 BYOT 短信 MFA 登录（多人同时测试时按手机号区分，请勿点“清空记录”）。

---

## 测试完毕清理

```powershell
az group delete --name rg-byotmock-epp --yes --no-wait
```
