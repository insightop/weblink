import { describe, expect, it, vi } from 'vitest'
import type { Logger } from '@improv-wifi/ble-sdk/dist/const.js'
import { DomainProvisioningError, type DomainErrorCategory } from '../../domain/errors'
import type { DeviceInfo, ImprovState, Ssid } from '../../domain/types'
import { FakeBleSession } from '../../test/fakes/fakeBleSession'
import { createTransport } from '../createTransport'
import { SerialTransport } from '../serial/serialTransport'
import { BleTransport, type BleTimeouts } from './bleTransport'

/**
 * BleTransport 单测：注入 fakeBleSession（EventTarget 假会话），逐条验证
 * transport.ts 契约与 BLE 特有语义（授权态、能力位、SDK 吞错、预期断开等）。
 * 真实 ImprovBluetoothLE 的链路验证见
 * src/test/integration/bleTransport.integration.spec.ts。
 */

const SILENT_LOGGER: Logger = {
  log: () => {},
  error: () => {},
  debug: () => {},
}

function makeHarness(options: { session?: FakeBleSession; timeouts?: Partial<BleTimeouts> } = {}) {
  let session = options.session ?? new FakeBleSession()
  const device = { name: 'fake-device' } as unknown as BluetoothDevice
  const requestDevice = vi.fn(async (): Promise<BluetoothDevice> => device)
  const createSession = vi.fn(
    (_device: BluetoothDevice, _logger: Logger): FakeBleSession => session,
  )
  const transport = new BleTransport({
    requestDevice,
    createSession,
    logger: SILENT_LOGGER,
    timeouts: options.timeouts,
  })
  return {
    transport,
    device,
    requestDevice,
    createSession,
    get session() {
      return session
    },
    replaceSession(next: FakeBleSession) {
      session = next
    },
  }
}

