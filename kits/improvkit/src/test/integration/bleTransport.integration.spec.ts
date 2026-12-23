import { describe, expect, it, vi } from 'vitest'
import {
  IMPROV_BLE_CAPABILITIES_CHARACTERISTIC,
  IMPROV_BLE_CURRENT_STATE_CHARACTERISTIC,
  IMPROV_BLE_ERROR_STATE_CHARACTERISTIC,
  IMPROV_BLE_RPC_COMMAND_CHARACTERISTIC,
  IMPROV_BLE_RPC_RESULT_CHARACTERISTIC,
  IMPROV_BLE_SERVICE,
  type Logger,
} from '@improv-wifi/ble-sdk/dist/const.js'
import type { DomainErrorCategory } from '../../domain/errors'
import { DomainProvisioningError } from '../../domain/errors'
import type { Ssid } from '../../domain/types'
import { BleTransport, type BleTimeouts } from '../../infrastructure/ble/bleTransport'

/**
 * BLE transport 集成测试：使用 fake BluetoothDevice / characteristics 驱动
 * 【真实】@improv-wifi/ble-sdk 的 ImprovBluetoothLE，全程走真实 SDK 的
 * 初始化、RPC 反馈、状态/错误特征通知与配网断开路径。
 */

const SILENT_LOGGER: Logger = {
  log: () => {},
  error: () => {},
  debug: () => {},
}

function toDataView(bytes: number[]): DataView {
  return new DataView(Uint8Array.from(bytes).buffer)
}

function encodeRpcResult(command: number, values: string[]): DataView {
  const encoded: number[] = []
  for (const value of values) {
    const bytes = [...new TextEncoder().encode(value)]
    encoded.push(bytes.length, ...bytes)
  }
  return toDataView([command, encoded.length, ...encoded])
}

function readUint8Array(value: Uint8Array | ArrayBuffer | DataView): Uint8Array {
  if (value instanceof Uint8Array) return value
  if (value instanceof ArrayBuffer) return new Uint8Array(value)
  return new Uint8Array(value.buffer, value.byteOffset, value.byteLength)
}

class FakeCharacteristic extends EventTarget {
  value: DataView = toDataView([])
  notificationsStarted = false
  writes: Uint8Array[] = []
  onWrite?: (bytes: Uint8Array) => void
  private readonly read?: () => DataView | Promise<DataView>

  constructor(
    uuid: string,
    options: {
      read?: () => DataView | Promise<DataView>
      onWrite?: (bytes: Uint8Array) => void
    } = {},
  ) {
    super()
    this.uuid = uuid
    this.read = options.read
    this.onWrite = options.onWrite
  }

  readonly uuid: string

  async readValue(): Promise<DataView> {
    return this.read ? this.read() : this.value
  }

  async startNotifications(): Promise<this> {
    this.notificationsStarted = true
    return this
  }

  async writeValue(value: Uint8Array | ArrayBuffer | DataView): Promise<void> {
    const bytes = readUint8Array(value).slice()
    this.writes.push(bytes)
    this.onWrite?.(bytes)
  }

  notify(value: DataView): void {
    this.value = value
    this.dispatchEvent(new Event('characteristicvaluechanged'))
  }
}

type ProvisionOutcome = { kind: 'ok'; nextUrl?: string } | { kind: 'fail'; errorCode: number }

interface FakeBleScript {
  initialState?: number
  capabilities?: number
  deviceInfo?: string[]
  networks?: Array<{ ssid: string; rssi: number; security: string[] }>
  provisionOutcome?: ProvisionOutcome
  /** 每个 RPC 应答前的人工延迟（毫秒） */
  rpcDelayMs?: number
  /** 指定命令在第 N 次之后不再应答（例如 { 4: 1 } 表示首扫应答、后续扫描永久挂起） */
  hangCommandsAfter?: Partial<Record<number, number>>
  /** getPrimaryService 前等待的外部 gate（用于测试 initialize 期间被中断） */
  serviceLookupGate?: Promise<void>
  /** 真实 SDK initialize 读取当前状态并派发 state-changed 后断连（用于测试初始化被断连打断） */
  dropDuringInitialize?: boolean
  /** 每次收到 RPC 命令时回调（command、第几次调用），便于测试确定性同步 */
  onRpc?: (command: number, callCount: number) => void
}

