# ImprovKit — Improv Wi-Fi 配网工具包（串口 / 蓝牙）

基于 [Improv Wi-Fi](https://www.improv-wifi.com/) 开放标准与官方 SDK（`improv-wifi-serial-sdk@2.8.1`、`@improv-wifi/ble-sdk@^2.0.0`）的浏览器端配网工具包：为无屏 IoT 设备（ESP32 等）通过浏览器 **Web Serial** 或 **Web Bluetooth (BLE)** 传递 Wi-Fi 凭据，全程纯客户端运行，无需安装任何驱动或桌面软件。

## 简介

- **目标设备**：无屏、无输入能力的 IoT 设备（ESP32 等），固件需实现 Improv Wi-Fi Serial 或 Improv Wi-Fi BLE 协议（如 ESPHome 的 `improv_serial` / `improv_ble` 组件）。
- **配网方式**：浏览器通过 Web Serial 连接设备串口，或通过 Web Bluetooth 连接 BLE 设备，读取设备信息（若支持）、扫描附近 Wi-Fi（若支持）、下发 SSID/密码，设备自行接入网络。
- **协议基础**：Improv Wi-Fi 开放标准 + 官方 SDK `improv-wifi-serial-sdk@2.8.1` / `@improv-wifi/ble-sdk@^2.0.0`。
- **运行形态**：纯浏览器端（Web Serial / Web Bluetooth / Web 前端），无后端服务。

## 架构

Clean 分层，传输无关的核心状态机与具体传输实现解耦：

```
┌──────────────────────────────────────────────────────────────┐
│  features（React UI + useImprovSession hook）                 │
│  ProvisionPage / ConnectionPanel / AuthorizationPanel /      │
│  WifiForm / ResultView / ConsoleView…                        │
└──────────────────────────────┬───────────────────────────────┘
                               │ 只依赖 IImprovTransport 接口
                               │ 传输工厂由组合根（ProvisionPage）注入
┌──────────────────────────────▼───────────────────────────────┐
│  domain（传输无关状态机 + 领域类型 + 错误类别）                 │
│  IImprovTransport 接口 / ImprovState / DomainErrorCategory   │
└──────────────────────────────┬───────────────────────────────┘
                               │ 实现
┌──────────────────────────────▼───────────────────────────────┐
│  infrastructure（具体传输实现 + 工厂）                         │
│  createTransport(kind) / SerialTransport / BleTransport       │
└──────────────────────────────────────────────────────────────┘
```

| 层                 | 目录                                                             | 职责                                                                                                                                                                                                                                                                             |
| ------------------ | ---------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **domain**         | `src/domain/`                                                    | 传输无关的配网状态机（`ImprovState`）、`IImprovTransport` 接口、领域类型（`DeviceInfo` / `Ssid` / `ProvisionResult` / `TransportCapabilities`）、错误类别（`DomainErrorCategory`）。不依赖任何 SDK / 框架类型。                                                                  |
| **infrastructure** | `src/infrastructure/`（`serial/`、`ble/`、`createTransport.ts`） | `SerialTransport` 包装上游 `ImprovSerial`；`BleTransport` 包装 `@improv-wifi/ble-sdk` 的 `ImprovBluetoothLE` core 类。二者都把 SDK 事件/错误翻译为领域状态与错误类别，实现 `IImprovTransport` 接口。`createTransport(kind)` 为传输工厂（包入口导出为 `createImprovTransport`）。 |
| **features**       | `src/features/`                                                  | React UI（`ProvisionPage` 及子组件，含传输选择、Authorize 授权视图）+ `useImprovSession` 会话编排 hook + 浏览器能力检测 + i18n。hook 只依赖 `IImprovTransport` 接口，不直接 import 具体 transport，`createTransport` 必填并由组合根（`ProvisionPage`）或自定义宿主注入。         |
| **vue-entry**      | `src/vue-entry.ts`                                               | Vue 壳桥接：把 React 的 `ProvisionPage` 挂进 Vue 组件树，并让 React 树实时跟随 vue-i18n 的 locale 切换。                                                                                                                                                                         |

### React 内核 + Vue 壳

本 kit 采用 **React 内核 + Vue 壳** 模式，与 `streamkit` 同构：核心配网逻辑与 UI 用 React 实现，通过 `vue-entry.ts` 的薄壳（`defineComponent` + `createRoot`）桥接进 weblink 的 Vue 聚合应用。React 卸载会触发 `useImprovSession` 的 effect 清理，从而关闭串口/BLE 会话并释放底层资源。

### 蓝牙（BLE）配网

`IImprovTransport` 是 domain 层唯一对外操作接口，上层界面只依赖它、不接触具体传输类型。传输实例由基础设施层的 `createTransport(kind)` 工厂创建，`useImprovSession` 通过必填的 `createTransport` 注入获得，默认组合根 `ProvisionPage` 负责注入。BLE 传输由 `src/infrastructure/ble/bleTransport.ts` 实现：

- **能力门控**：`TransportCapabilities`（`identify` / `console` / `changeWifi` / `resetDevice`）是 UI 唯一能力门控。Serial 支持 `console` / `changeWifi` / `resetDevice`；BLE 仅按设备 capability bit0 决定是否支持 `identify`，`console` / `changeWifi` / `resetDevice` 均为 `false`。
- **协议**：使用标准 Improv Wi-Fi BLE 协议，Service UUID 为 `00467768-6228-2272-4663-277478268000`，通过 Current State / Error State / RPC Command / RPC Result / Capabilities 特征交互；浏览器设备选择器按该 Service 过滤设备。
- **能力检测与降级**：根据设备 Capabilities 判断支持的操作。设备不支持 Wi-Fi 扫描（`GET_WIFI_NETWORKS` capability）时自动降级为手动输入 SSID；不支持 Device Info 时不显示设备信息卡（字段为空，不报错）；支持 Identify（capability bit0）时才展示识别入口。
- **授权态**：设备可能要求物理按键等授权，此时进入 `AUTHORIZATION_REQUIRED` 状态（不算表单语境），界面显示授权等待面板；支持 Identify 时可点击「识别设备」让设备指示位置，也可取消当前会话。授权完成后设备经状态事件进入 `READY`，继续配网表单。当前没有客户端授权等待超时计时器：仅在设备通过 Error State / RPC 返回未授权错误码（`0x04`）时映射为 `NOT_AUTHORIZED` 并展示对应文案；若设备因授权超时断开连接，则按物理断连上报 `DISCONNECTED`。授权态下 Identify 失败时停留在当前授权视图并展示错误条，不会跳转到 Wi-Fi 表单。
- **无串口控制台 / 硬件复位**：BLE 不提供串口日志控制台与硬件复位（`capabilities.console = false`、`capabilities.resetDevice = false`）。
- **不支持会话内换网**：Improv BLE 配网成功后设备停止 Improv 服务并断开连接，属于预期行为，因此成功页不显示「更换 Wi-Fi」按钮（`capabilities.changeWifi = false`）。
- **ESPHome 固件基线**：ESPHome 的 `improv_ble`（原 `esp32_improv`）组件支持 BLE 配网与 Identify，但当前不支持 Device Info / Scan Wi-Fi（配网界面会据此降级为手动输入 SSID、隐藏设备信息卡）。示例配置：

  ```yaml
  wifi:
    # ...
  improv_ble:
    authorizer: none # 或 binary_sensor ID（按键授权）
    # status_indicator: ...  # 用于 Identify 指示
  ```

  其他标准固件可选用支持扫描/设备信息的组件（如 `esp_wifi_config`）；非 Improv 协议的 ESP-IDF Unified Provisioning 不在支持范围。

- **安全提示**：Improv 规范未定义加密（凭据以明文经 BLE 传输），建议固件启用物理授权（如 `authorizer` 按键），避免未授权设备被配网。

## 浏览器支持矩阵

Web Serial 与 Web Bluetooth 都是浏览器硬件 API，实际可用性**以运行时特性检测为准**（`navigator.serial` / `navigator.bluetooth` 是否存在），不同浏览器版本与平台的支持情况可能不同：

| 环境                        | Web Serial                                                  | Web Bluetooth (BLE)                                |
| --------------------------- | ----------------------------------------------------------- | -------------------------------------------------- |
| Chrome / Edge（桌面）       | 多数版本支持；取决于版本/平台，以特性检测为准               | ✅ 支持（Chromium 系）                             |
| Chrome / Edge（Android）    | 取决于版本/平台（可能需相应浏览器设置），以特性检测为准     | ✅ 支持（Android Chrome 等 Blink 内核）            |
| Firefox / Safari（桌面）    | 部分版本可能支持或默认关闭，取决于版本/配置，以特性检测为准 | ❌ 不支持（Firefox / Safari 未提供 Web Bluetooth） |
| iOS 全系（Safari / Chrome） | ❌ 不支持（以特性检测为准）                                 | ❌ 不支持（iOS 上尚无浏览器支持 Web Bluetooth）    |

**安全上下文要求**：串口与蓝牙 API 仅在 **HTTPS 或 localhost** 下开放；打开设备选择器需要用户手势触发。非安全上下文或浏览器不支持两种传输时，`ProvisionPage` 的能力检测门会渲染引导提示页，不渲染任何配网入口。浏览器同时支持两种传输时，入口显示连接方式选择器（串口 / 蓝牙）；仅支持一种时直接使用该传输。Web Bluetooth 仅在 Chromium 系（桌面 Chrome / Edge、Android Chrome 等）可用，且需要安全上下文与用户手势。

## 使用方式

### a) 在 weblink 聚合首页进入 Improv Kit

`pnpm dev` 启动聚合首页后，从首页进入 **Improv Kit**（路由 `/improvkit`）。首页通过 `kitRegistry` 懒加载 `@weblink/improvkit/vue`，由 `KitWrapper` 挂载 `EmbeddedPage`。

### b) 独立 React 使用

```tsx
import { ProvisionPage } from '@weblink/improvkit'

// 自带 I18nProvider，locale 缺省按 navigator.language 探测（zh 开头 → zh-CN）
export function App() {
  return <ProvisionPage />
}
```

### c) 自定义宿主用 useImprovSession + I18nProvider

自定义宿主需要自行注入传输工厂 `createTransport`；`useImprovSession` 只依赖 `IImprovTransport` 接口，不直接 import 具体 transport。

```tsx
import { createImprovTransport, I18nProvider, useImprovSession } from '@weblink/improvkit'

function MyHost() {
  const session = useImprovSession({
    transportKind: 'ble', // 默认 'serial'
    createTransport: () => createImprovTransport('ble'),
  })
  // session: { transportKind, capabilities, hasSession, hasFormContext, state,
  //            deviceInfo, networks, scanUnavailable, scanGraceExpired,
  //            errorCategory, lastUrl, busy, identify, connect, refreshScan,
  //            submitCredentials, changeWifi, reset, ... }
  // hasFormContext：仅在首次到达 READY 后置 true，并在 PROVISIONING /
  // PROVISIONED / ERROR 保持；AUTHORIZATION_REQUIRED 不算表单语境；
  // ERROR 时 ProvisionView 仅以 hasFormContext 判定是否保留配网表单
  return <button onClick={session.connect}>连接设备</button>
}

export function App() {
  return (
    <I18nProvider locale="zh-CN">
      <MyHost />
    </I18nProvider>
  )
}
```

## 依赖

| 依赖                     | 版本                  | 用途                                                                           |
| ------------------------ | --------------------- | ------------------------------------------------------------------------------ |
| `improv-wifi-serial-sdk` | `^2.8.1`              | Improv Wi-Fi Serial 协议官方 SDK（会话、扫描、配网）                           |
| `@improv-wifi/ble-sdk`   | `^2.0.0`              | 官方 Improv Wi-Fi BLE SDK core 类（`ImprovBluetoothLE`，BLE 会话、扫描、配网） |
| `esptool-js`             | `^0.6.0`              | 硬件复位（`HardReset` DTR/RTS 复位序列），**动态 import**，避免主包膨胀        |
| `react` / `react-dom`    | `^19.1.0`             | React 内核（配网 UI 与状态层）                                                 |
| `vue` / `vue-i18n`       | `^3.5.32` / `^9.14.5` | Vue 壳桥接与国际化                                                             |

开发依赖中 `@types/web-bluetooth`（`^0.0.21`）为 Web Bluetooth API 提供 TypeScript 类型声明。

`BleTransport` 当前通过深路径导入 `@improv-wifi/ble-sdk/dist/ble.js` 使用官方 `ImprovBluetoothLE` core 类（该包当前未提供 `exports` 字段），依赖已锁定 `^2.0.0`；上游未来若调整导出结构，需评估并适配导入路径。

## 配网流程

### 连接方式选择

浏览器同时支持 Web Serial 与 Web Bluetooth 时显示「连接方式」选择器（串口 / 蓝牙），默认串口；切换连接方式会重建对应传输的会话。仅支持一种时直接使用可用的传输。连接方式选择器在入口（IDLE）与连接失败（ERROR）视图均可用：IDLE 可选择连接方式并连接，ERROR 态会展示错误类别，可重试、切换连接方式，或取消返回入口（回到 IDLE）。

### Serial（Web Serial）流程

```
连接设备 → 设备信息 → 扫描选网 / 手动输入 → 密码 → 进度 → 成功 / 失败
```

1. **连接设备**：选择串口方式后点击「连接设备」，浏览器弹出 Web Serial 设备选择器，选择目标设备串口。
2. **设备信息**：连接成功后读取并展示设备信息（名称、固件、版本、芯片型号、操作系统等）。
3. **扫描选网 / 手动输入**：连接成功后进入表单视图，网络列表**持续扫描自动刷新**（对齐 esp-web-tools 的 `_syncScanning`，替代一次性 scan）；设备不支持扫描时降级为手动输入 SSID。网络条目按名称排序，显示信号强度与加密标记。
4. **密码**：输入 Wi-Fi 密码（可切换明文显示）。
5. **进度**：下发凭据后进入配网进度视图。
6. **成功 / 失败**：
   - 成功：展示「配网成功」页 + 设备信息 + 「访问设备」外链（设备返回的跳转 URL，仅 http/https 视为可安全打开）+ 「更换 Wi-Fi」按钮。
   - 失败：保留表单语境（设备信息 + 错误条 + 表单），可直接重试或更换 Wi-Fi。

### 蓝牙（BLE）流程

```
连接设备（浏览器蓝牙设备选择器）→ 授权（若需要）→ 设备信息（若有）
  → 扫描选网 / 手动输入 SSID → 密码 → 进度 → 成功 / 失败
```

1. **连接设备**：选择蓝牙方式后点击「连接设备」，浏览器弹出 Web Bluetooth 设备选择器，选择广播 Improv BLE Service 的设备。
2. **授权（若需要）**：设备处于 `AUTHORIZATION_REQUIRED` 时显示授权提示面板（不算表单语境），按设备要求完成物理授权（例如按下按键）；若设备支持 Identify，可点击「识别设备」，也可取消会话。Identify 失败时停留在当前授权视图并展示错误条；设备返回未授权错误码（`0x04`）时展示 `NOT_AUTHORIZED` 文案，设备因授权超时断开则展示连接断开错误（当前无客户端授权等待超时计时器）。
3. **设备信息（若有）**：授权后进入表单；若固件提供设备信息则展示设备信息卡，否则不渲染该卡片，直接进入表单。
4. **扫描选网 / 手动输入 SSID**：设备支持 Wi-Fi 扫描时通过一次扫描获取网络列表（点击「重新扫描」重新触发一轮扫描；最强网络预选与掉线回填等表单增强同样适用）；不支持扫描时显示「设备不支持自动扫描，请手动输入 Wi-Fi 名称」提示并降级为手动输入。
5. **密码**：输入 Wi-Fi 密码（可切换明文显示）。
6. **进度**：下发凭据后进入配网进度视图。
7. **成功 / 失败**：
   - 成功：展示「配网成功」页 + 设备信息（若有）+ 「访问设备」外链（设备返回 `nextUrl` 且为 http/https 时）；不提供「更换 Wi-Fi」、日志控制台与硬件复位入口（`changeWifi` / `console` / `resetDevice` 均为 `false`）。
   - 失败：配网阶段失败时 `hasFormContext` 保持为 `true`，保留表单语境（设备信息 + 错误条 + 表单），可直接重试；设备通过 Error State / RPC 返回未授权错误码（`0x04`）时展示 `NOT_AUTHORIZED` 文案，设备因授权超时断开或配网中意外断开时展示连接断开错误，可重新连接设备。

### 扫描与选网增强

表单显示期间（Serial / BLE 均适用）网络列表由 `subscribeSSIDs` 驱动，并叠加以下行为：

- **扫描刷新**：进入表单（READY）即订阅扫描，离开表单（进入配网/成功/连接态）自动取消；「重新扫描」按钮退化为「重新订阅」，立即触发新一轮扫描。Serial 通过 SDK 持续扫描约 3s 自动刷新；BLE 标准为一次性扫描 RPC，因此 BLE 只回调一次当前结果，需要刷新时点击「重新扫描」重新触发。
- **首次扫描宽限期**（`SCAN_GRACE_PERIOD = 12000ms`）：设备刚启动/刚烧录时首扫可能为空，宽限期内显示「正在扫描网络…」，宽限期结束仍无任何扫描结果才显示「未发现网络」空态，避免误报。
- **最强网络预选**：网络列表首次就绪（首个非空数组）时，自动预选信号最强（RSSI 最大）的网络写入 SSID 输入框；一旦用户手动输入或点选过，后续列表不再覆盖既有选择。
- **选中网络掉线回填**：当前选中的网络从后续扫描结果中消失时，把该 SSID 回填到手动输入框并提示「所选网络已不可用，可手动输入重试」，保留已输入的密码以便直接重连。

## 串口日志控制台

串口（Web Serial）配网视图提供「日志与控制台」入口（表单视图与配网成功页均有），用于查看设备串口原始日志、下载日志或对设备做硬件复位。入口按 `TransportCapabilities` 门控：Serial 支持 `console` / `resetDevice`；BLE 的 `console` / `resetDevice` 为 `false`，因此没有串口控制台与硬件复位入口。

- **进入方式**：点击配网视图的「日志与控制台」按钮，`enterConsole` 关闭 Improv 会话、取回裸串口端口，页面切换为 `ConsoleView` 控制台视图（保留设备信息等配网语境，退出后即可恢复配网）。
- **原始日志展示**：控制台从 `port.readable` 持续读取原始字节流，按行累积展示（`TextDecoder` 解码 + 按 `\n` 切行，未换行尾部暂存到下一 chunk）；读流结束或出错时显示「终端已断开」。
- **下载日志**：点击「下载日志」把已累积的全部原始文本导出为 `improvkit-logs.txt`。
- **硬件复位**：点击「复位设备」通过 esptool-js 的 `HardReset`（DTR/RTS 复位序列）重启设备。复位会重启设备、使当前 Improv 会话失效，成功后回到配网入口视图并提示「设备已复位，请重新连接以继续」——需重新连接设备才能继续配网。
- **退出控制台**：点击「退出」释放读流锁并恢复 Improv 会话，回到配网视图。

## 错误类别表

`DomainErrorCategory` 共十一类，上层界面只处理这些类别。`REQUEST_CANCELLED`（用户关闭浏览器设备选择器）刻意不提供文案，UI 对其静默，不进入 ERROR 状态。`NOT_AUTHORIZED` 仅在设备通过 Error State / RPC 返回未授权错误码（`0x04`）时映射，前端没有授权等待超时计时器；设备因授权超时断开按 `DISCONNECTED` 上报。

| 类别                   | 用户可见含义                                          |
| ---------------------- | ----------------------------------------------------- |
| `NOT_IMPROV_DEVICE`    | 该设备不是 Improv 设备                                |
| `DEVICE_WIFI_DISABLED` | 设备 Wi-Fi 已被禁用，请启用后重试                     |
| `UNABLE_TO_CONNECT`    | 无法连接该 Wi-Fi 网络                                 |
| `NOT_AUTHORIZED`       | 设备未授权，请完成授权后重试                          |
| `UNKNOWN_COMMAND`      | 设备不支持该操作                                      |
| `TIMEOUT`              | 操作超时，请重试                                      |
| `BAD_HOSTNAME`         | 主机名不被设备接受                                    |
| `INVALID_PACKET`       | 设备返回了无效数据                                    |
| `UNKNOWN_ERROR`        | 发生未知错误                                          |
| `DISCONNECTED`         | 与设备的连接已断开                                    |
| `REQUEST_CANCELLED`    | 用户关闭了浏览器设备选择器（静默，不进入 ERROR 状态） |

## 开发

```bash
# 在 weblink 根目录执行
pnpm --filter @weblink/improvkit test            # 单元 + 集成测试（vitest）
pnpm --filter @weblink/improvkit typecheck       # React 侧类型检查（tsc）
pnpm --filter @weblink/improvkit typecheck:vue    # Vue 侧类型检查（vue-tsc）
pnpm --filter @weblink/improvkit lint            # ESLint（--max-warnings 0）
pnpm --filter @weblink/improvkit format          # Prettier 格式化
```

**TDD 约定**：本 kit 按 TDD 开发，每个模块先写规格测试再实现。测试资产：

- **FakeImprovDevice**（`src/test/fakes/fakeImprovDevice.ts`）：Improv Serial 线协议帧编解码 + 脚本化假设备端口，可模拟设备信息、扫描结果、配网成功/失败、非 Improv 设备（静默）、设备 Wi-Fi 关闭（STOPPED）、中途断连等场景。
- **FakeBleSession**（`src/test/fakes/fakeBleSession.ts`）：BLE 会话测试替身（`EventTarget` 子类），可脚本化 `initialize` / `scanWifiNetworks` / `identify` / `provision` 行为，并手动派发 `state-changed` / `error-changed` / `disconnect` 事件（事件不带 detail，与上游 SDK 形态一致）。
- **真实 ImprovSerial 集成测试**（`src/test/integration/serialTransport.integration.spec.ts`）：`createSession` 未 mock，走真实 `new ImprovSerial(port, console)`，从线协议帧应答到 SDK 解析、状态映射、错误 reject 全程真实。
- **真实 ImprovBluetoothLE 集成测试**（`src/test/integration/bleTransport.integration.spec.ts`）：使用 fake `BluetoothDevice` / characteristics 驱动真实 `@improv-wifi/ble-sdk` 的 `ImprovBluetoothLE`，覆盖初始化、RPC 反馈、状态/错误特征通知与配网断开路径。

## 手动验收清单

前置：`pnpm dev` 启动聚合首页，浏览器打开 `/improvkit`（需 HTTPS 或 localhost 安全上下文），准备一台刷了 ESPHome `improv_serial` 固件的真实 ESP32；BLE 条目另需一台刷了 ESPHome `improv_ble` 固件的真实 ESP32（使用 Chrome/Edge 桌面或 Android Chrome）。

| #   | 场景                     | 操作步骤                                                                                            | 预期                                                                                                                                                                              |
| --- | ------------------------ | --------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | 能力门（非安全上下文）   | 用 http:// 非 localhost 地址打开页面                                                                | 显示「串口和蓝牙功能需要安全上下文，请通过 HTTPS 或 localhost 访问此页面」提示，无配网入口                                                                                        |
| 2   | 能力门（不支持浏览器）   | 用不支持目标 API 的浏览器（如旧版 Firefox / Safari）打开页面                                        | 显示「当前浏览器不支持 Web Serial 或 Web Bluetooth，请使用 Chrome 或 Edge 打开此页面」提示，无配网入口                                                                            |
| 3   | 完整配网（成功）         | 连接设备 → 选网 → 输密码 → 提交                                                                     | 进入配网进度 → 显示「配网成功」页 + 设备信息 + 「访问设备」外链 + 「更换 Wi-Fi」按钮                                                                                              |
| 4   | 设备信息展示             | 连接设备成功后                                                                                      | 展示设备名称、固件、版本、芯片型号等，与 ESP32 实际信息一致                                                                                                                       |
| 5   | 扫描选网                 | 连接成功后                                                                                          | 自动扫描并列出附近 Wi-Fi（按名称排序，显示信号强度与加密标记）                                                                                                                    |
| 6   | 手动输入                 | 设备不支持扫描时                                                                                    | 显示「设备不支持自动扫描，请手动输入 Wi-Fi 名称」提示，可手动输入 SSID                                                                                                            |
| 7   | 非 Improv 设备           | 连接一个非 Improv 设备（如普通串口设备）                                                            | 显示「该设备不是 Improv 设备」错误，可重试                                                                                                                                        |
| 8   | 密码错误                 | 输入错误 Wi-Fi 密码提交                                                                             | 显示「无法连接该 Wi-Fi 网络」错误，保留表单语境，可直接重试                                                                                                                       |
| 9   | 设备 Wi-Fi 关闭          | 设备 Wi-Fi 处于禁用状态时连接                                                                       | 显示「设备 Wi-Fi 已被禁用，请启用后重试」错误                                                                                                                                     |
| 10  | 中途拔线                 | 配网过程中拔掉 USB 线                                                                               | 显示「与设备的连接已断开」错误，可重新连接设备                                                                                                                                    |
| 11  | 更换 Wi-Fi               | 配网成功后点击「更换 Wi-Fi」                                                                        | 回到表单视图，可重新选网/输密码配网                                                                                                                                               |
| 12  | 取消设备选择             | 点击「连接设备」后在选择器里取消                                                                    | 无错误提示（静默），回到入口视图，可再次连接                                                                                                                                      |
| 13  | 语言切换                 | 在聚合首页切换中/英文                                                                               | 配网界面文案实时跟随切换                                                                                                                                                          |
| 14  | 持续扫描刷新             | 连接成功后保持表单视图，观察网络列表                                                                | 列表随设备持续扫描自动刷新（无需手动点「重新扫描」）                                                                                                                              |
| 15  | 首次扫描宽限期           | 连接刚启动/刚烧录的设备                                                                             | 宽限期内显示「正在扫描网络…」，宽限期结束仍无结果才显示「未发现网络」                                                                                                             |
| 16  | 最强网络预选             | 连接成功后首次出现网络列表                                                                          | 自动预选信号最强（RSSI 最大）的网络写入 SSID 输入框                                                                                                                               |
| 17  | 选中网络掉线回填         | 选中某网络后让该网络从扫描结果消失                                                                  | 该 SSID 回填到手动输入框并提示「所选网络已不可用，可手动输入重试」，密码保留                                                                                                      |
| 18  | 进入控制台看日志         | 表单视图点击「日志与控制台」                                                                        | 切换为串口控制台视图，实时展示设备原始串口日志                                                                                                                                    |
| 19  | 下载日志                 | 控制台内点击「下载日志」                                                                            | 下载 `improvkit-logs.txt`，内容与已展示的原始日志一致                                                                                                                             |
| 20  | 硬件复位                 | 控制台内点击「复位设备」                                                                            | 设备重启，回到配网入口视图并提示「设备已复位，请重新连接以继续」                                                                                                                  |
| 21  | 退出控制台恢复配网       | 控制台内点击「退出」                                                                                | 回到配网视图，可继续选网/输密码配网                                                                                                                                               |
| 22  | BLE 连接                 | Chrome/Edge 在 HTTPS 或 localhost 打开，选择蓝牙方式 → 点击「连接设备」                             | 浏览器弹出蓝牙设备选择器，选择目标设备后成功建立 BLE 连接并进入后续流程（授权/表单）                                                                                              |
| 23  | BLE `authorizer: none`   | 对 `authorizer: none` 的 `improv_ble` 设备连接后手动输入 SSID 配网                                  | 直接进入表单；无设备信息卡、不支持扫描时降级为手动输入；配网成功并展示设备返回的 `nextUrl`（若提供）                                                                              |
| 24  | BLE 按键授权 + Identify  | 对 `authorizer: binary_sensor` 的设备连接，按键授权并点击「识别设备」                               | 显示授权提示面板；按键授权后进入表单；配置 `status_indicator` 时 Identify 按钮可用并触发设备指示                                                                                  |
| 25  | BLE 密码错误             | BLE 输入错误 Wi-Fi 密码提交                                                                         | 显示「无法连接该 Wi-Fi 网络」错误，保留表单语境，可直接重试                                                                                                                       |
| 26  | BLE 未授权/授权超时断开  | 设备通过 Error State/RPC 返回未授权错误码；或授权超时后设备断开连接                                 | 前者显示 `NOT_AUTHORIZED` 文案「设备尚未授权，请完成授权后重试」；后者显示「与设备的连接已断开」                                                                                  |
| 27  | BLE 长 SSID/密码         | BLE 使用较长 SSID 与密码配网                                                                        | 配网成功，凭据完整下发（设备正常连接该 Wi-Fi）                                                                                                                                    |
| 28  | BLE 成功页能力差异       | BLE 配网成功后观察成功页                                                                            | 不显示「更换 Wi-Fi」按钮、日志控制台与硬件复位入口；无设备信息能力时不显示设备信息卡                                                                                              |
| 29  | BLE 配网中意外断开       | BLE 配网过程中断开设备电源/蓝牙                                                                     | 显示「与设备的连接已断开」错误，可重新连接设备                                                                                                                                    |
| 30  | 浏览器能力门与传输选择器 | 分别在 Chrome/Edge 与不支持目标 API 的浏览器（如旧版 Firefox / Safari）打开页面；并触发一次连接失败 | 同时支持两种传输时显示串口/蓝牙选择器（入口 IDLE 与失败 ERROR 态均可用，ERROR 可重试、切换或取消返回入口）并默认串口；仅支持一种时直接使用；两种都不支持/非安全上下文时显示能力门 |