describe('BleTransport.connect', () => {
  it('maps session.deviceInfo, initializes once and reaches READY for currentState=2', async () => {
    const { transport, session } = makeHarness()
    session.currentState = 2
    session.deviceInfo = {
      firmwareName: 'fw-1',
      firmwareVersion: 'v1',
      hardwareChipVariant: 'ESP32-C3',
      deviceName: 'dev',
      osName: 'ESP-IDF',
      osVersion: '5.1',
    }

    const info = await transport.connect()

    expect(info).toEqual<DeviceInfo>({
      name: 'dev',
      firmware: 'fw-1',
      version: 'v1',
      chipFamily: 'ESP32-C3',
      osName: 'ESP-IDF',
      osVersion: '5.1',
    })
    expect(transport.state).toBe('READY')
    expect(session.initializeCalls).toBe(1)
  })

  it('passes the injected logger to createSession', async () => {
    const session = new FakeBleSession()
    session.currentState = 2
    const createSession = vi.fn(
      (_device: BluetoothDevice, _logger: Logger): FakeBleSession => session,
    )
    const transport = new BleTransport({
      requestDevice: vi.fn(async () => ({}) as unknown as BluetoothDevice),
      createSession,
      logger: SILENT_LOGGER,
    })

    await transport.connect()

    expect(createSession).toHaveBeenCalledTimes(1)
    expect(createSession.mock.calls[0][1]).toBe(SILENT_LOGGER)
  })

  it('keeps AUTHORIZATION_REQUIRED after initialize resolves (connect still resolves)', async () => {
    const { transport, session } = makeHarness()
    session.currentState = 1

    const info = await transport.connect()

    expect(transport.state).toBe('AUTHORIZATION_REQUIRED')
    expect(info).toEqual<DeviceInfo>({
      name: '',
      firmware: '',
      version: '',
      chipFamily: '',
      osName: null,
      osVersion: null,
    })
  })

  it('reflects an already-provisioned device as PROVISIONED after connect', async () => {
    const { transport, session } = makeHarness()
    session.currentState = 4

    await transport.connect()

    expect(transport.state).toBe('PROVISIONED')
  })

  it('maps PROVISIONING initial state to PROVISIONING', async () => {
    const { transport, session } = makeHarness()
    session.currentState = 3

    await transport.connect()

    expect(transport.state).toBe('PROVISIONING')
  })

  it('defaults to READY when currentState is undefined after initialize', async () => {
    const { transport, session } = makeHarness()
    session.currentState = undefined

    await transport.connect()

    expect(transport.state).toBe('READY')
  })

  it('returns an all-empty DeviceInfo (no throw) when session.deviceInfo is absent', async () => {
    const { transport, session } = makeHarness()
    session.currentState = 2
    session.deviceInfo = undefined

    await expect(transport.connect()).resolves.toEqual({
      name: '',
      firmware: '',
      version: '',
      chipFamily: '',
      osName: null,
      osVersion: null,
    } satisfies DeviceInfo)
  })

  it('maps a user-cancelled device picker (NotFoundError) to REQUEST_CANCELLED and stays IDLE', async () => {
    const { transport, requestDevice, createSession } = makeHarness()
    requestDevice.mockRejectedValueOnce(new DOMException('cancelled', 'NotFoundError'))

    const err = (await transport.connect().catch((e: unknown) => e)) as DomainProvisioningError

    expect(err).toBeInstanceOf(DomainProvisioningError)
    expect(err.category).toBe('REQUEST_CANCELLED')
    expect(transport.state).toBe('IDLE')
    expect(createSession).not.toHaveBeenCalled()
  })

  it('leaks non-cancel requestDevice errors as-is and stays IDLE', async () => {
    const { transport, requestDevice } = makeHarness()
    const hostError = new Error('bluetooth adapter unavailable')
    requestDevice.mockRejectedValueOnce(hostError)

    await expect(transport.connect()).rejects.toBe(hostError)
    expect(transport.state).toBe('IDLE')
  })

  it('switches to CONNECTING while initialize is pending and rejects reentrant connect', async () => {
    const { transport, session, createSession } = makeHarness()
    let resolveInit: () => void = () => {}
    session.initBehavior = () => new Promise<void>((resolve) => (resolveInit = resolve))
    session.currentState = 2

    const first = transport.connect()
    await vi.waitFor(() => expect(transport.state).toBe('CONNECTING'))

    const err = (await transport.connect().catch((e: unknown) => e)) as DomainProvisioningError
    expect(err).toBeInstanceOf(DomainProvisioningError)
    expect(err.category).toBe('UNKNOWN_ERROR')
    expect(createSession).toHaveBeenCalledTimes(1)

    resolveInit()
    await first
    expect(transport.state).toBe('READY')
  })

  it.each([
    [
      'DOMException NotFoundError',
      new DOMException('missing', 'NotFoundError'),
      'NOT_IMPROV_DEVICE',
    ],
    [
      'service lookup error message',
      new Error('No Services matching UUID found in Device.'),
      'NOT_IMPROV_DEVICE',
    ],
    [
      'characteristic lookup error',
      new Error('No Characteristics matching UUID found in Service.'),
      'NOT_IMPROV_DEVICE',
    ],
    [
      'NetworkError GATT disconnect',
      new DOMException('GATT disconnected', 'NetworkError'),
      'DISCONNECTED',
    ],
    ['gattserverdisconnected message', new Error('gattserverdisconnected'), 'DISCONNECTED'],
    [
      'GATT server disconnected message',
      new Error('GATT Server is disconnected. Cannot perform GATT operations.'),
      'DISCONNECTED',
    ],
    [
      'DOMException TimeoutError',
      new DOMException('operation timed out', 'TimeoutError'),
      'TIMEOUT',
    ],
    ['service not found fallback message', new Error('service not found'), 'NOT_IMPROV_DEVICE'],
    ['generic error', new Error('boom'), 'UNKNOWN_ERROR'],
  ] as const)(
    'on initialize failure (%s) cleans up, sets ERROR before rejecting with %s',
    async (_label, cause, expectedCategory) => {
      const { transport, session } = makeHarness()
      session.initBehavior = async () => {
        throw cause
      }

      let stateAtReject: ImprovState = 'IDLE'
      const err = (await transport.connect().catch((e: unknown) => {
        stateAtReject = transport.state
        return e
      })) as DomainProvisioningError

      expect(err).toBeInstanceOf(DomainProvisioningError)
      expect(err.category).toBe(expectedCategory)
      expect(stateAtReject).toBe('ERROR')
      expect(session.closeCalls).toBe(1)
      // 僵尸会话防护：失败后不得保留活跃会话，后续操作走无会话守卫
      await expect(transport.scan()).rejects.toMatchObject({ category: 'UNKNOWN_ERROR' })
      // 不得误报 DISCONNECTED
      const errors: DomainErrorCategory[] = []
      transport.onError((c) => errors.push(c))
      expect(errors).toEqual([])
    },
  )

  it('preserves a DomainProvisioningError category thrown by initialize', async () => {
    const { transport, session } = makeHarness()
    session.initBehavior = async () => {
      throw new DomainProvisioningError('BAD_HOSTNAME')
    }

    const err = (await transport.connect().catch((e: unknown) => e)) as DomainProvisioningError

    expect(err.category).toBe('BAD_HOSTNAME')
    expect(transport.state).toBe('ERROR')
  })

  it('rejects TIMEOUT when initialize exceeds its timeout and cleans up', async () => {
    const { transport, session } = makeHarness({ timeouts: { initialize: 25 } })
    session.initBehavior = () => new Promise<void>(() => {})

    const err = (await transport.connect().catch((e: unknown) => e)) as DomainProvisioningError

    expect(err).toBeInstanceOf(DomainProvisioningError)
    expect(err.category).toBe('TIMEOUT')
    expect(transport.state).toBe('ERROR')
    expect(session.closeCalls).toBe(1)
  })

  it('suppresses SDK state-changed during initialize and commits final state once on resolve', async () => {
    const { transport, session } = makeHarness()
    let releaseInit: () => void = () => {}
    session.initBehavior = () =>
      new Promise<void>((resolve) => {
        // 真实 SDK initialize 读取状态会派发 state-changed：此时应被暂存/忽略
        session.currentState = 2 // AUTHORIZED -> READY
        session.emitStateChanged()
        releaseInit = resolve
      })
    const states: ImprovState[] = []
    transport.onStateChange((s) => states.push(s))

    const connecting = transport.connect()
    await vi.waitFor(() => expect(states).toEqual(['CONNECTING']))
    // 初始化尚未完成：不得提前对外进入 READY
    expect(transport.state).toBe('CONNECTING')

    // 最终设备状态为 AUTHORIZATION_REQUIRED：resolve 后须保持该态
    session.currentState = 1
    releaseInit()
    await connecting

    expect(states).toEqual(['CONNECTING', 'AUTHORIZATION_REQUIRED'])
    expect(transport.state).toBe('AUTHORIZATION_REQUIRED')
  })

  it('rejects a disconnect during initialize promptly as DISCONNECTED without onError', async () => {
    const { transport, session } = makeHarness({ timeouts: { initialize: 5000 } })
    const errors: DomainErrorCategory[] = []
    const states: ImprovState[] = []
    transport.onError((c) => errors.push(c))
    transport.onStateChange((s) => states.push(s))
    session.initBehavior = () =>
      new Promise<void>(() => {
        // 先派发 READY 的 state-changed，再物理断连：connect 期间不得向外发 READY/onError
        session.emitStateChanged(2)
        session.emitDisconnect()
      })

    const err = (await transport.connect().catch((e: unknown) => e)) as DomainProvisioningError

    expect(err).toBeInstanceOf(DomainProvisioningError)
    expect(err.category).toBe('DISCONNECTED')
    expect(errors).toEqual([])
    expect(states).toEqual(['CONNECTING', 'ERROR'])
    expect(transport.state).toBe('ERROR')
    expect(session.closeCalls).toBe(1)
  })

  it('rejects scan/subscribe/provision/identify while initialize is in progress', async () => {
    const { transport, session } = makeHarness()
    let releaseInit: () => void = () => {}
    session.capabilities = 0b111
    session.initBehavior = () => new Promise<void>((resolve) => (releaseInit = resolve))
    session.currentState = 2

    const connecting = transport.connect()
    await vi.waitFor(() => expect(transport.state).toBe('CONNECTING'))

    await expect(transport.scan()).rejects.toMatchObject({ category: 'UNKNOWN_ERROR' })
    expect(() => transport.subscribeSSIDs(() => {})).toThrowError(DomainProvisioningError)
    await expect(transport.provision('ssid', 'pw')).rejects.toMatchObject({
      category: 'UNKNOWN_ERROR',
    })
    await expect(transport.identify()).rejects.toMatchObject({ category: 'UNKNOWN_ERROR' })
    expect(session.scanCalls).toBe(0)
    expect(session.provisionCalls).toEqual([])
    expect(session.identifyCalls).toBe(0)
    expect(transport.state).toBe('CONNECTING')

    releaseInit()
    await connecting
    expect(transport.state).toBe('READY')
  })

  it('close() during pending requestDevice prevents session creation and rejects connect', async () => {
    const { transport, requestDevice, createSession } = makeHarness()
    let resolveDevice: (device: BluetoothDevice) => void = () => {}
    requestDevice.mockImplementationOnce(
      () => new Promise<BluetoothDevice>((resolve) => (resolveDevice = resolve)),
    )
    const device = { name: 'late-device' } as unknown as BluetoothDevice

    const connecting = transport.connect()
    await vi.waitFor(() => expect(requestDevice).toHaveBeenCalledTimes(1))
    await transport.close()
    resolveDevice(device)

    const err = (await connecting.catch((e: unknown) => e)) as DomainProvisioningError
    expect(err).toBeInstanceOf(DomainProvisioningError)
    expect(err.category).toBe('REQUEST_CANCELLED')
    expect(createSession).not.toHaveBeenCalled()
    expect(transport.state).toBe('IDLE')
  })

  it('close() during pending initialize aborts connect, closes the session, and allows reconnect', async () => {
    const { transport, session, replaceSession } = makeHarness()
    session.capabilities = 0b001
    session.initBehavior = () => new Promise<void>(() => {})
    session.currentState = 2

    const connecting = transport.connect()
    await vi.waitFor(() => expect(transport.state).toBe('CONNECTING'))
    await transport.close()

    const err = (await connecting.catch((e: unknown) => e)) as DomainProvisioningError
    expect(err).toBeInstanceOf(DomainProvisioningError)
    expect(err.category).toBe('REQUEST_CANCELLED')
    expect(session.closeCalls).toBe(1)
    expect(transport.state).toBe('IDLE')

    // 监听已解绑、会话已释放；新会话可正常连接
    const next = new FakeBleSession()
    next.currentState = 2
    next.capabilities = 0b001
    replaceSession(next)
    await transport.connect()
    expect(transport.state).toBe('READY')
    expect(next.initializeCalls).toBe(1)
  })
})