class FakeDevice extends EventTarget {
  readonly name = 'fake-improv-ble'
  readonly gatt: FakeGatt

  constructor(script: FakeBleScript = {}) {
    super()
    this.gatt = new FakeGatt(this, script)
  }

  /** 设备侧主动断开（模拟物理断连），派发 gattserverdisconnected */
  dropConnection(): void {
    this.gatt.connected = false
    this.dispatchEvent(new Event('gattserverdisconnected'))
  }
}

class FakeGatt {
  connected = false
  getPrimaryServiceCalls = 0
  readonly rpcCallCounts: Record<number, number> = {}
  private readonly device: FakeDevice
  private readonly script: FakeBleScript
  private readonly stateChar: FakeCharacteristic
  private readonly errorChar: FakeCharacteristic
  private readonly rpcCommandChar: FakeCharacteristic
  private readonly rpcResultChar: FakeCharacteristic
  private readonly capabilitiesChar: FakeCharacteristic
  private currentState: number
  private errorState = 0
  private readonly networks: Array<{ ssid: string; rssi: number; security: string[] }>

  constructor(device: FakeDevice, script: FakeBleScript) {
    this.device = device
    this.script = script
    this.currentState = script.initialState ?? 2
    this.networks = script.networks ?? []
    this.capabilitiesChar = new FakeCharacteristic(IMPROV_BLE_CAPABILITIES_CHARACTERISTIC, {
      read: () => toDataView([this.script.capabilities ?? 0b111]),
    })
    this.stateChar = new FakeCharacteristic(IMPROV_BLE_CURRENT_STATE_CHARACTERISTIC, {
      read: () => toDataView([this.currentState]),
    })
    this.errorChar = new FakeCharacteristic(IMPROV_BLE_ERROR_STATE_CHARACTERISTIC, {
      read: () => {
        if (this.script.dropDuringInitialize) {
          // 状态特征已读完（SDK 已派发 state-changed）后，在读取 errorState
          // 期间异步断连，覆盖“initialize 中途 state-changed + 断连”场景
          return new Promise<DataView>((resolve) => {
            setTimeout(() => {
              this.device.dropConnection()
              resolve(toDataView([this.errorState]))
            }, 0)
          })
        }
        return toDataView([this.errorState])
      },
    })
    this.rpcResultChar = new FakeCharacteristic(IMPROV_BLE_RPC_RESULT_CHARACTERISTIC)
    this.rpcCommandChar = new FakeCharacteristic(IMPROV_BLE_RPC_COMMAND_CHARACTERISTIC, {
      onWrite: (bytes) => this.handleRpc(bytes),
    })
  }

  async connect(): Promise<void> {
    this.connected = true
  }

  disconnect(): void {
    if (!this.connected) return
    this.connected = false
    this.device.dispatchEvent(new Event('gattserverdisconnected'))
  }

  async getPrimaryService(uuid: string): Promise<FakeGatt> {
    this.getPrimaryServiceCalls += 1
    if (this.script.serviceLookupGate) await this.script.serviceLookupGate
    if (uuid !== IMPROV_BLE_SERVICE) {
      throw new DOMException('No Services matching UUID found in Device.', 'NotFoundError')
    }
    return this
  }

  async getCharacteristic(uuid: string): Promise<FakeCharacteristic> {
    switch (uuid) {
      case IMPROV_BLE_CURRENT_STATE_CHARACTERISTIC:
        return this.stateChar
      case IMPROV_BLE_ERROR_STATE_CHARACTERISTIC:
        return this.errorChar
      case IMPROV_BLE_RPC_COMMAND_CHARACTERISTIC:
        return this.rpcCommandChar
      case IMPROV_BLE_RPC_RESULT_CHARACTERISTIC:
        return this.rpcResultChar
      case IMPROV_BLE_CAPABILITIES_CHARACTERISTIC:
        return this.capabilitiesChar
      default:
        throw new DOMException(
          'No Characteristics matching UUID found in Service.',
          'NotFoundError',
        )
    }
  }

