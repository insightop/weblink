/**
 * BLE 传输实现（infrastructure 层）：包装上游 @improv-wifi/ble-sdk 的
 * ImprovBluetoothLE 会话，把 SDK 事件/错误翻译为领域状态与错误类别。
 *
 * ## 上游 SDK 行为要点（已核实 dist/ble.js）
 * - 状态/错误变更事件均不带 detail，需读取 session.currentState / errorState；
 * - RPC 失败以【数值错误码】reject（_rpcFeedback.reject(state)），须经
 *   domain/errors.mapSdkErrorCode 映射（字符串消息仅串口 SDK 使用）；
 * - provision() 内部 catch 吞掉错误并返回 undefined，成功与否需结合
 *   session.currentState === PROVISIONED 与 errorState 判断；
 * - 配网成功后 SDK 主动派发 state-changed(PROVISIONED) 与 disconnect，
 *   该断开是预期行为，不得当作物理断连上报；
 * - scan/provision 走 sendRPCWithResponse，共用单条 RPC 反馈通道
 *   （_rpcFeedback 互斥锁），因此本层对 RPC 串行化，并在超时后清理会话避免
 *   锁永久占用；identify 走 sendRPC（仅 writeValue），不占用 _rpcFeedback，
 *   超时后不销毁会话/状态，仅以 TIMEOUT reject；
 * - 协议帧编解码完全由 SDK 负责，本层仅做状态/错误/能力适配。
 *
 * 注：当前依赖 @improv-wifi/ble-sdk@2.0.0 的 package.json 无 exports 字段，
 * 因而允许 dist/ble.js、dist/const.js 深路径导入；未来若上游加 exports
 * 需同步调整这些导入路径。
 */
import { ImprovBluetoothLE } from '@improv-wifi/ble-sdk/dist/ble.js'
import {
  IMPROV_BLE_SERVICE,
  ImprovCurrentState,
  hasGetWifiNetworksCapability,
  hasIdentifyCapability,
  type Logger,
} from '@improv-wifi/ble-sdk/dist/const.js'
import type { DomainErrorCategory } from '../../domain/errors'
import { DomainProvisioningError, mapSdkErrorCode } from '../../domain/errors'
import type {
  DeviceInfo,
  ImprovState,
  ProvisionResult,
  Ssid,
  TransportCapabilities,
} from '../../domain/types'
import type { ErrorListener, IImprovTransport, StateListener } from '../../domain/transport'

/** 可注入的超时配置（毫秒） */
export interface BleTimeouts {
  /** 连接 + 服务/特征发现 + 初始信息读取 */
  initialize: number
  /** 普通 RPC（scan / identify） */
  rpc: number
  /** 配网 RPC（设备连接 Wi-Fi 耗时较长） */
  provision: number
}

export const DEFAULT_BLE_TIMEOUTS: BleTimeouts = {
  initialize: 10_000,
  rpc: 15_000,
  provision: 60_000,
}

/**
 * 传输会话的最小抽象：复用 SDK ImprovBluetoothLE 的公开成员类型（设备信息 /
 * Wi-Fi 网络结构直接来自 SDK，不重复定义），并允许当前状态为任意数值以便
 * 单测注入 EventTarget 假会话；真实 SDK 实例以断言适配。
 */
type BleSessionMembers = Pick<
  ImprovBluetoothLE,
  | 'name'
  | 'errorState'
  | 'capabilities'
  | 'nextUrl'
  | 'deviceInfo'
  | 'wifiNetworks'
  | 'initialize'
  | 'close'
  | 'scanWifiNetworks'
  | 'identify'
  | 'provision'
>

export type ImprovBleSessionLike = BleSessionMembers &
  EventTarget & {
    currentState?: number | undefined
  }

/** 传输依赖：设备选择、会话创建、logger 与超时均可注入 */
export interface BleTransportDeps {
  requestDevice(): Promise<BluetoothDevice>
  createSession(device: BluetoothDevice, logger: Logger): ImprovBleSessionLike
  logger: Logger
  timeouts: Partial<BleTimeouts>
}