describe('BleTransport state events and capabilities', () => {
  it('maps state-changed events by reading session.currentState', async () => {
    const { transport, session } = makeHarness()
    session.currentState = 1
    await transport.connect()
    expect(transport.state).toBe('AUTHORIZATION_REQUIRED')

    session.emitStateChanged(2)
    expect(transport.state).toBe('READY')

    session.emitStateChanged(3)
    expect(transport.state).toBe('PROVISIONING')

    session.emitStateChanged(4)
    expect(transport.state).toBe('PROVISIONED')
  })

  it('ignores an undefined currentState on state-changed instead of inventing a state', async () => {
    const { transport, session } = makeHarness()
    session.currentState = 2
    await transport.connect()

    session.currentState = undefined
    session.emitStateChanged()

    expect(transport.state).toBe('READY')
  })

  it('does not emit duplicate state events when the next state equals the current state', async () => {
    const { transport, session } = makeHarness()
    session.currentState = 2
    const states: ImprovState[] = []
    transport.onStateChange((s) => states.push(s))
    await transport.connect()
    expect(states).toEqual(['CONNECTING', 'READY'])

    session.emitStateChanged(2)
    session.emitStateChanged(2)
    expect(states).toEqual(['CONNECTING', 'READY'])

    // provision 收尾重复 setState('PROVISIONED') 不应再派发一次
    session.provisionBehavior = async () => {
      session.currentState = 4
      session.emitStateChanged()
      return 'https://example.com/setup'
    }
    await transport.provision('MyWiFi', 'pw')
    expect(states).toEqual(['CONNECTING', 'READY', 'PROVISIONED'])
  })

  it('does not replay the current state on subscribe and returns an unsubscribe function', async () => {
    const { transport, session } = makeHarness()
    session.currentState = 2
    await transport.connect()

    const states: ImprovState[] = []
    const unsubscribe = transport.onStateChange((s) => states.push(s))
    expect(states).toEqual([])
    session.emitStateChanged(1)
    expect(states).toEqual(['AUTHORIZATION_REQUIRED'])
    unsubscribe()
    session.emitStateChanged(2)
    expect(states).toEqual(['AUTHORIZATION_REQUIRED'])
  })

  it('does not forward error-changed to onError', async () => {
    const { transport, session } = makeHarness()
    session.currentState = 2
    await transport.connect()
    const errors: DomainErrorCategory[] = []
    transport.onError((c) => errors.push(c))

    session.emitErrorChanged(3)

    expect(errors).toEqual([])
  })

  it('exposes BLE capabilities: identify only with active session and capability bit0', async () => {
    const { transport, session } = makeHarness()
    expect(transport.capabilities).toEqual({
      identify: false,
      console: false,
      changeWifi: false,
      resetDevice: false,
    })
    session.capabilities = 7
    session.currentState = 2
    await transport.connect()
    expect(transport.capabilities).toEqual({
      identify: true,
      console: false,
      changeWifi: false,
      resetDevice: false,
    })

    await transport.close()
    expect(transport.capabilities).toEqual({
      identify: false,
      console: false,
      changeWifi: false,
      resetDevice: false,
    })
  })

  it('reports identify=false when only non-identify capability bits are set', async () => {
    const { transport, session } = makeHarness()
    session.capabilities = 0b110
    session.currentState = 2
    await transport.connect()

    expect(transport.capabilities.identify).toBe(false)
  })
})

