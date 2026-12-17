# Microsoft Entra ID BYOT (Bring Your Own Telephony) SMS MFA + Mock 短信网关

> 🌐 [English](./README.md) | **简体中文**

## 项目背景

出于安全性考虑（全面转向抗钓鱼的 Passkeys 作为默认认证方式），微软将在 Microsoft Entra ID 中**逐步下线微软自带的 SMS 短信与语音 MFA 下发服务**：
- **2026 年 9 月 1 日**：Passkeys 成为默认认证体验，并为已启用 SMS/语音的用户自动开启。
- **2027 年 2 月 1 日**：对除全局管理员和外部用户外的所有用户下线微软自带的 SMS 和语音下发通道。
- **2027 年 7 月 1 日**：对全局管理员和外部用户下线微软自带的 SMS 和语音下发通道。

如果企业因合规、区域或业务场景要求，**后续依然希望保留 SMS 短信 MFA 验证，并且希望接入自己的短信供应商**，则可以通过微软提供的 **BYOT（Bring Your Own Telephony）** 架构对接自有短信网关。

**本项目就是一套可端到端运行的示例代码（Sample Code）**，完整演示如何实现这一目标——涵盖 Entra ID BYOT 所需的 `SendOtp` 网关（JWT 验签、Audience Binding、JWE 解密）以及可直接用于联调的 Mock 短信供应商 API，方便在尚未接入真实运营商前跑通全流程，并在后续平滑替换为真实短信商 API。