function defaultRequestDevice(): Promise<BluetoothDevice> {
  return navigator.bluetooth.requestDevice({
    filters: [{ services: [IMPROV_BLE_SERVICE] }],
  })
}

function defaultCreateSession(device: BluetoothDevice, logger: Logger): ImprovBleSessionLike {
  // 真实 SDK 实例字段结构与 ImprovBleSessionLike 对齐，收口 SDK 的私有字段差异
  return new ImprovBluetoothLE(device, logger) as unknown as ImprovBleSessionLike
}

/** 当前 SSID 订阅登记（session/订阅 identity 用于超时清理不误伤新订阅） */
interface SsidPoll {
  readonly session: ImprovBleSessionLike
  readonly cancel: () => Promise<void>
}

/** 会话事件监听登记 */
interface SessionHandlers {
  readonly session: ImprovBleSessionLike
  readonly unsubscribe: () => void
}

/** 内部超时标记：与设备/协议错误区分，用于映射 TIMEOUT */
class BleTimeoutError extends Error {
  constructor() {
    super('BLE operation timed out')
    this.name = 'BleTimeoutError'
  }
}

function errorNameOf(cause: unknown): string | undefined {
  if (cause !== null && typeof cause === 'object' && 'name' in cause) {
    const name = (cause as { name: unknown }).name
    if (typeof name === 'string') return name
  }
  return undefined
}

function isTimeoutError(cause: unknown): boolean {
  return cause instanceof BleTimeoutError || errorNameOf(cause) === 'TimeoutError'
}

/** BLE SDK reject 形态：数值错误码或已领域化错误；其余兜底 UNKNOWN_ERROR */
function categoryFromSdkFailure(cause: unknown): DomainErrorCategory {
  if (cause instanceof DomainProvisioningError) return cause.category
  if (typeof cause === 'number') return mapSdkErrorCode(cause)
  return 'UNKNOWN_ERROR'
}

function isDisconnectedError(cause: unknown): boolean {
  return cause instanceof DomainProvisioningError && cause.category === 'DISCONNECTED'
}

function describeCause(cause: unknown): string {
  if (cause instanceof Error) return cause.message
  return String(cause)
}

/** 会话 currentState 数值 → 领域状态 */
function mapBleState(code: number | undefined): ImprovState | undefined {
  switch (code) {
    case ImprovCurrentState.AUTHORIZATION_REQUIRED:
      return 'AUTHORIZATION_REQUIRED'
    case ImprovCurrentState.AUTHORIZED:
      return 'READY'
    case ImprovCurrentState.PROVISIONING:
      return 'PROVISIONING'
    case ImprovCurrentState.PROVISIONED:
      return 'PROVISIONED'
    default:
      return undefined
  }
}

/** 会话设备信息 → 领域 DeviceInfo：缺失时返回全空字段，不抛错 */
function mapDeviceInfo(session: ImprovBleSessionLike): DeviceInfo {
  const info = session.deviceInfo
  if (!info) {
    return {
      name: '',
      firmware: '',
      version: '',
      chipFamily: '',
      osName: null,
      osVersion: null,
    }
  }
  return {
    name: info.deviceName ?? '',
    firmware: info.firmwareName ?? '',
    version: info.firmwareVersion ?? '',
    chipFamily: info.hardwareChipVariant ?? '',
    osName: info.osName ?? null,
    osVersion: info.osVersion ?? null,
  }
}

/** security 数组仅含 NO 或为空视为开放，其余（YES / WPA* 等）视为加密 */
function isSecured(security: string[] | undefined): boolean {
  const entries = (security ?? []).filter((entry) => entry.length > 0)
  if (entries.length === 0) return false
  return entries.some((entry) => entry.toUpperCase() !== 'NO')
}