describe('BleTransport disconnect handling', () => {
  it('reports DISCONNECTED once and switches to ERROR on unexpected disconnect', async () => {
    const { transport, session } = makeHarness()
    session.currentState = 2
    await transport.connect()
    const errors: DomainErrorCategory[] = []
    transport.onError((c) => errors.push(c))

    session.emitDisconnect()
    session.emitDisconnect()

    expect(errors).toEqual(['DISCONNECTED'])
    expect(transport.state).toBe('ERROR')
  })

  it('turns a disconnect during CONNECTING into a connect failure without onError', async () => {
    const { transport, session } = makeHarness()
    session.initBehavior = () => new Promise<void>(() => {})
    session.currentState = 2
    const errors: DomainErrorCategory[] = []
    transport.onError((c) => errors.push(c))

    const connecting = transport.connect()
    await vi.waitFor(() => expect(transport.state).toBe('CONNECTING'))
    session.emitDisconnect()

    const err = (await connecting.catch((e: unknown) => e)) as DomainProvisioningError
    expect(err.category).toBe('DISCONNECTED')
    expect(errors).toEqual([])
    expect(transport.state).toBe('ERROR')
    expect(session.closeCalls).toBe(1)
  })

  it('rejects an in-flight scan promptly with DISCONNECTED without duplicate state/onError', async () => {
    const { transport, session } = makeHarness({ timeouts: { rpc: 2000 } })
    session.capabilities = 0b100
    session.currentState = 2
    await transport.connect()
    const errors: DomainErrorCategory[] = []
    transport.onError((c) => errors.push(c))
    session.scanBehavior = () => new Promise<void>(() => {})

    const scanning = transport.scan()
    await vi.waitFor(() => expect(session.scanCalls).toBe(1))
    session.emitDisconnect()

    const err = (await scanning.catch((e: unknown) => e)) as DomainProvisioningError
    expect(err).toBeInstanceOf(DomainProvisioningError)
    expect(err.category).toBe('DISCONNECTED')
    expect(errors).toEqual(['DISCONNECTED'])
    expect(transport.state).toBe('ERROR')
  })

  it('reconnects directly after an unexpected disconnect (stale session self-heal)', async () => {
    const session1 = new FakeBleSession()
    session1.currentState = 2
    const session2 = new FakeBleSession()
    session2.currentState = 2
    session2.deviceInfo = {
      firmwareName: 'fw2',
      firmwareVersion: 'v2',
      hardwareChipVariant: 'ESP32',
      deviceName: 'dev2',
      osName: null,
      osVersion: null,
    }
    let current = session1
    const transport = new BleTransport({
      requestDevice: vi.fn(async () => ({}) as unknown as BluetoothDevice),
      createSession: vi.fn(() => current),
      logger: SILENT_LOGGER,
    })
    await transport.connect()
    session1.emitDisconnect()
    expect(transport.state).toBe('ERROR')

    current = session2
    const info = await transport.connect()

    expect(transport.state).toBe('READY')
    expect(info.name).toBe('dev2')
    expect(session1.closeCalls).toBe(1)
    expect(session2.initializeCalls).toBe(1)
  })

  it('guards stale-session cleanup so an old cleanup cannot overwrite a newer session', async () => {
    const session1 = new FakeBleSession()
    session1.currentState = 2
    session1.capabilities = 0b001
    const session2 = new FakeBleSession()
    session2.currentState = 2
    session2.capabilities = 0b001
    let current = session1
    const transport = new BleTransport({
      requestDevice: vi.fn(async () => ({}) as unknown as BluetoothDevice),
      createSession: vi.fn(() => current),
      logger: SILENT_LOGGER,
    })
    await transport.connect()
    session1.emitDisconnect()
    let releaseClose: () => void = () => {}
    session1.closeBehavior = () =>
      new Promise<void>((resolve) => {
        releaseClose = resolve
      })

    // 旧会话清理卡在 close() 期间，新一代 connect 已接管并建立新会话
    current = session2
    const oldConnect = transport.connect()
    await vi.waitFor(() => expect(session1.closeCalls).toBe(1))
    await transport.connect()
    expect(transport.state).toBe('READY')

    releaseClose()
    const err = (await oldConnect.catch((e: unknown) => e)) as DomainProvisioningError
    expect(err).toBeInstanceOf(DomainProvisioningError)
    expect(err.category).toBe('REQUEST_CANCELLED')
    // 旧清理不得覆盖新会话引用/标记：仍为 READY 且 identify 能力保留
    expect(transport.state).toBe('READY')
    expect(transport.capabilities.identify).toBe(true)
    expect(session2.closeCalls).toBe(0)
    expect(session1.closeCalls).toBe(1)
  })
})

