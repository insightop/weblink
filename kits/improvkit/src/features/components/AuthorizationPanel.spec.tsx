import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { I18nProvider } from '../i18n/react'
import { AuthorizationPanel } from './AuthorizationPanel'

function renderPanel(props: {
  busy?: boolean
  canIdentify?: boolean
  onIdentify?: () => void
  onCancel?: () => void
}) {
  const onIdentify = props.onIdentify ?? vi.fn()
  const onCancel = props.onCancel ?? vi.fn()
  const utils = render(
    <I18nProvider locale="en-US">
      <AuthorizationPanel
        busy={props.busy}
        canIdentify={props.canIdentify ?? true}
        onIdentify={onIdentify}
        onCancel={onCancel}
      />
    </I18nProvider>,
  )
  return { onIdentify, onCancel, ...utils }
}

afterEach(() => cleanup())

describe('AuthorizationPanel', () => {
  it('渲染标题与说明文案', () => {
    renderPanel({})
    expect(screen.getByRole('heading', { name: 'Authorize Device' })).toBeTruthy()
    expect(
      screen.getByText(
        'Complete the authorization on your device (for example, press its button). Waiting for authorization…',
      ),
    ).toBeTruthy()
  })

  it('canIdentify=true：渲染识别按钮，点击回调 onIdentify', () => {
    const { onIdentify } = renderPanel({ canIdentify: true })
    fireEvent.click(screen.getByRole('button', { name: 'Identify Device' }))
    expect(onIdentify).toHaveBeenCalledTimes(1)
  })

  it('canIdentify=false：不渲染识别按钮，仅保留取消按钮', () => {
    renderPanel({ canIdentify: false })
    expect(screen.queryByRole('button', { name: 'Identify Device' })).toBeNull()
    expect(screen.getByRole('button', { name: 'Cancel' })).toBeTruthy()
  })

  it('busy=true：识别按钮禁用', () => {
    renderPanel({ canIdentify: true, busy: true })
    expect(
      (screen.getByRole('button', { name: 'Identify Device' }) as HTMLButtonElement).disabled,
    ).toBe(true)
  })

  it('取消按钮始终渲染，点击回调 onCancel', () => {
    const { onCancel, onIdentify } = renderPanel({ canIdentify: false })
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(onCancel).toHaveBeenCalledTimes(1)
    expect(onIdentify).not.toHaveBeenCalled()
  })
})