/** SDK wifiNetworks → 领域 Ssid[]，按名称排序 */
function mapWifiNetworks(networks: ImprovBleSessionLike['wifiNetworks'] | undefined): Ssid[] {
  return (networks ?? [])
    .map<Ssid>((network) => ({
      name: network.ssid,
      rssi: network.rssi,
      secured: isSecured(network.security),
    }))
    .sort((a, b) => a.name.toLowerCase().localeCompare(b.name.toLowerCase()))
}

/** initialize 失败类别：以 DOMException name 为主，英文消息仅保留必要兜底 */
function categoryForInitializeFailure(cause: unknown): DomainErrorCategory {
  if (cause instanceof DomainProvisioningError) return cause.category
  if (isTimeoutError(cause)) return 'TIMEOUT'
  const name = errorNameOf(cause)
  if (name === 'NotFoundError') return 'NOT_IMPROV_DEVICE'
  if (name === 'NetworkError') return 'DISCONNECTED'
  const message = cause instanceof Error ? cause.message : ''
  if (/No (Services|Characteristics) matching|(service|characteristic).*not found/i.test(message)) {
    return 'NOT_IMPROV_DEVICE'
  }
  if (/gattserverdisconnected|GATT server is disconnected/i.test(message)) {
    return 'DISCONNECTED'
  }
  return 'UNKNOWN_ERROR'
}

export class BleTransport implements IImprovTransport {
  private readonly deps: Pick<BleTransportDeps, 'requestDevice' | 'createSession'>
  private readonly logger: Logger
  private readonly timeouts: BleTimeouts
  private _state: ImprovState = 'IDLE'
  private session: ImprovBleSessionLike | null = null
  /** 当前会话是否已由 close()/connect 失败清理关闭（disconnect 忽略与 close 幂等共用） */
  private sessionClosed = false
  /** connect 初始化进行中：暂存/忽略 SDK 事件，拒绝并发操作 */
  private connecting = false
  /** 初始化中止器（disconnect / close 时让 connect 立即失败而非等到超时） */
  private abortConnect: ((error: Error) => void) | null = null
  /** error-changed 事件序号：用于区分 provision 期间的新错误与初始化遗留 errorState */
  private errorEventRevision = 0
  /** 是否已因物理断连上报过 DISCONNECTED：挂起 RPC 的失败据此合并为单次上报 */
  private disconnectedReported = false
  private unsubscribeSession: SessionHandlers | null = null
  private cancelSsidPoll: SsidPoll | null = null
  /** connect 代际 token：防止旧一代异步清理毁掉新一代会话 */
  private generation = 0
  /** RPC 串行队列：SDK 单条反馈通道同一时刻只允许一个待应答 RPC */
  private rpcChain: Promise<void> = Promise.resolve()
  /** 当前在途 RPC 的断连中止器（物理断连 / close 时尽快 settle） */
  private abortActiveRpc: (() => void) | null = null
  private readonly stateListeners = new Set<StateListener>()
  private readonly errorListeners = new Set<ErrorListener>()

  /** 未注入依赖回退到浏览器默认实现；默认值仅在此合并一次 */
  constructor(deps: Partial<BleTransportDeps> = {}) {
    this.logger = deps.logger ?? console
    this.timeouts = { ...DEFAULT_BLE_TIMEOUTS, ...(deps.timeouts ?? {}) }
    this.deps = {
      requestDevice: deps.requestDevice ?? defaultRequestDevice,
      createSession: deps.createSession ?? defaultCreateSession,
    }
  }

  get state(): ImprovState {
    return this._state
  }

  /** BLE 能力：identify 取决于活跃会话与 capability bit0；无控制台/换网/硬件复位 */
  get capabilities(): TransportCapabilities {
    const session = this.session
    return {
      identify:
        session !== null &&
        !this.sessionClosed &&
        !this.disconnectedReported &&
        hasIdentifyCapability(session.capabilities),
      console: false,
      changeWifi: false,
      resetDevice: false,
    }
  }

  onStateChange(listener: StateListener): () => void {
    this.stateListeners.add(listener)
    return () => this.stateListeners.delete(listener)
  }