describe('BleTransport.scan', () => {
  it('rejects UNKNOWN_ERROR when never connected (state stays IDLE)', async () => {
    const { transport } = makeHarness()

    await expect(transport.scan()).rejects.toMatchObject({ category: 'UNKNOWN_ERROR' })
    expect(transport.state).toBe('IDLE')
  })

  it('returns null without calling SDK when wifi networks capability bit2 is missing', async () => {
    const { transport, session } = makeHarness()
    session.capabilities = 0b011
    session.currentState = 2
    await transport.connect()

    await expect(transport.scan()).resolves.toBeNull()
    expect(session.scanCalls).toBe(0)
    expect(transport.state).toBe('READY')
  })

  it('scans, maps security flags, and sorts by name', async () => {
    const { transport, session } = makeHarness()
    session.capabilities = 0b100
    session.currentState = 2
    await transport.connect()
    session.wifiNetworks = [
      { ssid: 'zeta', rssi: -70, security: ['NO'] },
      { ssid: 'Alpha', rssi: -40, security: ['WPA2-PSK'] },
      { ssid: 'guest', rssi: -55, security: [] },
      { ssid: 'mixed', rssi: -60, security: ['YES'] },
    ]

    const result = await transport.scan()

    expect(result).toEqual<Ssid[]>([
      { name: 'Alpha', rssi: -40, secured: true },
      { name: 'guest', rssi: -55, secured: false },
      { name: 'mixed', rssi: -60, secured: true },
      { name: 'zeta', rssi: -70, secured: false },
    ])
    expect(session.scanCalls).toBe(1)
  })

  it('treats only security arrays containing NO/empty as open', async () => {
    const { transport, session } = makeHarness()
    session.capabilities = 0b100
    session.currentState = 2
    await transport.connect()
    session.wifiNetworks = [
      { ssid: 'a', rssi: -1, security: ['NO'] },
      { ssid: 'b', rssi: -1, security: ['NO', 'NO'] },
      { ssid: 'c', rssi: -1, security: ['NO', 'WPA'] },
    ]

    const result = await transport.scan()

    expect(result?.find((n) => n.name === 'a')?.secured).toBe(false)
    expect(result?.find((n) => n.name === 'b')?.secured).toBe(false)
    expect(result?.find((n) => n.name === 'c')?.secured).toBe(true)
  })

  it('degrades to null on UNKNOWN_COMMAND (0x02) without touching state', async () => {
    const { transport, session } = makeHarness()
    session.capabilities = 0b100
    session.currentState = 2
    await transport.connect()
    session.scanBehavior = async () => {
      throw 0x02
    }

    await expect(transport.scan()).resolves.toBeNull()
    expect(transport.state).toBe('READY')
  })

  it('rejects the mapped category after switching state to ERROR first', async () => {
    const { transport, session } = makeHarness()
    session.capabilities = 0b100
    session.currentState = 2
    await transport.connect()
    session.scanBehavior = async () => {
      throw 0x03
    }

    let stateAtReject: ImprovState = 'IDLE'
    const err = (await transport.scan().catch((e: unknown) => {
      stateAtReject = transport.state
      return e
    })) as DomainProvisioningError

    expect(err.category).toBe('UNABLE_TO_CONNECT')
    expect(stateAtReject).toBe('ERROR')
  })

  it('rejects TIMEOUT and sets ERROR when the scan exceeds rpc timeout', async () => {
    const { transport, session } = makeHarness({ timeouts: { rpc: 25 } })
    session.capabilities = 0b100
    session.currentState = 2
    await transport.connect()
    session.scanBehavior = () => new Promise<void>(() => {})

    const err = (await transport.scan().catch((e: unknown) => e)) as DomainProvisioningError

    expect(err.category).toBe('TIMEOUT')
    expect(transport.state).toBe('ERROR')
  })
})

