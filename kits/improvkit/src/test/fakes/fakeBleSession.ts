import type { ImprovBleSessionLike } from '../../infrastructure/ble/bleTransport'

type BleDeviceInfo = NonNullable<ImprovBleSessionLike['deviceInfo']>
type BleWifiNetwork = ImprovBleSessionLike['wifiNetworks'][number]

/**
 * BLE 会话测试替身：EventTarget 子类，可脚本化 initialize / scanWifiNetworks /
 * identify / provision 行为，并可手动派发 state-changed / error-changed / disconnect。
 *
 * 注意：上游 ImprovBluetoothLE 的 state-changed / error-changed 事件均不带 detail，
 * 消费方通过 session.currentState / session.errorState 读取当前值——fake 保持同样
 * 的事件形态（emitStateChanged(code) 先更新属性再派发无 detail 事件）。
 */
export class FakeBleSession extends EventTarget implements ImprovBleSessionLike {
  readonly name: string | undefined = undefined
  currentState?: number
  errorState = 0
  capabilities = 0
  nextUrl: string | undefined = undefined
  deviceInfo?: BleDeviceInfo
  wifiNetworks: BleWifiNetwork[] = []

  initializeCalls = 0
  closeCalls = 0
  scanCalls = 0
  identifyCalls = 0
  provisionCalls: Array<[string, string]> = []

  initBehavior: () => Promise<void> = async () => {}
  closeBehavior: () => void | Promise<void> = () => {}
  scanBehavior: () => Promise<void> = async () => {}
  identifyBehavior: () => Promise<void> = async () => {}
  provisionBehavior: (ssid: string, password: string) => Promise<string | undefined> = async () =>
    undefined

  async initialize(): Promise<void> {
    this.initializeCalls += 1
    return this.initBehavior()
  }

  close(): void | Promise<void> {
    this.closeCalls += 1
    return this.closeBehavior()
  }

  async scanWifiNetworks(): Promise<void> {
    this.scanCalls += 1
    return this.scanBehavior()
  }

  async identify(): Promise<void> {
    this.identifyCalls += 1
    return this.identifyBehavior()
  }

  async provision(ssid: string, password: string): Promise<string | undefined> {
    this.provisionCalls.push([ssid, password])
    return this.provisionBehavior(ssid, password)
  }

  /** 更新 currentState（可选）并派发无 detail 的 state-changed 事件 */
  emitStateChanged(code?: number): void {
    if (code !== undefined) this.currentState = code
    this.dispatchEvent(new Event('state-changed'))
  }

  /** 更新 errorState（可选）并派发无 detail 的 error-changed 事件 */
  emitErrorChanged(code?: number): void {
    if (code !== undefined) this.errorState = code
    this.dispatchEvent(new Event('error-changed'))
  }

  /** 派发物理断开事件 */
  emitDisconnect(): void {
    this.dispatchEvent(new Event('disconnect'))
  }
}