**微软官方参考文档：**
- [Passkeys by default and retirement of Microsoft-provided SMS and voice authentication](https://learn.microsoft.com/en-us/entra/identity/authentication/concept-sms-voice-retirement)
- [Choose your own telephony provider for SMS and voice authentication](https://learn.microsoft.com/en-us/entra/identity/authentication/concept-telephony-providers)
- [Set up SMS and voice with your own telephony provider by using APIs (BYOT)](https://learn.microsoft.com/en-us/entra/identity/authentication/bring-your-own-telephony-set-up)

---

## 端到端效果演示（Demo）

完整展示：**Entra ID 账号登录 → 选择 SMS MFA（走 BYOT 通道）→ Mock 短信控制台实时收到 OTP → 输入验证码完成登录** *（Tenant 域名与手机号已脱敏打码）*：

https://github.com/user-attachments/assets/3bb3b993-1393-4884-8d65-c2ae74e60535

---

## 项目包含内容

本项目提供一套完整、可端到端验证的 **Microsoft Entra ID BYOT（自带短信/语音供应商）** 实现，包含：

1. **Mock 短信供应商 API（[`mock-sms-api/`](./mock-sms-api/)）**：零外部依赖的 Node.js 服务，内置 API Key 鉴权、实时双语（默认英文 / 一键切中文）OTP 网页控制台，以及异常场景模拟（风控拦截 `422`、限流 `429`）。
2. **BYOT `SendOtp` 端点与可插拔供应商 Adapter（[`byot-epp-server/`](./byot-epp-server/)）**：完整实现微软 Entra ID BYOT 契约（Entra JWKS RS256 验签、`Epp.Invoke` 角色与第一方调用方校验、Audience Binding 校验、`RSA-OAEP-256` + `A256GCM` JWE 解密、Evaluation/Live 双模式），内置两套零外部依赖的 Adapter，通过环境变量 `EPP_PROVIDER` 一键切换：
   - **`mock`**（[`adapters/mock.js`](./byot-epp-server/adapters/mock.js)）：默认测试适配器，对接本项目的 Mock 短信 API。
   - **`aliyun-dypns`**（[`adapters/aliyun-dypns.js`](./byot-epp-server/adapters/aliyun-dypns.js)）：**阿里云号码认证服务（`SendSmsVerifyCode` / 原生 `ACS3-HMAC-SHA256` 签名）真实短信通道示例**——免企业签名报备即可直接将微软生成的 OTP 下发至中国大陆真实手机。
   - 易于扩展：如需接入腾讯云、Twilio、Infobip 等其他短信商，只需在 [`byot-epp-server/adapters/`](./byot-epp-server/adapters/) 下新增一个文件并在 [`adapters/index.js`](./byot-epp-server/adapters/index.js) 注册即可。
3. **一键部署与隔离脚本（[`scripts/`](./scripts/)）**：在单一独立资源组内通过 **Azure Container Apps Consumption** 完成部署（免 Storage/KeyVault 公网依赖、极低成本），自动签发 RSA-2048 加密证书、配置 Entra 应用注册与第一方服务主体授权，并创建独立测试用户与专用安全组。

---

## 目录结构

```text
entra-byot-sms-mock/
├── README.md                          # 项目总览与快速开始
├── docs/
│   ├── ARCHITECTURE.md                # 详细架构说明、安全模型与协议契约
│   └── SETUP-GUIDE.md                 # 详细配置部署手册、Graph API 配置与常见坑排查
├── mock-sms-api/
│   ├── package.json
│   ├── server.js                      # Mock 短信/语音 API + Web 控制台
│   └── test/server.test.js            # Mock API 单元测试
├── byot-epp-server/
│   ├── package.json
│   ├── server.js                      # BYOT POST /api/SendOtp 核心层（JWT、JWE 与 Adapter 路由）
│   ├── adapters/
│   │   ├── index.js                   # 可插拔短信供应商 Adapter 注册表（EPP_PROVIDER）
│   │   ├── mock.js                    # Mock 短信供应商 Adapter（默认）
│   │   └── aliyun-dypns.js            # 阿里云号码认证服务（SendSmsVerifyCode）Adapter
│   └── test/server.test.js            # 端到端 JWE 加解密与 Adapter 测试
└── scripts/
    ├── Deploy-ContainerApps.ps1       # 一键部署 Mock API + BYOT 端点 + Entra 配置
    └── Setup-TestUser.ps1             # 创建独立测试用户与专用安全组
```

---

## 快速开始

### 1. 本地运行测试

需要 **Node.js 20+**（无任何第三方 npm 运行时依赖）：

```powershell
# 运行 Mock 短信 API 测试
node --test .\mock-sms-api\test\server.test.js

# 运行 BYOT SendOtp 端到端 JWE 解密 + Mock 转发测试
node --test .\byot-epp-server\test\server.test.js
```

### 2. 部署到测试租户（Azure Container Apps 方案）

需要 **PowerShell 7+** 和 **Azure CLI 2.61+**：

```powershell
# 1. 登录目标测试 Entra 租户
az login

# 2. 一键部署 Mock API + BYOT SendOtp 端点 + Entra 应用/证书/第一方权限
pwsh .\scripts\Deploy-ContainerApps.ps1 -Location eastus -ResourceGroup rg-byotmock-api -MinReplicas 1

# 3. 创建独立测试用户与专用安全组（仅对该测试用户启用 SMS MFA）
pwsh .\scripts\Setup-TestUser.ps1
```

随后按 [配置与部署手册](./docs/SETUP-GUIDE.zh-CN.md) 在 Microsoft Graph Explorer 中完成：
1. 为测试用户绑定手机号；
2. 仅针对专用安全组 `PATCH` 启用 BYOT SMS 认证方法策略（注意 `isUsableForSignIn` 设为 `false`）。

---

## 文档导航

- **[架构说明（ARCHITECTURE.zh-CN.md）](./docs/ARCHITECTURE.zh-CN.md)**：端到端调用时序、JWT 鉴权与 Audience Binding、JWE 加解密细节、托管架构与安全红线。
- **[配置与部署手册（SETUP-GUIDE.zh-CN.md）](./docs/SETUP-GUIDE.zh-CN.md)**：前置权限矩阵、Container Apps 一键部署流程、Graph API 配置模板、端到端验证步骤与真实踩坑排查。
