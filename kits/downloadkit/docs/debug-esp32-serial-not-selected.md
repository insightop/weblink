# ESP32 下载报错「请先选择烧录器连接 / Serial port is not selected」根因分析与修复

> 日期：2026-08-09 分析 · 2026-10-17 复核并修复 · 状态：**已修复**
>
> 初版分析有两处结论错误，已在下方「勘误」中更正。

## 一、报错现象

已通过 Web Serial 选中正确串口，点击下载后仍报：

- 中文：`请先选择烧录器连接`
- debugMessage：`Serial port is not selected`

stm32/ch32/gd32 的串口下载正常。

## 二、报错抛出点

`DownloadSession.run()`（[`src/core/session/DownloadSession.ts`](../src/core/session/DownloadSession.ts)）中 `defersTransportOpen === true` 的分支。

只有 **ESP32 Serial 协议** 设了 `defersTransportOpen = true`（[`Esp32SerialProtocol.ts:17`](../src/protocols/esp32/serial/Esp32SerialProtocol.ts)），所以只有 ESP32 会走到这条分支。

---

## 三、勘误（初版分析的两处错误结论）

### 勘误 1：`isDeviceReady` 并非「自诞生起从未实现」

初版称该契约「始终只有调用方和测试 mock，从无实现」。**错误**。在 2026-06-18 那批重构之前，它是有实现的：

| 提交 `457ed6f`（2026-05-29，重构前） | 内容 |
|---|---|
| `kits/downloadkit/src/transports/types.ts:4` | `isDeviceReady?(): boolean;` —— 契约声明 |
| `kits/downloadkit/src/transports/serial/WebSerialTransport.ts:57` | `isDeviceReady(): boolean { return Boolean(this._port) }` —— **实现** |
| `kits/downloadkit/src/transports/usb/WebUsbTransport.ts:53`、`hid/WebHidTransport.ts:52` | 同样有实现 |
| `kits/downloadkit/src/features/flasher/services/flasherFacade.ts:177` | `prepared.transport.isDeviceReady?.()` —— 另一处调用方 |

它的语义是「**端口是否已被选中**」（`Boolean(this._port)`），不是「端口是否已打开」。

**丢失时机**：2026-06-18 的 `48c7ae4` 等一批「strip to pure I/O」重构把 transports 抽到 `@weblink/device-session`，
`Transport` 接口被简化成只有 `open/close/write/read`，`isDeviceReady` / `releaseSession` / `cancel` 三个成员被一并删除，
但 `DownloadSession` 仍在调用它们。此后 `isDeviceReady` 恒为 `undefined` → `?? false` → **恒报「未连接」**。

`pnpm --filter @weblink/downloadkit typecheck` 本来就能发现（现已消除）：

```
src/core/session/DownloadSession.ts(45,43): error TS2339: Property 'isDeviceReady' does not exist on type 'Transport'.
```

### 勘误 2：浏览器**不会**宽容「重复 open」

