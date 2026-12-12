# 复用已部署的 BYOT 与 Mock 短信环境测试指南

如果你（或团队其他成员）不想重新部署一套新的 Mock 短信服务和 BYOT 端点，可以直接复用已经部署好的云端环境进行测试。

根据你所在租户的不同，分为以下两种场景：

| 场景 | 是否需要 Azure 订阅 | 是否需要部署新资源 | 推荐度 |
| --- | --- | --- | --- |
| **场景一：在同一个 Entra ID 测试租户内复用** | 不需要 | 不需要（0 部署） | 最简单，3 分钟上手 |
| **场景二：在其他 Entra ID 租户复用已有 Mock 短信 API** | 需要（仅部署 BYOT 端点） | 只需部署 `ca-byotmock-epp` | 跨租户推荐 |

> **安全提示**：本文档不包含真实的 `MOCK_API_KEY` 和测试密码，请向环境部署人获取以下共享信息（可在部署人本地的 `epp-output/deployment-summary.json` 中找到）：
> - `MOCK_CONSOLE_URL`：Mock 短信接收控制台地址（例如 `https://<mock-host>/`）
> - `MOCK_SMS_URL`：`https://<mock-host>/api/sms`
> - `MOCK_VOICE_URL`：`https://<mock-host>/api/voice`
> - `MOCK_API_KEY`：访问 Mock 控制台和发短信接口的密钥
> - *(仅场景一需要)* `BYOT_TEST_GROUP_ID`：已配置在 SMS 策略 `includeTargets` 中的专用测试组 ID

---

## 场景一：同一 Entra ID 租户内直接复用（0 部署）

如果你们使用**同一个 Entra ID 测试租户**，BYOT 应用、加密证书、微软第一方服务主体权限和 SMS 认证方法策略都已经配置完毕，新测试人员只需 **3 步**即可直接测通。

### 第 1 步：把你的测试账号加入专用安全组

将你要测试的 Entra 用户加入已配置在 SMS 策略中的专用安全组 `BYOT-SMS-Test-Users`（避免影响租户内其他用户）：

