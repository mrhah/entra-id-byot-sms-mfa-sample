# 架构说明（Architecture）

本文档说明 Microsoft Entra ID **BYOT（Bring Your Own Telephony）** 短信/语音 MFA 集成的整体架构、安全协议、数据流以及本项目的两种托管实现方案。

---

## 1. 整体架构与调用时序

在 BYOT 模式下，**OTP 验证码的生成与校验仍完全由 Microsoft Entra ID 负责**；客户托管的 BYOT 端点只负责验证微软身份、解密载荷并把原文转发给外部短信/语音供应商。

```mermaid
sequenceDiagram
    autonumber
    participant User as 测试用户浏览器
    participant Entra as Microsoft Entra ID<br/>(Phone Provider SP: 25ec60fa...)
    participant Graph as Microsoft Graph
    participant EPP as BYOT SendOtp 端点<br/>(ca-byotmock-epp / Azure Function)
    participant Mock as 短信供应商 API<br/>(ca-byotmock-sms)

    User->>Entra: 账号密码登录，触发 SMS MFA
    Entra->>Graph: 使用 Application.Read.All 读取 BYOT 应用的公钥证书
    Entra->>Entra: 生成 OTP，使用公钥按 RSA-OAEP-256 + A256GCM 加密为 Compact JWE
    Entra->>Entra: 校验 Audience Binding (api://<host>/<appId>) 并签发含 Epp.Invoke 角色的 JWT
    Entra->>EPP: POST /api/SendOtp (Bearer JWT + encryptedDeliveryContext)
    EPP->>EPP: 校验 JWT (RS256/JWKS, iss, aud, azp/appid, roles=Epp.Invoke)
    EPP->>EPP: 使用私钥解密 Compact JWE，得到 phoneNumber / message / otp / nonce
    alt mode == 2 (Evaluation 模式)
        EPP-->>Entra: 200 OK { nonce, correlationId, providerStatus: "accepted" }
    else mode == 1 (Live 模式)
        EPP->>Mock: POST /api/sms (X-API-Key + { to, text, otp, locale, correlationId })
        Mock-->>EPP: 200 OK { status: "ACCEPTED", messageId }
        EPP-->>Entra: 200 OK { nonce, correlationId, providerStatus: "accepted" }
    end
    User->>Mock: （测试阶段）在 Mock 控制台查看并复制 OTP
    User->>Entra: 在登录页输入 OTP 完成 MFA 验证
```

---

## 2. 核心安全与协议契约

### 2.1 入站调用方鉴权（Inbound JWT Authentication）

Entra ID 调用 `POST /api/SendOtp` 时携带 `Authorization: Bearer <JWT>`，服务端必须严格校验以下 6 项（见 [`byot-epp-server/server.js`](../byot-epp-server/server.js)）：

| 校验项 | 要求 |
| --- | --- |
| 签名算法与公钥 | `RS256`，从 `https://login.microsoftonline.com/<tenantId>/discovery/v2.0/keys` 拉取 JWKS 验签（未命中 `kid` 时强制刷新） |
| 有效期 | 校验 `exp` 与 `nbf`（允许 ±60s 时钟偏移） |
| 签发者（`iss`） | `https://login.microsoftonline.com/<tenantId>/v2.0` 或 `https://sts.windows.net/<tenantId>/` |
| 受众（`aud`） | 应用的 `appId`、`api://<appId>` 或 **Audience Binding URI `api://<endpoint-host>/<appId>`** |
| 调用方身份（`azp`/`appid`） | 必须等于微软第一方电话服务主体 **`25ec60fa-f18d-41a4-b398-50044c90ce13`** |
| 应用角色（`roles`） | 必须包含 **`Epp.Invoke`** |

### 2.2 Audience Binding（非常关键）

Entra ID 在发起出站 HTTP 请求前，会在服务端强制执行 **Audience Binding** 检查，防止把针对应用 A 签发的 Token 发往未绑定的任意域名：
- 应用注册的 `identifierUris` **必须包含** `api://<端点域名>/<ApplicationId>`。
- 例如端点为 `https://ca-byotmock-epp.xxx.eastus.azurecontainerapps.io/api/SendOtp`，则 `identifierUris` 必须为：
  `api://ca-byotmock-epp.xxx.eastus.azurecontainerapps.io/<ApplicationId>`。