describe('BleTransport.subscribeSSIDs', () => {
  it('throws UNKNOWN_ERROR when never connected', () => {
    const { transport } = makeHarness()
    expect(() => transport.subscribeSSIDs(() => {})).toThrowError(DomainProvisioningError)
    try {
      transport.subscribeSSIDs(() => {})
    } catch (err) {
      expect((err as DomainProvisioningError).category).toBe('UNKNOWN_ERROR')
    }
  })

  it('calls onChange(null) once without scanning when wifi capability is missing', async () => {
    const { transport, session } = makeHarness()
    session.capabilities = 0
    session.currentState = 2
    await transport.connect()
    const seen: Array<Ssid[] | null> = []

    const cancel = transport.subscribeSSIDs((ssids) => seen.push(ssids))

    await vi.waitFor(() => expect(seen).toEqual([null]))
    await cancel()
    await cancel()
    expect(seen).toEqual([null])
    expect(session.scanCalls).toBe(0)
    expect(transport.state).toBe('READY')
  })

  it('performs a one-shot scan, maps/sorts results, calls onChange once, and cancel is idempotent', async () => {
    const { transport, session } = makeHarness()
    session.capabilities = 0b100
    session.currentState = 2
    await transport.connect()
    session.scanBehavior = async () => {
      session.wifiNetworks = [
        { ssid: 'zeta', rssi: -70, security: ['NO'] },
        { ssid: 'Alpha', rssi: -40, security: ['WPA2-PSK'] },
      ]
    }
    const seen: Array<Ssid[] | null> = []

    const cancel = transport.subscribeSSIDs((ssids) => seen.push(ssids))
    await vi.waitFor(() => expect(seen).toHaveLength(1))

    expect(seen[0]).toEqual<Ssid[]>([
      { name: 'Alpha', rssi: -40, secured: true },
      { name: 'zeta', rssi: -70, secured: false },
    ])
    await cancel()
    await cancel()
    expect(seen).toHaveLength(1)
    expect(session.scanCalls).toBe(1)
  })

  it('cancel waits for the in-flight scan and suppresses the late callback', async () => {
    const { transport, session } = makeHarness()
    session.capabilities = 0b100
    session.currentState = 2
    await transport.connect()
    let resolveScan: () => void = () => {}
    session.scanBehavior = () =>
      new Promise<void>((resolve) => {
        resolveScan = resolve
      })
    const seen: Array<Ssid[] | null> = []

    const cancel = transport.subscribeSSIDs((ssids) => seen.push(ssids))
    await vi.waitFor(() => expect(session.scanCalls).toBe(1))

    let cancelled = false
    const cancelDone = cancel().then(() => {
      cancelled = true
    })
    await Promise.resolve()
    expect(cancelled).toBe(false)

    resolveScan()
    await cancelDone
    expect(cancelled).toBe(true)
    expect(seen).toEqual([])
  })

  it('still cleans up the session when a cancelled in-flight scan times out', async () => {
    const { transport, session } = makeHarness({ timeouts: { rpc: 30 } })
    session.capabilities = 0b100
    session.currentState = 2
    await transport.connect()
    let notifyScanStarted: () => void = () => {}
    const scanStarted = new Promise<void>((resolve) => (notifyScanStarted = resolve))
    session.scanBehavior = () => {
      notifyScanStarted()
      return new Promise<void>(() => {})
    }
    const seen: Array<Ssid[] | null> = []

    const cancel = transport.subscribeSSIDs((ssids) => seen.push(ssids))
    await scanStarted
    await cancel()

    // 外部取消后底层扫描超时：不回调 null，但仍必须清理会话/SDK 反馈锁
    expect(seen).toEqual([])
    expect(session.closeCalls).toBe(1)
    expect(transport.capabilities.identify).toBe(false)
    await expect(transport.scan()).rejects.toMatchObject({ category: 'UNKNOWN_ERROR' })
    expect(session.scanCalls).toBe(1)
  })

  it('old scan timeout must not clear a newer subscription registration', async () => {
    const { transport, session } = makeHarness({ timeouts: { rpc: 30 } })
    session.capabilities = 0b100
    session.currentState = 2
    await transport.connect()
    let notifyOldScan: () => void = () => {}
    const oldScanStarted = new Promise<void>((resolve) => (notifyOldScan = resolve))
    let oldScan = true
    session.scanBehavior = () => {
      if (oldScan) {
        oldScan = false
        notifyOldScan()
      }
      return new Promise<void>(() => {})
    }
    const seen1: Array<Ssid[] | null> = []
    const seen2: Array<Ssid[] | null> = []
    const cancel1 = transport.subscribeSSIDs((ssids) => seen1.push(ssids))
    await oldScanStarted
    const cancel2 = transport.subscribeSSIDs((ssids) => seen2.push(ssids))
    // 等待旧扫描超时清理完成（新订阅的扫描会因会话清理失败回调 null）
    await vi.waitFor(() => expect(seen2).toEqual([null]))
    await cancel1()

    const internal = transport as unknown as { cancelSsidPoll: unknown }
    expect(internal.cancelSsidPoll).not.toBeNull()
    await cancel2()
    expect(seen1).toEqual([])
  })

  it('calls onChange(null) once when the scan times out (no explicit cancel)', async () => {
    const { transport, session } = makeHarness({ timeouts: { rpc: 30 } })
    session.capabilities = 0b100
    session.currentState = 2
    await transport.connect()
    session.scanBehavior = () => new Promise<void>(() => {})
    const seen: Array<Ssid[] | null> = []

    const cancel = transport.subscribeSSIDs((ssids) => seen.push(ssids))

    await vi.waitFor(() => expect(seen).toEqual([null]))
    expect(transport.state).toBe('ERROR')
    expect(session.closeCalls).toBe(1)
    await cancel()
    expect(seen).toEqual([null])
  })

  it('does not treat an onChange callback exception as a scan failure', async () => {
    const { transport, session } = makeHarness()
    session.capabilities = 0b100
    session.currentState = 2
    await transport.connect()
    session.scanBehavior = async () => {
      session.wifiNetworks = [{ ssid: 'home', rssi: -40, security: ['WPA2-PSK'] }]
    }
    let calls = 0

    const cancel = transport.subscribeSSIDs(() => {
      calls += 1
      throw new Error('consumer callback failed')
    })

    await vi.waitFor(() => expect(calls).toBe(1))
    await cancel()
    expect(calls).toBe(1)
    expect(transport.state).toBe('READY')
    expect(session.closeCalls).toBe(0)
  })

  it('calls onChange(null) once when the scan fails with UNKNOWN_COMMAND', async () => {
    const { transport, session } = makeHarness()
    session.capabilities = 0b100
    session.currentState = 2
    await transport.connect()
    session.scanBehavior = async () => {
      throw 0x02
    }
    const seen: Array<Ssid[] | null> = []

    transport.subscribeSSIDs((ssids) => seen.push(ssids))

    await vi.waitFor(() => expect(seen).toEqual([null]))
    expect(transport.state).toBe('READY')
  })

  it('calls onChange(null) and sets ERROR when the scan fails with a device error', async () => {
    const { transport, session } = makeHarness()
    session.capabilities = 0b100
    session.currentState = 2
    await transport.connect()
    session.scanBehavior = async () => {
      throw 0x03
    }
    const seen: Array<Ssid[] | null> = []

    transport.subscribeSSIDs((ssids) => seen.push(ssids))

    await vi.waitFor(() => expect(seen).toEqual([null]))
    expect(transport.state).toBe('ERROR')
  })

  it('does not call onChange on disconnect; onError reports DISCONNECTED once', async () => {
    const { transport, session } = makeHarness({ timeouts: { rpc: 2000 } })
    session.capabilities = 0b100
    session.currentState = 2
    await transport.connect()
    session.scanBehavior = () => new Promise<void>(() => {})
    const seen: Array<Ssid[] | null> = []
    const errors: DomainErrorCategory[] = []
    transport.onError((c) => errors.push(c))

    const cancel = transport.subscribeSSIDs((ssids) => seen.push(ssids))
    await vi.waitFor(() => expect(session.scanCalls).toBe(1))
    session.emitDisconnect()
    await cancel()

    expect(errors).toEqual(['DISCONNECTED'])
    expect(seen).toEqual([])
    expect(transport.state).toBe('ERROR')
  })

  it('close cancels an active subscription and aborts its in-flight scan', async () => {
    const { transport, session } = makeHarness({ timeouts: { rpc: 2000 } })
    session.capabilities = 0b100
    session.currentState = 2
    await transport.connect()
    session.scanBehavior = () => new Promise<void>(() => {})
    const seen: Array<Ssid[] | null> = []

    transport.subscribeSSIDs((ssids) => seen.push(ssids))
    await vi.waitFor(() => expect(session.scanCalls).toBe(1))

    await transport.close()

    expect(session.closeCalls).toBe(1)
    expect(seen).toEqual([])
  })
})

