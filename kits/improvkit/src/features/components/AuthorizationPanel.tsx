import { useKitI18n } from '../i18n/react'

export interface AuthorizationPanelProps {
  /** 会话动作进行中：禁用识别按钮 */
  busy?: boolean
  /** 设备是否支持 Identify 能力（BLE capability bit0） */
  canIdentify: boolean
  /** 识别设备：点击回调 */
  onIdentify: () => void
  /** 取消授权：回调 hook 的 reset */
  onCancel: () => void
}

/**
 * AuthorizationPanel — BLE 设备授权等待面板。
 * 渲染授权说明；设备支持 Identify 时提供识别按钮，取消始终可用。
 */
export function AuthorizationPanel({
  busy,
  canIdentify,
  onIdentify,
  onCancel,
}: AuthorizationPanelProps) {
  const { t } = useKitI18n()

  return (
    <div className="improv-panel">
      <h1 className="improv-panel__title">{t('auth_title')}</h1>
      <p className="improv-panel__description">{t('auth_description')}</p>
      <div className="improv-panel__actions">
        {canIdentify && (
          <button
            type="button"
            className="improv-button improv-button--primary"
            disabled={busy}
            onClick={onIdentify}
          >
            {t('identify_button')}
          </button>
        )}
        <button type="button" className="improv-button improv-button--ghost" onClick={onCancel}>
          {t('cancel')}
        </button>
      </div>
    </div>
  )
}