  onError(listener: ErrorListener): () => void {
    this.errorListeners.add(listener)
    return () => this.errorListeners.delete(listener)
  }

  async connect(): Promise<DeviceInfo> {
    // 防重入：初始化中/已有活跃会话（陈旧会话除外）时拒绝
    if (this.connecting || this.state === 'CONNECTING') {
      throw new DomainProvisioningError('UNKNOWN_ERROR', 'connect already in progress')
    }
    let generation: number
    const stale = this.session
    if (stale) {
      if (!(this.sessionClosed || (this.disconnectedReported && this.state === 'ERROR'))) {
        throw new DomainProvisioningError('UNKNOWN_ERROR', 'connect already in progress')
      }
      generation = ++this.generation
      await this.teardownSession(stale, { generation, cancelPoll: true, clearRefs: true })
      // 清理期间可能被 close 取消或被新一代 connect 接管
      if (generation !== this.generation) {
        throw new DomainProvisioningError('REQUEST_CANCELLED')
      }
      if (this.connecting || this.session) {
        throw new DomainProvisioningError('UNKNOWN_ERROR', 'connect already in progress')
      }
    } else {
      generation = ++this.generation
    }
    let device: BluetoothDevice
    try {
      device = await this.deps.requestDevice()
    } catch (cause) {
      // 用户取消设备选择：Chrome 以 NotFoundError reject；保持 IDLE
      if (cause instanceof DOMException && cause.name === 'NotFoundError') {
        throw new DomainProvisioningError('REQUEST_CANCELLED')
      }
      throw cause
    }
    // close() 会递增 generation：取消在途 connect，禁止再创建 session/GATT
    if (generation !== this.generation) {
      throw new DomainProvisioningError('REQUEST_CANCELLED')
    }
    const session = this.deps.createSession(device, this.logger)
    this.session = session
    this.sessionClosed = false
    this.connecting = true
    this.disconnectedReported = false
    this.errorEventRevision = 0
    // 先订阅再初始化：initialize 期间由事件处理器按 connecting 标志暂存/忽略
    this.unsubscribeSession = {
      session,
      unsubscribe: this.attachSessionHandlers(session),
    }
    this.setState('CONNECTING')
    try {
      await this.raceConnectInitialize(session, this.timeouts.initialize)
      if (generation !== this.generation) {
        throw new DomainProvisioningError('REQUEST_CANCELLED')
      }
      this.connecting = false
      this.abortConnect = null
      const deviceInfo = mapDeviceInfo(session)
      // initialize 后按 currentState 一次性提交最终状态：授权态必须保持，
      // 其余（含 undefined）默认 READY
      this.setState(mapBleState(session.currentState) ?? 'READY')
      return deviceInfo
    } catch (cause) {
      const category = categoryForInitializeFailure(cause)
      if (generation === this.generation) {
        this.connecting = false
        this.abortConnect = null
      }
      await this.handleConnectFailure(session, generation)
      throw new DomainProvisioningError(category, describeCause(cause))
    }
  }

  async scan(): Promise<Ssid[] | null> {
    const session = this.requireActiveSession('scan')
    return this.scanNetworks(session)
  }