describe('BleTransport.identify', () => {
  it('rejects UNKNOWN_ERROR when never connected', async () => {
    const { transport } = makeHarness()

    await expect(transport.identify()).rejects.toMatchObject({ category: 'UNKNOWN_ERROR' })
    expect(transport.state).toBe('IDLE')
  })

  it('rejects UNKNOWN_COMMAND without calling SDK or changing state when capability bit0 is missing', async () => {
    const { transport, session } = makeHarness()
    session.capabilities = 0b110
    session.currentState = 2
    await transport.connect()

    await expect(transport.identify()).rejects.toMatchObject({ category: 'UNKNOWN_COMMAND' })
    expect(session.identifyCalls).toBe(0)
    expect(transport.state).toBe('READY')
  })

  it('calls session.identify when capability bit0 is present', async () => {
    const { transport, session } = makeHarness()
    session.capabilities = 0b001
    session.currentState = 2
    await transport.connect()

    await transport.identify()

    expect(session.identifyCalls).toBe(1)
    expect(transport.state).toBe('READY')
  })

  it('rejects mapped category on identify failure without changing state', async () => {
    const { transport, session } = makeHarness()
    session.capabilities = 0b001
    session.currentState = 1
    await transport.connect()
    session.identifyBehavior = async () => {
      throw 0x03
    }

    let stateAtReject: ImprovState = 'IDLE'
    const err = (await transport.identify().catch((e: unknown) => {
      stateAtReject = transport.state
      return e
    })) as DomainProvisioningError

    expect(err.category).toBe('UNABLE_TO_CONNECT')
    expect(stateAtReject).toBe('AUTHORIZATION_REQUIRED')
    expect(transport.state).toBe('AUTHORIZATION_REQUIRED')
  })

  it('rejects TIMEOUT on identify timeout, keeps state, and keeps the session usable', async () => {
    const { transport, session } = makeHarness({ timeouts: { rpc: 30 } })
    session.capabilities = 0b101
    session.currentState = 2
    await transport.connect()
    session.identifyBehavior = () => new Promise<void>(() => {})

    const err = (await transport.identify().catch((e: unknown) => e)) as DomainProvisioningError

    expect(err).toBeInstanceOf(DomainProvisioningError)
    expect(err.category).toBe('TIMEOUT')
    expect(transport.state).toBe('READY')
    expect(session.closeCalls).toBe(0)

    // 后续操作不受影响（identify 走 sendRPC，不占用 SDK _rpcFeedback）
    session.identifyBehavior = async () => {}
    await transport.identify()
    expect(session.identifyCalls).toBe(2)
    session.scanBehavior = async () => {
      session.wifiNetworks = [{ ssid: 'home', rssi: -50, security: ['NO'] }]
    }
    await expect(transport.scan()).resolves.toEqual([{ name: 'home', rssi: -50, secured: false }])
  })
})

describe('BleTransport.provision', () => {
  it('rejects UNKNOWN_ERROR when never connected', async () => {
    const { transport } = makeHarness()

    await expect(transport.provision('ssid', 'pw')).rejects.toMatchObject({
      category: 'UNKNOWN_ERROR',
    })
    expect(transport.state).toBe('IDLE')
  })

  it('provisions successfully with nextUrl and ignores expected state-changed/disconnect', async () => {
    const { transport, session } = makeHarness()
    session.currentState = 2
    await transport.connect()
    const errors: DomainErrorCategory[] = []
    transport.onError((c) => errors.push(c))
    session.provisionBehavior = async () => {
      session.currentState = 4
      session.emitStateChanged()
      session.emitDisconnect()
      return 'https://example.com/setup'
    }

    const result = await transport.provision('MyWiFi', 'secret123')

    expect(result).toEqual({ nextUrl: 'https://example.com/setup' })
    expect(session.provisionCalls).toEqual([['MyWiFi', 'secret123']])
    expect(transport.state).toBe('PROVISIONED')
    expect(errors).toEqual([])
  })

  it('provisions successfully without nextUrl (currentState=4, return undefined)', async () => {
    const { transport, session } = makeHarness()
    session.currentState = 2
    await transport.connect()
    session.provisionBehavior = async () => {
      session.currentState = 4
      return undefined
    }

    const result = await transport.provision('MyWiFi', 'secret123')

    expect(result.nextUrl).toBeUndefined()
    expect(transport.state).toBe('PROVISIONED')
  })

  it('accepts a non-undefined return value as success and normalizes empty nextUrl to undefined', async () => {
    const { transport, session } = makeHarness()
    session.currentState = 2
    await transport.connect()
    session.provisionBehavior = async () => ''

    const result = await transport.provision('MyWiFi', 'secret123')

    expect(result.nextUrl).toBeUndefined()
    expect(transport.state).toBe('PROVISIONED')
  })

  it('falls back to session.nextUrl when return value is undefined but state is PROVISIONED', async () => {
    const { transport, session } = makeHarness()
    session.currentState = 2
    await transport.connect()
    session.provisionBehavior = async () => {
      session.currentState = 4
      session.nextUrl = 'https://fallback.example'
      return undefined
    }

    const result = await transport.provision('MyWiFi', 'secret123')

    expect(result).toEqual({ nextUrl: 'https://fallback.example' })
  })

  it('ignores disconnect after success even when success came from a non-PROVISIONED currentState return value', async () => {
    const { transport, session } = makeHarness()
    session.currentState = 2
    await transport.connect()
    const errors: DomainErrorCategory[] = []
    transport.onError((c) => errors.push(c))
    session.provisionBehavior = async () => 'https://example.com/setup'
    await transport.provision('MyWiFi', 'secret123')

    session.emitDisconnect()

    expect(errors).toEqual([])
    expect(transport.state).toBe('PROVISIONED')
  })

  it('ignores a post-success disconnect event (PROVISIONED state)', async () => {
    const { transport, session } = makeHarness()
    session.currentState = 2
    await transport.connect()
    const errors: DomainErrorCategory[] = []
    transport.onError((c) => errors.push(c))
    session.provisionBehavior = async () => {
      session.currentState = 4
      session.emitStateChanged()
      return 'https://example.com/setup'
    }
    await transport.provision('MyWiFi', 'secret123')

    session.emitDisconnect()

    expect(errors).toEqual([])
    expect(transport.state).toBe('PROVISIONED')
  })

  it.each([
    [0x03, 'UNABLE_TO_CONNECT'],
    [0x04, 'NOT_AUTHORIZED'],
  ] as const)(
    'maps swallowed SDK failure errorState=0x%s to %s with state ERROR',
    async (code, expected) => {
      const { transport, session } = makeHarness()
      session.currentState = 2
      await transport.connect()
      const errors: DomainErrorCategory[] = []
      transport.onError((c) => errors.push(c))
      session.provisionBehavior = async () => {
        session.errorState = code
        session.emitErrorChanged()
        return undefined
      }

      let stateAtReject: ImprovState = 'IDLE'
      const err = (await transport.provision('MyWiFi', 'wrong').catch((e: unknown) => {
        stateAtReject = transport.state
        return e
      })) as DomainProvisioningError

      expect(err).toBeInstanceOf(DomainProvisioningError)
      expect(err.category).toBe(expected)
      expect(stateAtReject).toBe('ERROR')
      expect(errors).toEqual([])
    },
  )

  it('rejects UNKNOWN_ERROR when SDK returns undefined with no state/error info', async () => {
    const { transport, session } = makeHarness()
    session.currentState = 2
    await transport.connect()
    session.provisionBehavior = async () => undefined

    await expect(transport.provision('MyWiFi', 'pw')).rejects.toMatchObject({
      category: 'UNKNOWN_ERROR',
    })
    expect(transport.state).toBe('ERROR')
  })

  it('ignores a stale errorState left from initialize when provision returns undefined', async () => {
    const { transport, session } = makeHarness()
    session.currentState = 2
    session.errorState = 0x03 // 初始化遗留的旧错误码
    await transport.connect()
    session.provisionBehavior = async () => undefined // 无新错误事件、errorState 保持旧值

    const err = (await transport
      .provision('MyWiFi', 'pw')
      .catch((e: unknown) => e)) as DomainProvisioningError

    expect(err.category).toBe('UNKNOWN_ERROR')
    expect(transport.state).toBe('ERROR')
  })

  it('still maps a fresh error-changed event even when it repeats the stale errorState value', async () => {
    const { transport, session } = makeHarness()
    session.currentState = 2
    session.errorState = 0x03
    await transport.connect()
    session.provisionBehavior = async () => {
      session.emitErrorChanged(0x03)
      return undefined
    }

    const err = (await transport
      .provision('MyWiFi', 'pw')
      .catch((e: unknown) => e)) as DomainProvisioningError

    expect(err.category).toBe('UNABLE_TO_CONNECT')
    expect(transport.state).toBe('ERROR')
  })

  it('maps a new errorState value that differs from the stale baseline', async () => {
    const { transport, session } = makeHarness()
    session.currentState = 2
    session.errorState = 0x04
    await transport.connect()
    session.provisionBehavior = async () => {
      session.errorState = 0x03
      return undefined
    }

    const err = (await transport
      .provision('MyWiFi', 'pw')
      .catch((e: unknown) => e)) as DomainProvisioningError

    expect(err.category).toBe('UNABLE_TO_CONNECT')
    expect(transport.state).toBe('ERROR')
  })

  it('rejects TIMEOUT, sets ERROR and closes the session when provision times out', async () => {
    const { transport, session } = makeHarness({ timeouts: { provision: 25 } })
    session.currentState = 2
    await transport.connect()
    session.provisionBehavior = () => new Promise<string | undefined>(() => {})

    const err = (await transport
      .provision('MyWiFi', 'pw')
      .catch((e: unknown) => e)) as DomainProvisioningError

    expect(err.category).toBe('TIMEOUT')
    expect(transport.state).toBe('ERROR')
    expect(session.closeCalls).toBe(1)
  })

  it('merges unexpected disconnect during provision into a single DISCONNECTED report', async () => {
    const { transport, session } = makeHarness({ timeouts: { provision: 2000 } })
    session.currentState = 2
    await transport.connect()
    const errors: DomainErrorCategory[] = []
    transport.onError((c) => errors.push(c))
    session.provisionBehavior = () => new Promise<string | undefined>(() => {})

    const provisioning = transport.provision('MyWiFi', 'pw')
    await vi.waitFor(() => expect(session.provisionCalls).toHaveLength(1))
    session.emitDisconnect()

    const err = (await provisioning.catch((e: unknown) => e)) as DomainProvisioningError
    expect(err.category).toBe('DISCONNECTED')
    expect(errors).toEqual(['DISCONNECTED'])
    expect(transport.state).toBe('ERROR')
  })
})

