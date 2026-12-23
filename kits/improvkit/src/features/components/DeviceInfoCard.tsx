import type { DeviceInfo } from '../../domain/types'
import { useKitI18n } from '../i18n/react'

/** 设备信息行：dt 标签 + dd 值（dl 语义内用 div 包裹，HTML5 合法） */
function DeviceRow({ label, value }: { label: string; value: string }) {
  return (
    <div className="improv-card__row">
      <dt className="improv-card__label">{label}</dt>
      <dd className="improv-card__value">{value}</dd>
    </div>
  )
}

/** 设备信息字段值：null / 空串均视为缺失表达，不渲染对应行 */
function hasValue(value: string | null | undefined): value is string {
  return typeof value === 'string' && value !== ''
}

/**
 * DeviceInfoCard — 设备信息卡。
 * 所有字段仅在「有值」时显示（null / 空串视为设备不支持查询或缺失表达，
 * spec「设备信息读取」）；全部为空时不渲染卡片。
 */
export function DeviceInfoCard({ info }: { info: DeviceInfo }) {
  const { t } = useKitI18n()
  const rows: Array<{ label: string; value: string }> = []
  if (hasValue(info.name)) rows.push({ label: t('device_info.name'), value: info.name })
  if (hasValue(info.firmware)) rows.push({ label: t('device_info.firmware'), value: info.firmware })
  if (hasValue(info.version)) rows.push({ label: t('device_info.version'), value: info.version })
  if (hasValue(info.chipFamily))
    rows.push({ label: t('device_info.chip_family'), value: info.chipFamily })
  if (hasValue(info.osName)) rows.push({ label: t('device_info.os_name'), value: info.osName })
  if (hasValue(info.osVersion))
    rows.push({ label: t('device_info.os_version'), value: info.osVersion })

  if (rows.length === 0) return null

  return (
    <dl className="improv-card">
      {rows.map((row) => (
        <DeviceRow key={row.label} label={row.label} value={row.value} />
      ))}
    </dl>
  )
}