  /** 模拟设备侧状态变化（更新特征值并通知） */
  emitDeviceState(state: number): void {
    this.currentState = state
    this.stateChar.notify(toDataView([state]))
  }

  private handleRpc(payload: Uint8Array): void {
    const command = payload[0]
    const dataLength = payload[1]
    const data = payload.slice(2, 2 + dataLength)
    this.rpcCallCounts[command] = (this.rpcCallCounts[command] ?? 0) + 1
    this.script.onRpc?.(command, this.rpcCallCounts[command])
    const hangAfter = this.script.hangCommandsAfter?.[command]
    if (hangAfter !== undefined && this.rpcCallCounts[command] > hangAfter) {
      return // 无响应模式：让上层 RPC 挂起直至超时
    }
    if (this.script.rpcDelayMs !== undefined && this.script.rpcDelayMs > 0) {
      setTimeout(() => this.processRpc(command, data), this.script.rpcDelayMs)
      return
    }
    this.processRpc(command, data)
  }

  private processRpc(command: number, data: Uint8Array): void {
    switch (command) {
      case 3: {
        const info = this.script.deviceInfo ?? [
          'improv-ble-fw',
          '2.0.0',
          'ESP32-C3',
          'fake-improv-ble',
          'ESP-IDF',
          '5.1.2',
        ]
        this.rpcResultChar.notify(encodeRpcResult(3, info))
        break
      }
      case 4: {
        const values = this.networks.flatMap((network) => [
          network.ssid,
          String(network.rssi),
          network.security.join('/'),
        ])
        this.rpcResultChar.notify(encodeRpcResult(4, values))
        break
      }
      case 2: {
        this.rpcResultChar.notify(encodeRpcResult(2, []))
        break
      }
      case 1: {
        this.handleProvision(data)
        break
      }
      default:
        break
    }
  }

  private handleProvision(data: Uint8Array): void {
    const decoder = new TextDecoder()
    const ssidLen = data[0]
    const ssid = decoder.decode(data.slice(1, 1 + ssidLen))
    const pwLenOffset = 1 + ssidLen
    const pwLen = data[pwLenOffset]
    const password = decoder.decode(data.slice(pwLenOffset + 1, pwLenOffset + 1 + pwLen))
    void ssid
    void password
    const outcome = this.script.provisionOutcome ?? { kind: 'ok' }
    if (outcome.kind === 'ok') {
      this.emitDeviceState(3) // PROVISIONING
      this.rpcResultChar.notify(
        encodeRpcResult(1, outcome.nextUrl === undefined ? [] : [outcome.nextUrl]),
      )
    } else {
      this.errorState = outcome.errorCode
      this.errorChar.notify(toDataView([outcome.errorCode]))
    }
  }
}

function makeTransport(
  script: FakeBleScript = {},
  options: { timeouts?: Partial<BleTimeouts> } = {},
) {
  let device = new FakeDevice(script)
  const transport = new BleTransport({
    requestDevice: async () => device as unknown as BluetoothDevice,
    logger: SILENT_LOGGER,
    timeouts: options.timeouts,
  })
  return {
    transport,
    getDevice: () => device,
    // 供需要新设备实例的用例（如重连）使用
    createDevice(nextScript: FakeBleScript = {}) {
      device = new FakeDevice(nextScript)
      return device
    },
  }
}