- 若未按此格式绑定，Entra 会直接中止请求并在审核日志中记录 `ExternalTelephony: AudienceBindingFailed`，随后自动回退到微软自带短信通道。

### 2.3 载荷加密（Compact JWE）

即使传输层使用 HTTPS，Entra ID 仍对敏感的短信载荷进行应用层加密：
- **密钥管理**：客户在 Entra 应用的 `keyCredentials` 上注册 RSA-2048 X.509 公钥证书（`type: "AsymmetricX509Cert"`, `usage: "Encrypt"`, `CN=ExternalPhoneProvider`）；**切勿设置 `tokenEncryptionKeyId`**（Bearer Token 需要签名而非加密）。
- **加密算法**：Compact JWE（5 段 `.` 分隔），受保护头固定为 `{"alg":"RSA-OAEP-256","enc":"A256GCM"}`。
- **解密过程**：
  1. 用 RSA-2048 私钥（`RSA_PKCS1_OAEP_PADDING` + `sha256`）解出 32 字节内容加密密钥（CEK）；
  2. 用 CEK + IV + AAD（原始 `protectedB64` ASCII 字节）+ AuthTag 做 `AES-256-GCM` 解密；
  3. 解析出明文 JSON：`{ nonce, phoneNumber, message, otp, locale, riskContext }`。
- **防重放回显**：端点成功处理后，必须在 HTTP `200` 响应中**原样返回解密得到的 `nonce`**。

### 2.4 状态码映射规范

| 供应商结果 | BYOT 端点 HTTP 状态码 | 响应 `error` / `providerStatus` |
| --- | --- | --- |
| 评估通过或供应商明确返回 `ACCEPTED` | `200 OK` | `providerStatus: "accepted"` + 原样 `nonce` |
| 供应商显式风控/策略拦截（`BLOCKED`） | `422 Unprocessable Entity` | `error: "provider_blocked"` |
| 供应商限流（HTTP `429`） | `429 Too Many Requests` | `error: "provider_delivery_failed"` |
| 供应商其他 `4xx`（含 `401`/`403`） | `400 Bad Request` | `error: "provider_delivery_failed"` |
| 网络失败、JSON 非法、状态未识别或 `5xx` | `502 Bad Gateway` | `error: "provider_delivery_failed"` |
| 供应商请求超时 | `504 Gateway Timeout` | `error: "provider_delivery_failed"` |

---

## 3. 两种托管部署方案对比

本项目同时支持以下两种部署架构：

| 维度 | 方案 A：Azure Container Apps（本项目默认） | 方案 B：Azure Functions（官方示例仓库 + `byot-function-adapter/`） |
| --- | --- | --- |
| 适用场景 | 测试研究、低成本 PoC、订阅策略禁用 Storage/KeyVault 公网访问时 | 生产环境标准交付、企业已具备 VNet/Key Vault 体系 |
| 核心资源 | 单个资源组内 1 个 Container Apps Env + 2 个 Container Apps | Function App (`FC1`/`EP1`) + Storage + Key Vault + Log Analytics + App Insights |
| 密钥/私钥存储 | Container Apps Secrets（无公网 Key Vault 依赖） | Azure Key Vault（Managed Identity 读取） |
| 入站鉴权 | 应用内标准 Entra JWKS RS256 验签 | Azure Functions Easy Auth 平台层校验 |
| 成本与冷启动 | Consumption 每月含免费额度；测试时建议 `minReplicas: 1` 避免冷启动超时 | `FC1` 含免费额度但缩容到 0 有冷启动；生产建议 `FC1` + 1 个 always-ready 实例或 `EP1` |

---

## 4. 关键非功能约束与安全红线

1. **严格超时与冷启动约束**：Entra ID 调用 BYOT 端点的等待窗口极短（官方建议供应商 API 超时 `1500ms`，最大 `2500ms`）。若端点处于 0 实例冷启动（约 15～20 秒），Entra 会判定超时并**自动回退到微软默认短信通道**。
2. **前导零保留**：`otp` 必须全程以字符串处理（例如 `"001234"`），严禁转为数字导致前导零丢失，也不要自行重新生成验证码。
3. **敏感数据零日志**：BYOT 端点（`byot-epp-server` 和 `byot-function-adapter`）在控制台日志与错误响应中**绝不记录**手机号、`otp`、`message`、`nonce`、Token、密钥或原始供应商响应。Mock API 的网页控制台仅用于无真实运营商时的测试联调，严禁用于生产。
