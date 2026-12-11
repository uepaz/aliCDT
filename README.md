# Komari 阿里云 CDT 监控插件 (`ali-cdt`)

为 [komari-monitor/komari](https://github.com/komari-monitor/komari) 打造的阿里云 CDT 流量监控与 ECS 扫描绑定插件。

## 核心功能

- **多账号与 ECS 一键扫描**：支持管理多个阿里云账号（中国站 / 国际站），AccessKey Secret 使用 AES-256-GCM 加密保存在 Komari 插件持久化目录（`__storageDir__`，覆盖更新插件不丢失）。支持全地域一键扫描 ECS 实例并批量导入。
- **CDT 真实基线 + 共享池实时累加**：
  - 自动按阿里云计费口径归类：`cn-*`（不含 `cn-hongkong`）计入**中国内地池**（默认 20 GB），其余地域计入**中国香港及海外池**（默认 200 GB）。
  - 添加账号时自动同步阿里云 CDT 当前真实用量作为账号流量池基线，之后每日北京时间 `00:01` 自动同步对齐（覆盖每月 1 日跨月清零）。
  - 日内实时汇总同账号同池下所有已绑定节点的 Komari Agent 出方向流量增量，累加到同一个账号共享流量池，同池多台 ECS 同步跟随展示且总览自动去重。
- **历史流量趋势图**：自动持久化 CDT 历史快照，内置轻量无依赖 SVG 折线图（24 小时 / 7 天 / 30 天 / 全部）。
- **与 Komari 节点联动**：
  - 自动对比 Komari 节点公网 IPv4 / IPv6 推荐绑定，也支持手动下拉绑定或独立管理未安装 `komari-agent` 的 ECS。
  - **直接取代前台卡片「流量阈值」**：通过 HTTP / WebSocket Hook（不污染 Komari 数据库与审计日志），将已绑定节点的前台流量上限与已用流量直接替换为阿里云 CDT 共享流量池数据（并在卡片「流量」后标注 `/CDT`，适配默认主题及第三方主题）；关闭开关立即恢复原值。
  - **节点详情页标题栏内联展示**：在已绑定节点的详情页标题栏右侧内联显示 CDT 流量池、共享标记与 ECS 状态。
- **流量阈值告警与自动熔断**：
  - 每台实例可设 CDT 流量上限，支持全局默认阈值百分比 + 单机阈值覆写。
  - 达到阈值后支持两种动作：**仅通知** / **停机并通知**（复用 Komari 内置通知渠道 `admin:sendNotification`）。
  - 停机模式支持**普通停机**（`KeepCharging`）与**节省停机**（`StopCharging`），全局设置并可按实例单独覆写。
  - 幂等防重复：每台实例每个账单月最多自动停机一次（已是 Stopped / Stopping 的实例自动跳过，手动开机后当月不再重复停机）；每个流量池每个账单月仅告警一次；停机失败间隔 10 分钟自动重试，最多 3 次。
  - 熔断停机独立于通知开关：关闭告警通知时，「停机并通知」的实例仍会停机，只是不发送通知。
- **费用与账单观察（BSS，可选）**：支持中国站（CNY，`business.aliyuncs.com`）与国际站（USD，`business.ap-southeast-1.aliyuncs.com`）BSS 端点，开启后每小时查询并缓存账户可用余额与当月已产生费用（添加账号、点击「立即刷新」时也会同步更新）。

## 阿里云 RAM 权限策略

建议为本插件创建专用 RAM 子账号。以下为启用全部功能（含流量熔断停机、费用与账单观察）的完整策略：

```json
{
  "Version": "1",
  "Statement": [
    {
      "Effect": "Allow",
      "Action": "cdt:ListCdtInternetTraffic",
      "Resource": "*"
    },
    {
      "Effect": "Allow",
      "Action": [
        "ecs:DescribeRegions",
        "ecs:DescribeInstances",
        "ecs:DescribeNetworkInterfaces",
        "ecs:StopInstance"
      ],
      "Resource": "*"
    },
    {
      "Effect": "Allow",
      "Action": [
        "bss:DescribeAccount",
        "bss:DescribeBill"
      ],
      "Resource": "*"
    }
  ]
}
```

| 权限 | 用途 | 是否必需 |
| --- | --- | --- |
| `cdt:ListCdtInternetTraffic` | 查询账号 CDT 流量用量 | 必需 |
| `ecs:DescribeRegions` | 「扫描 ECS」时获取全部地域列表 | 必需 |
| `ecs:DescribeInstances` | 扫描实例、刷新实例状态与公网 IP | 必需 |
| `ecs:DescribeNetworkInterfaces` | `DescribeInstances` 未返回 IPv6 时补查网卡 IPv6 | 可选 |
| `ecs:StopInstance` | 流量熔断自动停机 | 仅「停机并通知」需要 |
| `bss:DescribeAccount` | 查询账户可用余额（`QueryAccountBalance`） | 仅「费用与账单观察」需要 |
| `bss:DescribeBill` | 查询当月账单总览（`QueryBillOverview`） | 仅「费用与账单观察」需要 |

> 费用中心 API 的 RAM 授权动作名与 API 名不同（并非 `bss:QueryAccountBalance` / `bss:QueryBillOverview`）。若使用上述自定义策略后账号列表仍显示「无费用中心权限」，可删除第三段，改为给该 RAM 用户直接授予系统策略 **`AliyunBSSReadOnlyAccess`**（只读访问费用中心）。

## 声明的 Komari 插件权限

| 权限 | 用途 |
| --- | --- |
| `node` | 使用 `fs` / `path` / `crypto` 持久化数据与加密凭据 |
| `allowSystemRPC` | 调用 `admin:listClients` 匹配节点、`common:getNodesLatestStatus` 汇总本地 Agent 增量、`admin:sendNotification` 发送告警 |
| `allowRoutes` | 注册管理后台接口、公开绑定摘要接口及静态资源 |
| `allowHooks` | 拦截前台 `/api/nodes`、`/api/rpc2`、`/api/clients` 数据，用 CDT 流量池取代已绑定节点的原有流量阈值展示 |
| `allowHTMLInject` | 在前台卡片「流量」后追加 `/CDT` 标注，并在节点详情页标题栏右侧内联注入 CDT 状态组件 |

## 本地测试与打包

要求 Node.js 18+（无第三方 npm 依赖）：

```bash
# 运行单元测试与集成测试
npm test

# 校验清单并打包 Komari 插件 ZIP（输出至 dist/ali-cdt.zip）
npm run pack
```

打包完成后，在 Komari 管理后台「插件管理」中上传 `dist/ali-cdt.zip`，批准权限并启用，即可在后台侧边栏看到「阿里云 CDT」管理页面。

## 项目结构

```text
├── plugin/                  # Komari 插件源码（打包根目录）
│   ├── komari-plugin.json   # 插件清单与权限声明
│   ├── script.js            # 插件入口（load / unload）
│   ├── icon.svg             # 插件与侧边栏图标
│   ├── lib/                 # 服务端模块（兼容 Komari Goja 运行时）
│   │   ├── aliyun.js        # 阿里云 RPC v2 签名、CDT 流量与 ECS 扫描
│   │   ├── app.js           # 路由鉴权、每日 00:01 同步、HTML 注入与 RPC 注册
│   │   ├── compat.js        # Goja 兼容工具、时区日历、计数器增量与 IP 归一化
│   │   ├── crypto.js        # AES-256-GCM 凭据加密
│   │   ├── hooks.js         # 前台 HTTP/WS 流量阈值接管与实时 Agent 增量捕获
│   │   ├── matcher.js       # Komari 节点拉取与 IP 自动匹配
│   │   ├── monitor.js       # 共享池基线对齐、Agent 增量汇总、历史快照与告警
│   │   └── store.js         # __storageDir__ JSON 原子持久化与插件设置存储
│   ├── admin/               # Komari 后台独立管理页面（无外部依赖）
│   └── assets/inject.js     # 前台卡片 /CDT 标注与详情页标题栏 CDT 状态脚本
├── scripts/pack.js          # 清单校验与跨平台 ZIP 打包脚本
├── test/                    # Node 内置测试套件（单元 + 集成）
└── .github/workflows/       # Push/PR 自动测试打包，打 v* 标签自动发布 Release
```

## License

[MIT](LICENSE)
