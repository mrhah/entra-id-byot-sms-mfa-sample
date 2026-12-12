# Microsoft Entra ID BYOT (Bring Your Own Telephony) SMS MFA + Mock 短信网关

本项目提供一套完整、可端到端验证的 **Microsoft Entra ID BYOT（自带短信/语音供应商）** 实现，包含：

1. **Mock 短信供应商 API（[`mock-sms-api/`](./mock-sms-api/)）**：零外部依赖的 Node.js 服务，内置 API Key 鉴权、实时中文 OTP 查看网页控制台，以及异常场景模拟（风控拦截 `422`、限流 `429`）。
2. **BYOT `SendOtp` 端点服务（[`byot-epp-server/`](./byot-epp-server/)）**：完整实现微软 Entra ID BYOT 契约（Entra JWKS RS256 验签、`Epp.Invoke` 角色与第一方调用方校验、Audience Binding 校验、`RSA-OAEP-256` + `A256GCM` JWE 解密、Evaluation/Live 双模式），部署在 **Azure Container Apps Consumption**（免 Storage/KeyVault 公网依赖、极低成本）。
3. **一键部署与隔离脚本（[`scripts/`](./scripts/)）**：在单一独立资源组内完成 Container Apps 部署、RSA-2048 加密证书签发、Entra 应用注册与第一方服务主体授权，以及独立测试用户/安全组创建。

---

## 目录结构

```text
entra-byot-sms-mock/
├── README.md                          # 项目总览与快速开始
├── docs/
│   ├── ARCHITECTURE.md                # 详细架构说明、安全模型与协议契约
│   ├── SETUP-GUIDE.md                 # 详细配置部署手册、Graph API 配置与常见坑排查
│   └── REUSE-EXISTING-DEPLOYMENT.md   # 直接复用已部署环境的测试指南（同租户/跨租户）
├── mock-sms-api/
│   ├── package.json
│   ├── server.js                      # Mock 短信/语音 API + Web 控制台
│   └── test/server.test.js            # Mock API 单元测试
├── byot-epp-server/
│   ├── package.json
│   ├── server.js                      # BYOT POST /api/SendOtp 端点服务
│   └── test/server.test.js            # 端到端 JWE 加解密与转发测试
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

随后按 [配置与部署手册](./docs/SETUP-GUIDE.md) 在 Microsoft Graph Explorer 中完成：
1. 为测试用户绑定手机号；
2. 仅针对专用安全组 `PATCH` 启用 BYOT SMS 认证方法策略（注意 `isUsableForSignIn` 设为 `false`）。

---

## 文档导航

- **[架构说明（ARCHITECTURE.md）](./docs/ARCHITECTURE.md)**：端到端调用时序、JWT 鉴权与 Audience Binding、JWE 加解密细节、托管架构与安全红线。
- **[配置与部署手册（SETUP-GUIDE.md）](./docs/SETUP-GUIDE.md)**：前置权限矩阵、Container Apps 一键部署流程、Graph API 配置模板、端到端验证步骤与真实踩坑排查。
- **[复用已部署环境指南（REUSE-EXISTING-DEPLOYMENT.md）](./docs/REUSE-EXISTING-DEPLOYMENT.md)**：团队成员如何直接复用已部署好的 BYOT 端点和 Mock 短信 API 进行测试（含同租户 0 部署与跨租户复用说明）。