  subscribeSSIDs(onChange: (ssids: Ssid[] | null) => void): () => Promise<void> {
    const session = this.requireActiveSession('subscribeSSIDs')
    // 若已有旧订阅：尽力取消（不 await，避免阻塞新订阅返回；旧扫描经 RPC 队列
    // 串行化，不会与新扫描并发占用通道）
    const previous = this.cancelSsidPoll
    if (previous) {
      if (this.cancelSsidPoll === previous) this.cancelSsidPoll = null
      void previous.cancel().catch(() => {})
    }
    let cancelled = false
    let settled: Promise<void> = Promise.resolve()
    const poll: SsidPoll = {
      session,
      cancel: async (): Promise<void> => {
        if (!cancelled) {
          cancelled = true
          if (this.cancelSsidPoll === poll) this.cancelSsidPoll = null
        }
        await settled
      },
    }
    const task = (async () => {
      let outcome: Ssid[] | null | undefined
      try {
        // 复用 scanNetworks 的能力检查/RPC/映射/超时错误处理与反馈锁清理
        const ssids = await this.scanNetworks(session, poll)
        if (!cancelled) outcome = ssids
      } catch (cause) {
        // 物理断连由 onError 的 DISCONNECTED 通道上报，不回调 null；
        // 外部取消后不产生额外回调（scanNetworks 内已完成必要清理）
        if (this.disconnectedReported || isDisconnectedError(cause) || cancelled) return
        // 其余失败 scanNetworks 已按契约置 ERROR / 清理会话 / 降级 null
        outcome = null
      }
      // 消费方回调移出协议 try/catch：回调抛异常不得被当作扫描失败或触发二次回调
      if (outcome !== undefined) onChange(outcome)
    })()
    settled = task.catch(() => {})
    this.cancelSsidPoll = poll
    return poll.cancel
  }

  async provision(ssid: string, password: string): Promise<ProvisionResult> {
    const session = this.requireActiveSession('provision')
    // 记录调用前的 errorState 基线与错误事件序号：避免把初始化遗留的旧
    // errorState（SDK provision 吞错返回 undefined 时）误映射成本次失败
    const errorStateBaseline = session.errorState
    const errorRevisionBaseline = this.errorEventRevision
    let result: string | undefined
    try {
      result = await this.callRpc(
        session,
        () => session.provision(ssid, password),
        this.timeouts.provision,
      )
    } catch (cause) {
      if (this.disconnectedReported || isDisconnectedError(cause)) {
        throw new DomainProvisioningError('DISCONNECTED')
      }
      if (isTimeoutError(cause)) {
        await this.handleRpcTimeout(session)
        throw new DomainProvisioningError('TIMEOUT')
      }
      const errorCode = this.effectiveProvisionErrorState(
        session,
        errorStateBaseline,
        errorRevisionBaseline,
      )
      if (errorCode !== 0) {
        const category = mapSdkErrorCode(errorCode)
        this.setState('ERROR')
        throw new DomainProvisioningError(category)
      }
      const category = categoryFromSdkFailure(cause)
      this.setState('ERROR')
      throw new DomainProvisioningError(category)
    }
    if (this.disconnectedReported) {
      throw new DomainProvisioningError('DISCONNECTED')
    }
    // 成功判断优先：SDK 成功时置 currentState=PROVISIONED 并返回 nextUrl；
    // 失败时 catch 吞错返回 undefined——两者可能同时为 undefined/非 undefined，
    // 必须用 currentState 优先确认成功
    if (session.currentState === ImprovCurrentState.PROVISIONED || result !== undefined) {
      this.setState('PROVISIONED')
      return { nextUrl: result || session.nextUrl || undefined }
    }
    const errorCode = this.effectiveProvisionErrorState(
      session,
      errorStateBaseline,
      errorRevisionBaseline,
    )
    if (errorCode !== 0) {
      const category = mapSdkErrorCode(errorCode)
      this.setState('ERROR')
      throw new DomainProvisioningError(category)
    }
    // SDK 吞掉错误且没有可信的新 errorState：按未知错误处理
    this.setState('ERROR')
    throw new DomainProvisioningError('UNKNOWN_ERROR')
  }

  async identify(): Promise<void> {
    const session = this.requireActiveSession('identify')
    if (!hasIdentifyCapability(session.capabilities)) {
      throw new DomainProvisioningError('UNKNOWN_COMMAND')
    }
    try {
      // SDK identify 走 sendRPC（writeValue），不占用 _rpcFeedback；超时直接
      // reject TIMEOUT，不改变状态、不销毁会话，后续操作仍可继续
      await this.callRpc(session, () => session.identify(), this.timeouts.rpc)
    } catch (cause) {
      if (this.disconnectedReported || isDisconnectedError(cause)) {
        throw new DomainProvisioningError('DISCONNECTED')
      }
      if (isTimeoutError(cause)) {
        throw new DomainProvisioningError('TIMEOUT')
      }
      throw new DomainProvisioningError(categoryFromSdkFailure(cause))
    }
  }