初版称 acquire 阶段 open 成功后「esptool 再 open 一次，靠浏览器宽容」。**错误**。
[MDN `SerialPort.open()`](https://developer.mozilla.org/en-US/docs/Web/API/SerialPort/open#exceptions)：
端口已打开时再次 `open()` 会 reject `InvalidStateError`；esptool-js 的 issue 中也出现过
`Failed to execute 'open' on 'SerialPort': The port is already open.`
（见 [esptool-js#239](https://github.com/espressif/esptool-js/issues/239)）。

这一点决定了修复方案：**交给 esptool-js 之前，端口必须处于关闭状态**，仅仅「跳过 open」是不够的。

> 推论：由于 `SessionManager.connect()` / `DeviceSession.acquire()` 历来都会预打开端口，
> 而 esptool-js 的 `Transport.connect()` 又强制 `SerialPort.open()`，这条链路在本次修复前
> 不可能走通。仓库中不存在 monorepo 之前的 ESP32 实现（`src/` 遗留代码里没有 esp32），
> 因此「以前好用」的版本已无从考证；能确认的是：仅删掉那个悬空判断，错误只会从
> 「请先选择烧录器连接」变成 `InvalidStateError: The port is already open.`（已用变异测试验证）。

---

## 四、根因（两层叠加，缺一不可）

### 根因 A：悬空契约导致 ESP32 恒判「未连接」（用户可见的报错）

见「勘误 1」。`DownloadSession` 调用了 2026-06-18 重构中已被删除的 `isDeviceReady`。

同时 `flasherFacade.startFlash()` 已经在两处守卫了「未选择连接」：

```ts
// flasherFacade.ts:300-307
} else {
  store.setDownloadResult("error");
  throw new Error(t("flasherPage.selectConnectionFirst"));   // ← 同一个用户提示
}
if (!prepared || prepared.pluginId !== plugin.id) {
  store.setDownloadResult("error");
  throw new Error(t("flasherPage.selectConnectionFirst"));
}
```

即 `DownloadSession` 里那次检查是**重复的、且在重构后已无法为真**的判断。

### 根因 B：会话层预打开端口，与 esptool-js 的强制 open 冲突

`DeviceSession.acquire()`（`packages/device-session/src/application/DeviceSession.ts:87`）无条件 `await transport.open()`，
且用的是 identity 里的 `lastConfig.baudRate`（ESP32 默认 460800）。随后：

| 阶段 | 调用 | 结果 |
|---|---|---|
| acquire | `WebSerialTransport.open()` → `SerialPort.open({baudRate: 460800})` | 端口打开 |
| `DownloadSession` | 原逻辑：检查 `isDeviceReady` | 恒 false → 抛错 |
| `EsptoolJsAdapter.connect()` | `loader.main()` → `detectChip()` → `connect()` → esptool `Transport.connect(romBaudrate=115200)` | `SerialPort.open()` → **InvalidStateError** |
| esptool `changeBaud()` | `disconnect()` → `connect(460800)` | 自身成对开关，没问题 |

注意第 3 行：即便 ESP32 能在 460800 直接握手，acquire 的波特率也不等于 esptool 握手用的 `romBaudrate`(115200)，
所以「让 esptool 复用已打开的端口」是行不通的——必须以它自己的波特率重新打开。

---

## 五、各协议现状对比

| 协议 | defersTransportOpen | open 权 | 修复前 | 修复后 |
|---|---|---|---|---|
| ESP32 Serial | ✅ `true` | 交给 esptool-js | 恒报「未连接」 | ✅ 走通 |
| STM32 Serial | 无 | `DownloadSession.open()`（acquire 已 open，幂等） | 能走通 | 不变 |
| CH32 Serial | 无 | 同上；`WchUartIspSession.open()` 再取 reader/writer | 能走通 | 不变 |
| GD32 Serial | 无 | 同 STM32 | 能走通 | 不变 |

---

## 六、已实施的修复

**设计取向**：`defersTransportOpen` 的语义是「**该协议的 open 权完全交给协议自身**」（旧实现注释原文）。
在当下的组合根下，端口早已被 `DeviceSession.acquire()` 打开，因此这个契约只做到「不调用 open()」是不够的，
必须补上对偶的一半：**会话层让出句柄，交给协议一个已关闭的端口**。

单一改动点：`DownloadSession.run()` 的 `deferOpen` 分支，由「检查悬空契约并抛错」改为「关闭端口以交还句柄」。

```ts
const deferOpen = this.deps.protocol.defersTransportOpen === true;
if (deferOpen) {
  // 协议自行 open（esptool-js 的 `Transport.connect()` 内部调用 `SerialPort.open()`，
  // 端口已打开时会抛 InvalidStateError）。会话层此前已通过 `DeviceSession.acquire()`
  // 打开过端口，故此处交还句柄，让协议从关闭状态接管。
  await this.deps.transport.close();
} else {
  await this.deps.transport.open();
}
```

选择该位置而非 `EsptoolJsAdapter` 的理由：

- `defersTransportOpen` 是协议层已有的单一事实来源，无需新增接口或向 `FlasherSession` / `DeviceSession` 透传开关；
- 「未选择连接」的守卫本就已在 `flasherFacade.startFlash()` 存在（见根因 A），删掉 `DownloadSession` 里的重复判断是 DRY 收敛，**用户可见文案不变**；
- 顺带消除 `DownloadSession` 中 `isDeviceReady` 与孤儿 `i18n` import。

**未采用**的方案：让 `DeviceSession.acquire()` 支持「deferOpen 时不预打开」。它少一次无谓的 open/close，
但需要把开关从 `FlasherProtocol` 透传到 `DeviceSession`（或把 `defersTransportOpen` 上移到 `FlasherPlugin` 并同步
`FlasherSession` / `flasherFacade` / 多处 spec），属于契约层重构，收益有限，暂不做。

### 修复后的串口开关序列

```
acquire  open(460800)
   ↓     close()            ← 本次新增：交还句柄
esptool  open(115200)       ← detectChip 握手
   ↓     close() / open(460800)   ← changeBaud
writeFlash …
reset → after("hard_reset") → adapter.disconnect() → close()
```

### 验证

新增/更新测试（`kits/downloadkit`，vitest）：

| 用例 | 覆盖 |
|---|---|
| `DownloadSession.spec.ts` › hands over a closed transport when protocol.defersTransportOpen | 根因 A：deferOpen 分支改为 close 而非抛错 |
| `DownloadSession.spec.ts` › opens the transport itself when the protocol does not defer | 非 deferOpen 分支不回归 |
| `DownloadSession.spec.ts` › leaves the port closed for esptool-js so its Transport.connect can open it | 根因 A+B：用「已打开再 open 即抛 InvalidStateError」的假串口复现线上报错 |
| `Esp32PortHandover.spec.ts` › lets esptool-js open the port itself after DeviceSession.acquire() opened it | 真实 `Esp32SerialProtocol` + `EsptoolJsAdapter` + esptool-js 开关语义，端到端断言 `[460800, 115200, 460800]` |

变异测试（把新增的 `close()` 注释掉）：上述 4 个用例中 3 个转红，报错为
`InvalidStateError: The port is already open.`，确认测试确实锁住了根因 B。

回归：`packages/device-session` 53 项全绿（未改动）；`kits/downloadkit` 由 `136 passed / 3 failed` 变为 `139 passed / 3 failed`（3 项失败为下述预存在问题，与本次改动无关）。
`vue-tsc` 报错数 65 → 63（消除了 `isDeviceReady` 与 `fakePlan` 形状两处，未新增）。

---

## 七、发现但未处理的预存在问题（另行确认后再做）

1. **`kits/downloadkit` 有 3 个既有失败用例，且恰好都在 ESP32 路径上**：
   `EsptoolJsAdapter.spec.ts`（2 个）与 `Esp32SerialProtocol.spec.ts`（1 个）。
   根因是测试用 `vi.mock("@/protocols/...")`，而 `@weblink/vite-config` 的 `kitBaseConfig` 里
   `resolve.alias` 是空的（`alias: {}`），`@` 从未被解析 → mock 不生效 → 加载真实 esptool-js 后失败。
   修复方式是给 downloadkit 的 test 配置补 `@` → `src` 别名（约 1 行），但属于独立问题，未夹带进本次修复。
   这意味着**本次新增的 `Esp32PortHandover.spec.ts` 是 ESP32 路径当前唯一真正生效的回归测试**。
2. **四个 serial 插件的 `createTransport` 参数错位**：
   `new WebSerialTransport(Number(normalized.baudRate))` 把波特率当 `port` 传，
   而 `WebSerialTransport` 构造签名是 `(port, baudRate)`。目前所有内置插件的
   `canSelectConnection` 均为 `true`，`startFlash()` 不会走 `plugin.createTransport()` 分支，故为**死代码 + 类型破损**
   （`esp32Serial.plugin.ts(58,35)` 等 4 处 TS2345）。
3. `DownloadSession` 仍在调用 `transport.releaseSession?.()` 与 `transport.cancel?.()`，
   这两个成员同样在 2026-06-18 重构中被移出 `Transport` 接口（现为 2 处 TS2339）。
   影响：ESP32 取消下载时无法通过 transport 中断 esptool 的 pending I/O（`cancel` 为空操作）。
4. 全仓 `vue-tsc` 尚有 63 处历史类型错误（`HIDDevice`/`vendor` 无声明等），`vite build` 不跑类型检查所以能发布。
