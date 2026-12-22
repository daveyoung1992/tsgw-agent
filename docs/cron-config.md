# Cron P1 授权目录与 HTTP 探测

## 实例配置

实例管理员在 agentDir 下维护 `pi-toolkit-cron.json`。文件必须是运行服务的 OS 用户所有的普通文件，权限严格为 `0600`，末端路径不能是符号链接。文件上限为 256 KiB，内容使用 UTF-8 JSON。缺失时关闭 Cron，格式、引用、属主或权限错误时应停止新检查。

以下为结构示例。目录、服务名和地址均为示意值，实际部署时由实例管理员填写授权范围。

```json
{
  "schemaVersion": 1,
  "enabled": true,
  "maxConcurrency": 4,
  "projects": {
    "ops": { "cwd": "/srv/example", "probes": ["service-health"] }
  },
  "origins": {
    "example-api": {
      "origin": "https:\/\/service.example.invalid",
      "allowedCidrs": ["192.0.2.1/32", "2001:db8:1::/48"]
    }
  },
  "probes": {
    "service-health": {
      "originRef": "example-api",
      "method": "GET",
      "paths": ["/health", "/ready?full=1"],
      "path": "/health",
      "expectedStatus": [200],
      "timeoutSeconds": 20,
      "expectedJson": { "field": "status", "equals": "ok" }
    }
  }
}
```

### 字段约束

- 顶层六个字段必填，版本固定为 `1`，`enabled` 为布尔值，`maxConcurrency` 为 1–32 的整数。并发限制由宿主调度器执行。三个目录各自最多 256 项，可为空。
- 目录 ID 使用 1–80 个 ASCII 字母、数字、下划线、连字符，首字符须为字母或数字。保留的对象原型属性名不得使用。未知字段、重复 JSON 键（包括转义后重复的键）、重复列表项均拒绝。
- `projects` 为项目 ID 到 `{cwd, probes}` 的映射。`cwd` 必须是现存目录的绝对真实路径，按 `realpath` 的结果填写。`probes` 列出该项目获准使用的检查 ID，可为空。
- `origins` 每项仅含 `origin` 与 `allowedCidrs`。`origin` 使用规范的 HTTP 或 HTTPS origin（协议、主机和可选非默认端口），填写 URL 的 `origin` 形式。禁止用户信息、末尾斜杠、路径、查询、片段及非规范 IP 写法。DNS 主机名使用小写 ASCII 标签，IPv6 字面地址带方括号。
- `allowedCidrs` 为非空 IPv4/IPv6 CIDR 列表，要求明确前缀（IPv4 1–32、IPv6 1–128）和网络地址，主机位必须为零。禁止 IPv4-mapped IPv6 与带 zone ID 的地址。IP 字面地址在加载配置时也必须落在许可范围内。未指定地址不能用于连接。
- `probes` 每项必填 `originRef`、`method`、`paths`、`path`、`expectedStatus`，可选 `timeoutSeconds`、`expectedJson`。仅允许 `GET` / `HEAD`。`paths` 是非空精确白名单，`path` 为其中的默认值。路径必须以单个 `/` 开头，仅允许 ASCII 字母、数字及 `._~/-`，禁止 `.` / `..` 路径段、连续斜杠、百分号编码、反斜杠、片段。可显式注册形如 `?key=value&other=2` 的固定查询，键和值使用 ASCII 字母、数字及 `._~-`，任务选择时必须匹配完整授权字符串。单条路径最多 2048 字符。
- `expectedStatus` 是非空整数列表，允许 200–299、400–599。所有 3xx 响应均作为重定向异常处理。各授权列表上限为 256 项。
- `timeoutSeconds` 是 1–60 的整数，省略时为 20 秒。该值同时是相应检查的默认超时和任务可选超时的上限。
- `expectedJson` 可省略，表示仅检查 HTTP 状态及响应完整性。启用时仅允许 GET，规则为 `{field, equals}`，读取顶层 JSON 对象的自有属性。`field` 遵循目录 ID 格式，`equals` 支持字符串（最长 1024 字符）、有限数字、布尔值或 null，按严格相等判断。
- P1 面向无需认证的健康端点。凭据引用与注入留待能力接入时定义。自定义请求头、认证、请求体以及未知字段均会校验失败。配置中禁止写入凭据。

## 校验命令

在 Router checkout 中，以目标实例的 OS 用户执行，参数是待校验文件的**绝对路径**（允许暂存文件名）。

```sh
node src/core/cron/probe.js /absolute/path/to/pi-toolkit-cron.json
```

成功退出码为 0，stdout 与 stderr 均为空。任何失败退出码为 1，stdout 为空，stderr 为固定信息 `Cron configuration validation failed.`。命令读取并校验文件，不执行 DNS 或 HTTP 探测。校验后由管理员原子替换实例配置，宿主负责重载。

## Router API

`src/core/cron/probe.js` 仅依赖 Node 内置模块，导入时无需 SDK 会话。

