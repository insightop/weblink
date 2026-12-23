import type { DomainErrorCategory } from '../../domain/errors'
import type { TransportKind } from '../../domain/types'
import { useKitI18n } from '../i18n/react'
import { ErrorBanner } from './ErrorBanner'
import { ProgressView } from './ProgressView'

/**
 * 连接入口面板三态：仅覆盖入口连接流程；AUTHORIZATION_REQUIRED 由 ProvisionPage
 * 单独渲染 AuthorizationPanel（授权等待视图不经本面板）。
 */
export type ConnectionPanelState = 'IDLE' | 'CONNECTING' | 'ERROR'

export interface ConnectionPanelProps {
  state: ConnectionPanelState
  /** 连接期失败的错误类别：ERROR 态存在时渲染错误提示条 */
  errorCategory?: DomainErrorCategory
  /** 会话动作进行中（hook 层 busy 重入守卫的 UI 侧保障）：入口连接按钮禁用 */
  busy?: boolean
  /** 当前环境可用的传输类型（必填）：多于一种时在 IDLE / ERROR 态渲染连接方式选择器 */
  availableTransports: TransportKind[]
  /** 当前选中的传输类型 */
  transportKind: TransportKind
  /** 切换传输类型 */
  onTransportChange: (kind: TransportKind) => void
  /** 连接 / 重试：回调 hook 的 connect */
  onConnect: () => void
  /** 取消：回调 hook 的 reset（回到 IDLE 入口） */
  onCancel: () => void
}

/**
 * ConnectionPanel — 配网会话入口面板。
 * - IDLE：标题 + 描述 + 主连接按钮（spec「配网流程界面」入口）
 * - CONNECTING：进度提示（复用 ProgressView）+ 取消按钮
 * - ERROR：错误提示条（errorCategory 存在时）+ 重试/取消按钮；多传输时仍可切换方式
 */
export function ConnectionPanel({
  state,
  errorCategory,
  busy,
  availableTransports,
  transportKind,
  onTransportChange,
  onConnect,
  onCancel,
}: ConnectionPanelProps) {
  const { t } = useKitI18n()
  const showTransportSelector = availableTransports.length > 1
  const transportSelector = showTransportSelector ? (
    <div className="improv-transport" role="group" aria-labelledby="improv-transport-label">
      <span id="improv-transport-label" className="improv-transport__label">
        {t('transport_label')}
      </span>
      <div className="improv-transport__options">
        {availableTransports.map((kind) => (
          <button
            key={kind}
            type="button"
            className={`improv-button improv-button--ghost improv-transport__option${
              transportKind === kind ? ' improv-transport__option--active' : ''
            }`}
            aria-pressed={transportKind === kind}
            onClick={() => onTransportChange(kind)}
          >
            {t(kind === 'serial' ? 'transport_serial' : 'transport_bluetooth')}
          </button>
        ))}
      </div>
    </div>
  ) : null

  if (state === 'CONNECTING') {
    return (
      <div className="improv-panel">
        <ProgressView label={t('connecting')} />
        <div className="improv-panel__actions improv-panel__actions--center">
          <button type="button" className="improv-button improv-button--ghost" onClick={onCancel}>
            {t('cancel')}
          </button>
        </div>
      </div>
    )
  }

  if (state === 'ERROR') {
    return (
      <div className="improv-panel">
        {errorCategory && <ErrorBanner category={errorCategory} />}
        {transportSelector}
        <div className="improv-panel__actions">
          <button
            type="button"
            className="improv-button improv-button--primary"
            onClick={onConnect}
          >
            {t('retry')}
          </button>
          <button type="button" className="improv-button improv-button--ghost" onClick={onCancel}>
            {t('cancel')}
          </button>
        </div>
      </div>
    )
  }

  // IDLE 入口视图
  return (
    <div className="improv-panel">
      <h1 className="improv-panel__title">{t('page.title')}</h1>
      <p className="improv-panel__description">{t('page.description')}</p>
      {transportSelector}
      <div className="improv-panel__actions">
        <button
          type="button"
          className="improv-button improv-button--primary"
          disabled={busy}
          onClick={onConnect}
        >
          {t('connect_button')}
        </button>
      </div>
    </div>
  )
}