  async close(): Promise<void> {
    const wasConnecting = this.connecting
    // 作废在途 connect / requestDevice：解析后发现 generation 变化不得再建会话
    this.generation += 1
    const abortConnect = this.abortConnect
    this.abortConnect = null
    this.connecting = false
    const session = this.session
    const shouldClose = session !== null && !this.sessionClosed
    if (wasConnecting) {
      // 取消在途连接后回到 IDLE，避免遗留 CONNECTING 状态阻塞后续 connect
      this.setState('IDLE')
    }
    // 中止 initialize 与在途 RPC，避免 close 等待超时
    abortConnect?.(new DomainProvisioningError('REQUEST_CANCELLED'))
    this.abortActiveRpc?.()
    if (shouldClose && session) {
      await this.teardownSession(session, { cancelPoll: true, clearRefs: true })
    } else if (!session) {
      // 无会话时兜底取消残留订阅登记（若有）
      const poll = this.cancelSsidPoll
      if (poll) {
        this.cancelSsidPoll = null
        await poll.cancel().catch(() => {})
      }
    }
  }

  // ---------------------------------------------------------------------------
  // 内部实现
  // ---------------------------------------------------------------------------

  private requireActiveSession(operation: string): ImprovBleSessionLike {
    if (this.connecting || this.state === 'CONNECTING' || !this.session || this.sessionClosed) {
      throw new DomainProvisioningError('UNKNOWN_ERROR', `${operation} requires an active session`)
    }
    return this.session
  }

  /**
   * provision 失败时判断可信的 errorState：
   * - 有新 error-changed 事件（即使值与基线相同）→ 本次新错误；
   * - 无事件但 errorState 值变化（宿主直接赋值）→ 本次新错误；
   * - 与调用前基线相同且无新事件 → 视为初始化遗留的旧值，返回 0 忽略。
   */
  private effectiveProvisionErrorState(
    session: ImprovBleSessionLike,
    baseline: number,
    revisionBaseline: number,
  ): number {
    const current = session.errorState
    if (current === 0) return 0
    if (this.errorEventRevision !== revisionBaseline) return current
    if (current !== baseline) return current
    return 0
  }

  /** scan 共用实现：能力不足返回 null；错误按契约映射，断连合并为 DISCONNECTED */
  private async scanNetworks(
    session: ImprovBleSessionLike,
    poll?: SsidPoll,
  ): Promise<Ssid[] | null> {
    if (!hasGetWifiNetworksCapability(session.capabilities)) return null
    try {
      await this.callRpc(
        session,
        () => session.scanWifiNetworks().then(() => undefined),
        this.timeouts.rpc,
      )
      return mapWifiNetworks(session.wifiNetworks)
    } catch (cause) {
      if (this.disconnectedReported || isDisconnectedError(cause)) {
        throw new DomainProvisioningError('DISCONNECTED')
      }
      if (isTimeoutError(cause)) {
        await this.handleRpcTimeout(session, poll)
        throw new DomainProvisioningError('TIMEOUT')
      }
      const category = categoryFromSdkFailure(cause)
      if (category === 'UNKNOWN_COMMAND') return null
      this.setState('ERROR')
      throw new DomainProvisioningError(category)
    }
  }

  /** 串行执行 RPC，并在真正开始时做会话代际/断连守卫与超时保护 */
  private callRpc<T>(
    session: ImprovBleSessionLike,
    start: () => Promise<T>,
    timeoutMs: number,
  ): Promise<T> {
    const run = this.rpcChain.then(() => {
      if (this.session !== session || this.sessionClosed) {
        return Promise.reject(
          new DomainProvisioningError('UNKNOWN_ERROR', 'session is no longer active'),
        )
      }
      if (this.disconnectedReported) {
        return Promise.reject(new DomainProvisioningError('DISCONNECTED'))
      }
      return this.raceWithTimeoutAndDisconnect(start, timeoutMs)
    })
    this.rpcChain = run.then(
      () => undefined,
      () => undefined,
    )
    return run
  }