- `loadConfig(agentDir)` 同步返回原 JSON 结构，保留管理员填写的字段和值。缺失返回 `null`，其余无效配置抛出错误。
- `resolveProbe(config, projectId, executor)` 同步检查配置有效且启用、项目授权、检查引用及任务参数，失败抛出错误。`executor` 仅接受 `kind: "probe"`、`ref`、可选 `timeoutSeconds` 与 `path`。省略可选字段使用目录默认值。任务超时可缩短至 1 秒，最长为目录该项的上限。路径只能在目录中精确选择。
- 返回的 resolved 对象是独立、可 JSON 序列化的执行快照。包含 `projectId`、`cwd`、`ref`、`originRef`、`origin`、`allowedCidrs`、`method`、`paths`、`defaultPath`、`path`、`expectedStatus`、`maxTimeoutSeconds`、`timeoutSeconds`、可选 `expectedJson` 以及 SHA-256 十六进制 `digest`。摘要覆盖对应检查定义、项目身份、许可范围、默认值和本次选择，配置键顺序及白名单顺序无关，其他项目或检查的独立变动不影响该摘要。
- `runProbe(resolved, signal)` 异步返回 `{result, reason}`。`signal` 为宿主提供的 `AbortSignal`，可省略。运行前检查快照完整性并复制本次定义，避免异步期间调用方修改对象影响请求。

宿主必须始终从当前有效的管理员配置重新调用 `resolveProbe`，在创建、预览、领取和实际执行前检查保存的 `configDigest`。该摘要用于比较定义变化，调用权限来自实例配置及宿主的项目身份验证。宿主仅将自行解析出的 resolved 对象交给 `runProbe`。配置变更或撤权时，宿主应撤销等待项，通过 `AbortController.abort()` 中止已开始的探测，暂停受影响任务，并按计划处理旧定义下的迟到结果。`probe.js` 负责单次执行，`engine.js` 处理热加载和调度，Web 宿主负责通知会话的实际写入。

## HTTP 执行行为

- 每次执行先解析目标 DNS 的所有 IPv4/IPv6 地址，整个结果集都必须满足对应地址族的授权 CIDR。只选择其中第一个地址，连接时使用固定 lookup 结果，关闭自动地址族选择和连接池复用。IP 字面地址无需 DNS，直接校验许可范围。
- 请求保留管理员授权的原始主机名和端口。HTTPS 强制证书验证，DNS 主机使用原主机名进行 SNI 与证书主机名校验。每次仅发送一次请求，3xx 不跟随。仅发送现有 HTTP 语义所需的请求头与 `Accept-Encoding: identity`。
- 响应头限制 16 KiB，实际响应体限制 64 KiB（包括无 Content-Length 的分块响应）。HEAD 响应的 Content-Length 可以陈述较大的表示长度，仍限制实际接收的字节。JSON 规则只接受完整 UTF-8 JSON 对象，压缩响应不用于 JSON 判定。
- 一个总截止时间覆盖 DNS、连接、TLS、响应头和响应体。取消或超时会销毁已创建的请求及响应流。OS DNS lookup 本身可能仍在结束过程中，迟到的结果会被丢弃，不能开启 HTTP 请求。
- 结果只包含分类与稳定原因码，原始响应、Location、地址、异常详情、取消原因等不进入运行结果。

| result | reason | 含义 |
|---|---|---|
| `healthy` | `expected_response` | 状态符合注册项，响应完整，已启用的 JSON 规则也满足 |
| `unhealthy` | `http_status_<数字>` | HTTP 状态不符合预期 |
| `unhealthy` | `redirect` | 收到 3xx 响应 |
| `unhealthy` | `response_mismatch` | JSON 字段缺失或值不符合预期 |
| `unhealthy` | `connection_refused` | 连接被拒绝 |
| `unhealthy` | `timeout` | 请求阶段超时 |
| `error` | `aborted` | 已取消 |
| `error` | `invalid_probe` | 执行快照不合法或摘要不匹配 |
| `error` | `dns_failed` / `dns_timeout` | DNS 失败或 DNS 阶段超时 |
| `error` | `address_not_allowed` | DNS 结果或目标 IP 未满足地址授权 |
| `error` | `response_headers_too_large` / `response_too_large` | 响应超出资源限制 |
| `error` | `invalid_response` | HTTP/JSON 格式或响应完整性不满足执行要求 |
| `error` | `tls_failed` / `request_failed` | TLS 验证失败或其他请求执行错误 |

## 隔离测试

```sh
node --test test/cron-probe.test.js
```

`test/cron-probe.test.js` 内的 `temporaryConfig(t)` 是仅供测试使用的临时实例生成器，创建 `0600` JSON、临时项目及授权目录，并在测试完成后清理。所有网络测试替换 DNS lookup 和 HTTP/HTTPS transport，且禁止真实 socket 连接。使用保留的示例地址和 `.invalid` 主机名，不访问线上服务。覆盖配置与 CLI、项目和路径授权、摘要变更、IPv4/IPv6 CIDR、DNS 绑定、重定向、TLS 参数、响应大小和格式、分类、总超时及取消。测试用例无需配置生产实例或密钥。
