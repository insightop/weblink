import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { DomainErrorCategory } from '../../domain/errors'
import type { TransportKind } from '../../domain/types'
import { I18nProvider } from '../i18n/react'
import { ConnectionPanel } from './ConnectionPanel'

/** 用 en-US 字典渲染面板：仅验证渲染与回调，文案键语义由 dictionaries.spec 锁定 */
function renderPanel(props: {
  state: 'IDLE' | 'CONNECTING' | 'ERROR'
  errorCategory?: DomainErrorCategory
  busy?: boolean
  availableTransports?: TransportKind[]
  transportKind?: TransportKind
  onTransportChange?: (kind: TransportKind) => void
  onConnect?: () => void
  onCancel?: () => void
}) {
  const onConnect = props.onConnect ?? vi.fn()
  const onCancel = props.onCancel ?? vi.fn()
  const availableTransports = props.availableTransports ?? ['serial']
  const transportKind = props.transportKind ?? availableTransports[0]
  const onTransportChange = props.onTransportChange ?? vi.fn()
  const utils = render(
    <I18nProvider locale="en-US">
      <ConnectionPanel
        state={props.state}
        errorCategory={props.errorCategory}
        busy={props.busy}
        availableTransports={availableTransports}
        transportKind={transportKind}
        onTransportChange={onTransportChange}
        onConnect={onConnect}
        onCancel={onCancel}
      />
    </I18nProvider>,
  )
  return { onConnect, onCancel, onTransportChange, ...utils }
}

afterEach(() => cleanup())

describe('ConnectionPanel', () => {
  it('IDLE：标题 + 描述 + 连接按钮，点击回调 onConnect', () => {
    const { onConnect } = renderPanel({ state: 'IDLE' })
    expect(screen.getByRole('heading', { name: 'Improv Wi-Fi Setup' })).toBeTruthy()
    expect(screen.getByText('Connect your device to a Wi-Fi network using Improv')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Connect Device' }))
    expect(onConnect).toHaveBeenCalledTimes(1)
  })

  it('IDLE 且 busy（会话动作进行中）：连接按钮禁用，防止重入发起第二次连接', () => {
    renderPanel({ state: 'IDLE', busy: true })
    expect(
      (screen.getByRole('button', { name: 'Connect Device' }) as HTMLButtonElement).disabled,
    ).toBe(true)
  })

  it('IDLE 且 busy=false：连接按钮可用', () => {
    renderPanel({ state: 'IDLE', busy: false })
    expect(
      (screen.getByRole('button', { name: 'Connect Device' }) as HTMLButtonElement).disabled,
    ).toBe(false)
  })

  it('CONNECTING：进度文案 + 取消按钮，点击回调 onCancel 而非 onConnect', () => {
    const { onCancel, onConnect } = renderPanel({ state: 'CONNECTING' })
    expect(screen.getByText('Connecting…')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(onCancel).toHaveBeenCalledTimes(1)
    expect(onConnect).not.toHaveBeenCalled()
    // 连接中不应出现入口面板的标题与连接按钮
    expect(screen.queryByRole('button', { name: 'Connect Device' })).toBeNull()
  })

  it('ERROR 且带错误类别：错误提示条（按类别取词）+ 重试按钮回调 onConnect', () => {
    const { onConnect } = renderPanel({ state: 'ERROR', errorCategory: 'TIMEOUT' })
    expect(screen.getByText('The operation timed out. Please retry.')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    expect(onConnect).toHaveBeenCalledTimes(1)
  })

  it('ERROR 且无错误类别（hook 理论不可达的兜底）：不渲染错误条，仍提供重试按钮', () => {
    const { onConnect } = renderPanel({ state: 'ERROR' })
    expect(screen.queryByRole('alert')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    expect(onConnect).toHaveBeenCalledTimes(1)
  })

  it('IDLE 且多种传输可用：渲染连接方式选择器，aria-pressed 标记当前选中并按点击回调', () => {
    const { onTransportChange } = renderPanel({
      state: 'IDLE',
      availableTransports: ['serial', 'ble'],
      transportKind: 'ble',
      onTransportChange: vi.fn(),
    })
    // 可访问分组：role=group 且以可见 label 作为 accessible name
    const group = screen.getByRole('group', { name: 'Connection method' })
    expect(group).toBeTruthy()
    const label = screen.getByText('Connection method')
    expect(group.getAttribute('aria-labelledby')).toBe(label.id)
    expect(label.id).not.toBe('')
    const serial = screen.getByRole('button', { name: 'Serial' })
    const bluetooth = screen.getByRole('button', { name: 'Bluetooth' })
    expect(serial.getAttribute('aria-pressed')).toBe('false')
    expect(bluetooth.getAttribute('aria-pressed')).toBe('true')
    fireEvent.click(serial)
    expect(onTransportChange).toHaveBeenCalledWith('serial')
    fireEvent.click(bluetooth)
    expect(onTransportChange).toHaveBeenCalledWith('ble')
  })

  it('IDLE 且仅一种传输可用：不渲染连接方式选择器', () => {
    renderPanel({
      state: 'IDLE',
      availableTransports: ['serial'],
      transportKind: 'serial',
      onTransportChange: vi.fn(),
    })
    expect(screen.queryByText('Connection method')).toBeNull()
    expect(screen.queryByRole('button', { name: 'Serial' })).toBeNull()
  })

  it('CONNECTING 态：即使多种传输可用也不渲染连接方式选择器', () => {
    renderPanel({
      state: 'CONNECTING',
      availableTransports: ['serial', 'ble'],
      transportKind: 'serial',
      onTransportChange: vi.fn(),
    })
    expect(screen.queryByText('Connection method')).toBeNull()
  })

  it('ERROR 且多种传输可用：仍渲染连接方式选择器，可切换传输', () => {
    const { onTransportChange } = renderPanel({
      state: 'ERROR',
      errorCategory: 'DISCONNECTED',
      availableTransports: ['serial', 'ble'],
      transportKind: 'serial',
      onTransportChange: vi.fn(),
    })
    expect(screen.getByRole('group', { name: 'Connection method' })).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Serial' }).getAttribute('aria-pressed')).toBe('true')
    fireEvent.click(screen.getByRole('button', { name: 'Bluetooth' }))
    expect(onTransportChange).toHaveBeenCalledWith('ble')
  })

  it('ERROR 态提供取消/返回按钮：点击回调 onCancel 而非 onConnect', () => {
    const { onCancel, onConnect } = renderPanel({
      state: 'ERROR',
      errorCategory: 'NOT_IMPROV_DEVICE',
    })
    expect(screen.getByText('This device is not an Improv device.')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(onCancel).toHaveBeenCalledTimes(1)
    expect(onConnect).not.toHaveBeenCalled()
  })

  it('ERROR 且单传输可用：不渲染选择器，但保留取消/重试恢复入口', () => {
    renderPanel({
      state: 'ERROR',
      availableTransports: ['serial'],
      transportKind: 'serial',
      onTransportChange: vi.fn(),
    })
    expect(screen.queryByRole('group', { name: 'Connection method' })).toBeNull()
    expect(screen.getByRole('button', { name: 'Retry' })).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Cancel' })).toBeTruthy()
  })
})