  /**
   * 通用异步竞速 helper：超时 → BleTimeoutError；外部 abort（断连 / close）
   * 通过 registerAbort 注入并立即 settle，避免挂到超时。
   */
  private raceOperation<T>(
    start: () => Promise<T>,
    timeoutMs: number,
    registerAbort: (abort: (error: Error) => void) => () => void,
  ): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      let settled = false
      let timer: ReturnType<typeof setTimeout> | null = null
      let unregisterAbort: (() => void) | null = null
      const finish = (fn: () => void): void => {
        if (settled) return
        settled = true
        if (timer !== null) clearTimeout(timer)
        unregisterAbort?.()
        unregisterAbort = null
        fn()
      }
      const abort = (error: Error): void => {
        finish(() => reject(error))
      }
      timer = setTimeout(() => {
        finish(() => reject(new BleTimeoutError()))
      }, timeoutMs)
      unregisterAbort = registerAbort(abort)
      let started: Promise<T>
      try {
        started = Promise.resolve(start())
      } catch (error) {
        finish(() => reject(error))
        return
      }
      started.then(
        (value) => finish(() => resolve(value)),
        (error) => finish(() => reject(error)),
      )
    })
  }

  /**
   * 对单个 RPC 施加超时与物理断连中止：
   * - 超时 reject BleTimeoutError（由调用方映射 TIMEOUT 并按需清理会话）；
   * - 断连/close 时立即 reject DISCONNECTED。
   */
  private raceWithTimeoutAndDisconnect<T>(start: () => Promise<T>, timeoutMs: number): Promise<T> {
    return this.raceOperation(start, timeoutMs, (abort) => {
      const onAbort = (): void => abort(new DomainProvisioningError('DISCONNECTED'))
      this.abortActiveRpc = onAbort
      return () => {
        if (this.abortActiveRpc === onAbort) this.abortActiveRpc = null
      }
    })
  }

  /** connect 初始化竞速：超时 / 断连(DISCONNECTED) / close(REQUEST_CANCELLED) 立即 settle */
  private raceConnectInitialize(session: ImprovBleSessionLike, timeoutMs: number): Promise<void> {
    return this.raceOperation(
      () => session.initialize(),
      timeoutMs,
      (abort) => {
        this.abortConnect = abort
        return () => {
          if (this.abortConnect === abort) this.abortConnect = null
        }
      },
    )
  }

  /**
   * 统一 session teardown：解绑事件监听 → 取消/解除扫描订阅 → 状态与引用
   * （仅当引用仍指向本 session）→ 尽力关闭底层会话。
   * 入口做 generation/session 引用守卫，异步等待后再以 session 引用守卫
   * 避免旧清理覆盖新一代会话；调用点按需组合 options。
   */
  private async teardownSession(
    session: ImprovBleSessionLike,
    options: {
      generation?: number
      errorState?: boolean
      clearRefs?: boolean
      cancelPoll?: boolean
      detachPoll?: SsidPoll
    } = {},
  ): Promise<boolean> {
    if (options.generation !== undefined && options.generation !== this.generation) return false
    if (this.session !== session) return false
    this.sessionClosed = true
    if (this.unsubscribeSession?.session === session) {
      const unsubscribe = this.unsubscribeSession.unsubscribe
      this.unsubscribeSession = null
      unsubscribe()
    }
    if (options.detachPoll) {
      // 超时自清理：仅当登记仍属于本次订阅时解除，不调用 cancel（避免自等待）
      if (this.cancelSsidPoll === options.detachPoll) this.cancelSsidPoll = null
    } else if (options.cancelPoll) {
      const poll = this.cancelSsidPoll?.session === session ? this.cancelSsidPoll : null
      if (poll) {
        this.cancelSsidPoll = null
        await poll.cancel().catch(() => {})
      }
    }
    // 异步取消期间可能已被 close / 新一代 connect 接管：只对仍指向本 session
    // 的引用执行状态与引用清理，旧清理不得覆盖新会话标记
    if (this.session === session) {
      if (options.errorState) this.setState('ERROR')
      if (options.clearRefs) {
        this.session = null
        this.sessionClosed = false
        this.disconnectedReported = false
      }
    }
    try {
      await session.close()
    } catch {
      // 尽力关闭，失败不影响主流程语义
    }
    return true
  }

  /** connect 初始化失败清理：摘监听、置 ERROR、尽力关闭并清会话引用 */
  private async handleConnectFailure(
    session: ImprovBleSessionLike,
    generation: number,
  ): Promise<void> {
    if (generation !== this.generation) return
    this.connecting = false
    this.abortConnect = null
    await this.teardownSession(session, {
      generation,
      errorState: true,
      cancelPoll: true,
      clearRefs: true,
    })
  }

  /**
   * RPC 超时后的会话清理：SDK 的 _rpcFeedback 在无应答时会永久占用，
   * 必须关闭会话使其失效。仅作用于当前活跃会话（幂等）；订阅自清理按
   * 订阅 identity 解除登记，不误伤新订阅也不自等待。
   */
  private async handleRpcTimeout(session: ImprovBleSessionLike, poll?: SsidPoll): Promise<void> {
    await this.teardownSession(session, {
      errorState: true,
      clearRefs: true,
      detachPoll: poll,
    })
  }

  /** 订阅会话三事件，返回一次性取消订阅函数 */
  private attachSessionHandlers(session: ImprovBleSessionLike): () => void {
    const onStateChanged = (): void => {
      if (this.session !== session || this.sessionClosed) return
      // connect 初始化期间暂存/忽略 SDK 状态事件，由 connect 收尾一次性提交
      if (this.connecting) return
      this.handleSdkState(session.currentState)
    }
    const onErrorChanged = (): void => {
      if (this.session !== session || this.sessionClosed) return
      // 记录错误事件序号供 provision 区分新错误与遗留 errorState；事件本身
      // 刻意不转发 onError：操作失败走 promise reject，避免双通道重复上报
      this.errorEventRevision += 1
    }
    const onDisconnect = (): void => {
      if (this.session !== session || this.sessionClosed) return
      // connect 初始化期间的断开属于本次 connect 失败：不走 onError，立即中止
      // initialize 让 connect() reject（避免挂到超时）
      if (this.connecting) {
        const abort = this.abortConnect
        this.abortConnect = null
        abort?.(new DomainProvisioningError('DISCONNECTED'))
        return
      }
      if (this.state === 'CONNECTING') return
      if (this.disconnectedReported) return
      // 已配网（含 provision 成功后的预期断开）：忽略（SDK 配网成功后会主动断开）
      if (this.state === 'PROVISIONED' || session.currentState === ImprovCurrentState.PROVISIONED) {
        return
      }
      this.disconnectedReported = true
      this.setState('ERROR')
      this.emitError('DISCONNECTED')
      // 让在途操作尽快以 DISCONNECTED reject（不与 onError 双报）
      const abort = this.abortActiveRpc
      this.abortActiveRpc = null
      abort?.()
    }
    session.addEventListener('state-changed', onStateChanged)
    session.addEventListener('error-changed', onErrorChanged)
    session.addEventListener('disconnect', onDisconnect)
    return () => {
      session.removeEventListener('state-changed', onStateChanged)
      session.removeEventListener('error-changed', onErrorChanged)
      session.removeEventListener('disconnect', onDisconnect)
    }
  }

  private handleSdkState(code: number | undefined): void {
    const mapped = mapBleState(code)
    if (!mapped) return
    this.setState(mapped)
  }

  private setState(next: ImprovState): void {
    if (this._state === next) return
    this._state = next
    for (const listener of this.stateListeners) listener(next)
  }

  private emitError(category: DomainErrorCategory): void {
    for (const listener of this.errorListeners) listener(category)
  }
}