describe('createTransport', () => {
  it('creates BleTransport / SerialTransport by kind and exposes resetDevice capability', () => {
    const ble = createTransport('ble')
    expect(ble).toBeInstanceOf(BleTransport)
    expect(ble.capabilities).toEqual({
      identify: false,
      console: false,
      changeWifi: false,
      resetDevice: false,
    })

    const serial = createTransport('serial')
    expect(serial).toBeInstanceOf(SerialTransport)
    expect(serial.capabilities).toEqual({
      identify: false,
      console: true,
      changeWifi: true,
      resetDevice: true,
    })
  })
})

describe('BleTransport.close', () => {
  it('is idempotent, stays silent, unsubscribes, and allows reconnect on a new session', async () => {
    const first = new FakeBleSession()
    first.currentState = 2
    const second = new FakeBleSession()
    second.currentState = 2
    let current = first
    const createSession = vi.fn(() => current)
    const transport = new BleTransport({
      requestDevice: vi.fn(async () => ({}) as unknown as BluetoothDevice),
      createSession,
      logger: SILENT_LOGGER,
    })
    const errors: DomainErrorCategory[] = []
    transport.onError((c) => errors.push(c))
    await transport.connect()

    await transport.close()
    await transport.close()

    expect(first.closeCalls).toBe(1)
    expect(errors).toEqual([])
    expect(transport.state).toBe('READY')
    // 监听已解绑：close 后的旧会话事件不再改变 transport 状态
    first.emitStateChanged(1)
    expect(transport.state).toBe('READY')

    current = second
    await transport.connect()
    expect(transport.state).toBe('READY')
    expect(createSession).toHaveBeenCalledTimes(2)
    expect(second.initializeCalls).toBe(1)
  })

  it('is a no-op when never connected and leaves state IDLE', async () => {
    const { transport } = makeHarness()

    await transport.close()
    await transport.close()

    expect(transport.state).toBe('IDLE')
  })

  it('does not report DISCONNECTED for a close-triggered disconnect', async () => {
    const { transport, session } = makeHarness()
    session.currentState = 2
    await transport.connect()
    const errors: DomainErrorCategory[] = []
    transport.onError((c) => errors.push(c))
    session.closeBehavior = () => {
      session.emitDisconnect()
    }

    await transport.close()

    expect(errors).toEqual([])
  })
})
