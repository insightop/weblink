/**
 * domain 层错误语义：领域错误类别、SDK 错误码映射与领域错误类型。
 *
 * 本模块是 SDK 错误码唯一的落地与外泄点（design.md D2）：其余 domain /
 * infrastructure / features 代码只接触 DomainErrorCategory，不出现任何原生错误码。
 */

/**
 * 领域错误类别：上层界面只处理这些类别。
 * 注意：STOPPED 是设备状态而非错误码，不进入本映射表，由 transport 层
 * 负责把 STOPPED 归类为 DEVICE_WIFI_DISABLED。
 * DISCONNECTED 不来自 SDK 错误码映射，触发方为 transport 层的物理连接
 * 断开事件（见 transport.ts 错误投递契约）。
 */
export type DomainErrorCategory =
  | 'NOT_IMPROV_DEVICE'
  | 'DEVICE_WIFI_DISABLED'
  | 'UNABLE_TO_CONNECT'
  | 'NOT_AUTHORIZED'
  | 'UNKNOWN_COMMAND'
  | 'TIMEOUT'
  | 'BAD_HOSTNAME'
  | 'INVALID_PACKET'
  | 'UNKNOWN_ERROR'
  | 'DISCONNECTED'
  // 触发方为 transport 的 requestPort 取消：用户关闭浏览器设备选择器（Chrome
  // 以 NotFoundError 形态 reject）。不是设备/协议错误，不进入 ERROR 状态
  | 'REQUEST_CANCELLED'

/**
 * SDK 错误条目（单一事实来源）：code → category 与 sdkMessage → category
 * 两个 lookup 均由本表派生，避免双表漂移。
 *
 * 错误码来源：improv-wifi-serial-sdk@2.8.1 / @improv-wifi/ble-sdk@2.0.0 的
 * ImprovErrorState。串口 SDK 的 const enum 编译产物不导出运行时值，且
 * workspace tsconfig 开启 isolatedModules（引用 ambient const enum 会触发
 * TS2748），故在此本地定义同值数值。
 *
 * 消息形态：串口 SDK (ImprovSerial._setError) 以 ERROR_MSGS[code] 的字符串
 * reject（如 "UNABLE_TO_CONNECT"）；BLE SDK 则以数值错误码 reject。
 * NOT_AUTHORIZED(0x04) 为 BLE 数值专用，不提供串口消息形态（无 sdkMessage）。
 */
interface SdkErrorEntry {
  readonly code: number
  readonly category: DomainErrorCategory
  /** 串口 SDK reject 消息；仅当上游存在对应字符串形态时设置 */
  readonly sdkMessage?: string
}

const SDK_ERRORS: readonly SdkErrorEntry[] = [
  { code: 0x01, category: 'INVALID_PACKET', sdkMessage: 'INVALID_RPC_PACKET' },
  { code: 0x02, category: 'UNKNOWN_COMMAND', sdkMessage: 'UNKNOWN_RPC_COMMAND' },
  { code: 0x03, category: 'UNABLE_TO_CONNECT', sdkMessage: 'UNABLE_TO_CONNECT' },
  { code: 0x04, category: 'NOT_AUTHORIZED' }, // BLE 数值专用
  { code: 0x05, category: 'BAD_HOSTNAME', sdkMessage: 'BAD_HOSTNAME' },
  { code: 0xfe, category: 'TIMEOUT', sdkMessage: 'TIMEOUT' },
  { code: 0xff, category: 'UNKNOWN_ERROR', sdkMessage: 'UNKNOWN_ERROR' },
]

const SDK_ERROR_TO_CATEGORY: ReadonlyMap<number, DomainErrorCategory> = new Map(
  SDK_ERRORS.map((entry) => [entry.code, entry.category]),
)

const SDK_MESSAGE_TO_CATEGORY: ReadonlyMap<string, DomainErrorCategory> = new Map(
  SDK_ERRORS.flatMap((entry) =>
    entry.sdkMessage ? [[entry.sdkMessage, entry.category] as const] : [],
  ),
)

/**
 * 将 SDK 数值错误码映射为领域错误类别（BLE 传输消费）。
 * - NO_ERROR(0x00) 不是错误，按兜底契约映射为 'UNKNOWN_ERROR'（固化于测试）
 * - 未收录的未知错误码同样兜底为 'UNKNOWN_ERROR'
 */
export function mapSdkErrorCode(code: number): DomainErrorCategory {
  return SDK_ERROR_TO_CATEGORY.get(code) ?? 'UNKNOWN_ERROR'
}

/**
 * 将串口 SDK 对 RPC 的 reject 消息映射为领域错误类别。
 * 上游会 reject 字符串消息（见上）；非消息形态（如端口写流抛出的 Error）或
 * 未收录消息一律兜底为 'UNKNOWN_ERROR'。
 */
export function mapSdkErrorMessage(message: string): DomainErrorCategory {
  return SDK_MESSAGE_TO_CATEGORY.get(message) ?? 'UNKNOWN_ERROR'
}

/** 领域错误：携带错误类别，供上层界面统一展示与重试决策 */
export class DomainProvisioningError extends Error {
  readonly category: DomainErrorCategory

  constructor(category: DomainErrorCategory, message?: string) {
    super(message ?? category)
    this.name = 'DomainProvisioningError'
    this.category = category
  }
}