describe('BleTransport integration with real ImprovBluetoothLE', () => {
  it('connects, reads device info, scans/sorts networks, and identifies', async () => {
    const { transport } = makeTransport({
      capabilities: 0b111,
      deviceInfo: ['fw-x', '1.2.3', 'ESP32-S3', 'ble-dev', 'ESP-IDF', '5.2'],
      networks: [
        { ssid: 'zeta', rssi: -70, security: ['NO'] },
        { ssid: 'Alpha', rssi: -40, security: ['WPA2-PSK'] },
      ],
    })

    const info = await transport.connect()

    expect(info).toEqual({
      name: 'ble-dev',
      firmware: 'fw-x',
      version: '1.2.3',
      chipFamily: 'ESP32-S3',
      osName: 'ESP-IDF',
      osVersion: '5.2',
    })
    expect(transport.state).toBe('READY')
    expect(transport.capabilities).toEqual({
      identify: true,
      console: false,
      changeWifi: false,
      resetDevice: false,
    })

    const networks = await transport.scan()
    expect(networks).toEqual<Ssid[]>([
      { name: 'Alpha', rssi: -40, secured: true },
      { name: 'zeta', rssi: -70, secured: false },
    ])

    await transport.identify()
    expect(transport.state).toBe('READY')
  })

  it('keeps AUTHORIZATION_REQUIRED after connect and follows device state notification', async () => {
    const { transport, getDevice } = makeTransport({ capabilities: 0b001, initialState: 1 })

    const info = await transport.connect()

    expect(transport.state).toBe('AUTHORIZATION_REQUIRED')
    // 无 deviceInfo 能力时返回全空设备信息
    expect(info).toEqual({
      name: '',
      firmware: '',
      version: '',
      chipFamily: '',
      osName: null,
      osVersion: null,
    })

    getDevice().gatt.emitDeviceState(2)
    expect(transport.state).toBe('READY')
  })

  it('provisions successfully with nextUrl and ignores the expected disconnect', async () => {
    const { transport, getDevice } = makeTransport({
      capabilities: 0b001,
      provisionOutcome: { kind: 'ok', nextUrl: 'https://setup.example' },
    })
    await transport.connect()
    const errors: DomainErrorCategory[] = []
    transport.onError((c) => errors.push(c))

    const result = await transport.provision('MyWiFi', 'secret123')

    expect(result).toEqual({ nextUrl: 'https://setup.example' })
    expect(transport.state).toBe('PROVISIONED')
    expect(errors).toEqual([])
    expect(getDevice().gatt.connected).toBe(false)
  })

  it('maps a real SDK swallowed provision error (error-state 0x03) to UNABLE_TO_CONNECT', async () => {
    const { transport } = makeTransport({
      capabilities: 0b001,
      provisionOutcome: { kind: 'fail', errorCode: 0x03 },
    })
    await transport.connect()
    const errors: DomainErrorCategory[] = []
    transport.onError((c) => errors.push(c))

    const err = (await transport.provision('MyWiFi', 'wrong').catch((e: unknown) => e)) as {
      category?: string
    }

    expect(err.category).toBe('UNABLE_TO_CONNECT')
    expect(transport.state).toBe('ERROR')
    expect(errors).toEqual([])
  })

  it('reports DISCONNECTED on a real gattserverdisconnected event mid-session', async () => {
    const { transport, getDevice } = makeTransport({ capabilities: 0b001 })
    await transport.connect()
    const errors: DomainErrorCategory[] = []
    transport.onError((c) => errors.push(c))

    getDevice().dropConnection()

    await vi.waitFor(() => expect(errors).toEqual(['DISCONNECTED']))
    expect(transport.state).toBe('ERROR')
  })

  it('close() disconnects the fake GATT server and is idempotent', async () => {
    const { transport, getDevice } = makeTransport({ capabilities: 0b001 })
    await transport.connect()
    expect(getDevice().gatt.connected).toBe(true)

    await transport.close()
    await transport.close()

    expect(getDevice().gatt.connected).toBe(false)
    expect(transport.capabilities.identify).toBe(false)
  })

  it('aborts initialize on a mid-connect disconnect after state-changed without emitting READY', async () => {
    const { transport, getDevice } = makeTransport({
      capabilities: 0b001,
      initialState: 2,
      dropDuringInitialize: true,
    })
    const states: string[] = []
    const errors: DomainErrorCategory[] = []
    transport.onStateChange((s) => states.push(s))
    transport.onError((c) => errors.push(c))

    const err = (await transport.connect().catch((e: unknown) => e)) as DomainProvisioningError

    expect(err).toBeInstanceOf(DomainProvisioningError)
    expect(err.category).toBe('DISCONNECTED')
    expect(errors).toEqual([])
    expect(states).toEqual(['CONNECTING', 'ERROR'])
    expect(transport.state).toBe('ERROR')
    expect(getDevice().gatt.connected).toBe(false)
  })

  it('close() during initialize aborts connect and disconnects GATT', async () => {
    let releaseGate: () => void = () => {}
    const gate = new Promise<void>((resolve) => (releaseGate = resolve))
    const { transport, getDevice } = makeTransport(
      { capabilities: 0b001, serviceLookupGate: gate },
      { timeouts: { initialize: 2000 } },
    )
    const states: string[] = []
    transport.onStateChange((s) => states.push(s))

    const connecting = transport.connect()
    await vi.waitFor(() => expect(getDevice().gatt.getPrimaryServiceCalls).toBe(1))
    expect(getDevice().gatt.connected).toBe(true)

    await transport.close()
    releaseGate()

    const err = (await connecting.catch((e: unknown) => e)) as DomainProvisioningError
    expect(err).toBeInstanceOf(DomainProvisioningError)
    expect(err.category).toBe('REQUEST_CANCELLED')
    expect(transport.state).toBe('IDLE')
    expect(getDevice().gatt.connected).toBe(false)
    expect(states).toEqual(['CONNECTING', 'IDLE'])
  })

  it('cleans up the session and SDK feedback lock when provision times out (no response)', async () => {
    const { transport, getDevice } = makeTransport(
      { capabilities: 0b001, hangCommandsAfter: { 1: 0 } },
      { timeouts: { provision: 30 } },
    )
    await transport.connect()
    const gatt = getDevice().gatt

    const err = (await transport
      .provision('MyWiFi', 'pw')
      .catch((e: unknown) => e)) as DomainProvisioningError

    expect(err.category).toBe('TIMEOUT')
    expect(transport.state).toBe('ERROR')
    expect(gatt.connected).toBe(false)
    expect(transport.capabilities.identify).toBe(false)
    await expect(transport.scan()).rejects.toMatchObject({ category: 'UNKNOWN_ERROR' })
  })

  it('cancel of subscribeSSIDs waits out rpc timeout and still cleans the SDK feedback lock', async () => {
    let notifyScanStarted: () => void = () => {}
    const scanStarted = new Promise<void>((resolve) => (notifyScanStarted = resolve))
    const { transport, getDevice } = makeTransport(
      {
        capabilities: 0b100,
        hangCommandsAfter: { 4: 1 },
        onRpc: (command, callCount) => {
          if (command === 4 && callCount === 2) notifyScanStarted()
        },
      },
      { timeouts: { rpc: 30 } },
    )
    await transport.connect()
    // 初始化期间自动首扫（第 1 次 cmd=4）已应答；订阅触发的第 2 次扫描挂起
    expect(getDevice().gatt.rpcCallCounts[4]).toBe(1)
    const seen: Array<Ssid[] | null> = []

    const cancel = transport.subscribeSSIDs((ssids) => seen.push(ssids))
    await scanStarted
    await cancel()

    expect(seen).toEqual([])
    expect(transport.state).toBe('ERROR')
    expect(getDevice().gatt.connected).toBe(false)
    expect(transport.capabilities.identify).toBe(false)
  })

  it('subscribeSSIDs timeout reports onChange(null) once and closes the session', async () => {
    const { transport, getDevice } = makeTransport(
      { capabilities: 0b100, hangCommandsAfter: { 4: 1 } },
      { timeouts: { rpc: 30 } },
    )
    await transport.connect()
    const seen: Array<Ssid[] | null> = []

    const cancel = transport.subscribeSSIDs((ssids) => seen.push(ssids))
    await vi.waitFor(() => expect(seen).toEqual([null]))

    expect(transport.state).toBe('ERROR')
    expect(getDevice().gatt.connected).toBe(false)
    await cancel()
    expect(seen).toEqual([null])
  })
})