- **方式 A（Entra Admin Center）**：
  打开 [Microsoft Entra admin center](https://entra.microsoft.com) → **Groups** → 搜索 `BYOT-SMS-Test-Users` → **Members** → **Add members**，添加你的测试用户。
- **方式 B（Azure CLI）**：
  ```powershell
  az ad group member add --group "<BYOT_TEST_GROUP_ID>" --member-id "<YOUR_TEST_USER_OBJECT_ID>"
  ```

### 第 2 步：给你的测试账号绑定手机号（并确保触发 MFA）

1. 打开 [Microsoft Graph Explorer](https://developer.microsoft.com/graph/graph-explorer)（使用租户管理员登录）。
2. 在 **Modify permissions** 中同意 `UserAuthenticationMethod.ReadWrite.All`。
3. 执行以下请求绑定手机号（真实手机号或任意合法 E.164 测试号码均可，短信会被 Mock API 拦截，不会发到手机）：
   - **Method**: `POST`
   - **URL**: `https://graph.microsoft.com/v1.0/users/<YOUR_TEST_USER_OBJECT_ID>/authentication/phoneMethods`
   - **Body**:
     ```json
     {
       "phoneNumber": "+86 13800138001",
       "phoneType": "mobile"
     }
     ```
4. 确认该测试用户会触发 MFA：如果租户未全局强制 MFA，在 Entra Admin Center → **Users** → **Per-user MFA** 中仅对该测试用户点击 **Enable**。

### 第 3 步：打开共享 Mock 控制台并登录测试

1. 确认两个容器处于运行状态（若此前为了省费被缩容到 `minReplicas: 0`，先打开一次 `https://<epp-host>/health` 和 `https://<mock-host>/health` 唤醒，或请部署人保持 `minReplicas: 1`）。
2. 浏览器打开共享的 **Mock 短信接收控制台** `https://<mock-host>/`，输入部署人提供的 `MOCK_API_KEY`，点击 **连接并刷新**。
3. 打开浏览器 **无痕窗口**，访问 `https://myaccount.microsoft.com/`，使用你的测试账号登录。
4. 在 **Verify your identity** 页面选择 **Text +XX XXXXXXXXXXX**。
5. 3 秒内，Mock 控制台会显示发往你手机号的完整短信与 6 位 OTP 验证码；点 **复制** 填回登录框提交即可完成端到端 MFA 登录。

> **多人同时测试提示**：Mock 控制台展示最近 100 条收到的短信，多人同时测试时直接按卡片上的**目标手机号（`to`）**区分自己的验证码即可，不要点击“清空记录”影响他人。

---

## 场景二：不同 Entra ID 租户复用已有 Mock 短信 API

如果你在**另一个 Entra ID 租户（租户 B）**测试，可以**直接复用现有的 Mock 短信 API（`ca-byotmock-sms`）**，无需再部署任何 Mock 短信服务。

### 为什么不能直接跨租户共用 `ca-byotmock-epp`？

- Entra BYOT 要求 `telecomProviderSettings.appId` 是目标租户内带有加密公钥证书（`keyCredentials`）和 `api://<endpoint-host>/<appId>`（Audience Binding）的应用注册，微软第一方服务主体会通过 `Application.Read.All` 读取该应用的公钥证书。
- 同时 `ca-byotmock-epp` 默认仅信任单租户（`EPP_TENANT_ID`）签发的 JWT。
- 因此跨租户测试时，**标准且最稳妥的做法是：共享同一个 `ca-byotmock-sms`，每个测试租户各自部署一个独立的轻量 `ca-byotmock-epp`**。

### 操作步骤（租户 B）

#### 第 1 步：登录租户 B

```powershell
az login --tenant "<TENANT_B_ID>"
az account show --output table
```

#### 第 2 步：部署租户 B 专属的 `ca-byotmock-epp` 并指向共享 Mock API

1. 在租户 B 中创建独立资源组和 Container Apps Environment：
   ```powershell
   $rg = 'rg-byotmock-b'
   $loc = 'eastus'
   az group create -n $rg -l $loc --output none
   az containerapp env create -n cae-byotmock-b -g $rg -l $loc --logs-destination none --output none
   ```
2. 按 [`scripts/Deploy-ContainerApps.ps1`](../scripts/Deploy-ContainerApps.ps1) 第 4～6 步的流程（在租户 B 中）：
   - 生成租户 B 自己的 RSA-2048 X.509 加密证书（`CN=ExternalPhoneProvider`）；
   - 创建租户 B 的 Entra 应用注册、注册公钥证书与 `Epp.Invoke` 角色；
   - 部署 `byot-epp-server/server.js` 为 `ca-byotmock-epp`，环境变量中把 `EPP_SMS_ENDPOINT`、`EPP_VOICE_ENDPOINT` 和 Secret `mock-api-key` 直接指向**共享的 `ca-byotmock-sms` 地址与 `MOCK_API_KEY`**；
   - 绑定租户 B 应用的 `identifierUris` 为 `api://<租户B的epp域名>/<租户B的AppId>`，并授予租户 B 的微软第一方服务主体（`25ec60fa-f18d-41a4-b398-50044c90ce13`）`Epp.Invoke` 和 Graph `Application.Read.All`。

#### 第 3 步：在租户 B 配置测试用户与 SMS 策略

1. 运行 `pwsh .\scripts\Setup-TestUser.ps1` 在租户 B 创建独立测试用户与专用组；
2. 在 Graph Explorer（登录租户 B 管理员）中：
   - `POST /v1.0/users/<USER_ID>/authentication/phoneMethods` 为测试用户绑定手机号；
   - `PATCH /beta/policies/authenticationMethodsPolicy/authenticationMethodConfigurations/Sms`（`isUsableForSignIn: false`），将 `telecomProviderSettings.url` 和 `appId` 指向租户 B 的 `ca-byotmock-epp`；
3. 打开共享的 **Mock 短信接收控制台** `https://<mock-host>/`（输入共享的 `MOCK_API_KEY`），在无痕窗口登录租户 B 测试账号即可实时看到验证码并完成 MFA 登录！
