import type { IImprovTransport } from '../domain/transport'
import type { TransportKind } from '../domain/types'
import { BleTransport } from './ble/bleTransport'
import { SerialTransport } from './serial/serialTransport'

/** 组合根传输工厂：按传输类型创建对应 IImprovTransport 实现 */
export function createTransport(kind: TransportKind): IImprovTransport {
  return kind === 'ble' ? new BleTransport() : new SerialTransport()
}
