// @vitest-environment jsdom
import { cleanup, render, screen, within } from '@testing-library/react'
import { userEvent } from '@testing-library/user-event'
import { afterEach, describe, expect, test } from 'vitest'
import { Workbench } from '../Workbench.tsx'

afterEach(cleanup)

describe('Workbench default host', () => {
  test('renders clean empty state without synthetic research records or fake persistence', () => {
    render(<Workbench />)

    expect(screen.getByRole('main')).toBeTruthy()
    expect(screen.getByText('暂无最近打开记录')).toBeTruthy()
    expect(screen.queryByText('空间里还没有记录')).toBeNull()
    expect(screen.getByText('暂无已列出的待判断条目')).toBeTruthy()
    expect(screen.getByText('未保存')).toBeTruthy()
    expect(screen.queryByText('已同步')).toBeNull()
    expect(screen.queryByText(/苹果酸/)).toBeNull()
  })

  test('opens cancellable panels for all four capture actions and restores focus', async () => {
    const user = userEvent.setup()
    render(<Workbench />)

    const actions = [/拍照或选图/, /粘贴资料/, /手动记录/, /导入文件/]
    for (const pattern of actions) {
      const btn = screen.getByRole('button', { name: pattern })
      await user.click(btn)
      expect(screen.getByText(/暂未接入/)).toBeTruthy()
      await user.click(screen.getByRole('button', { name: '取消并返回' }))
      expect(document.activeElement).toBe(btn)
    }
  })

  test('navigates to another section and restores workbench via back button', async () => {
    const user = userEvent.setup()
    render(<Workbench />)

    const primaryNav = screen.getByRole('navigation', { name: '主导航' })
    await user.click(within(primaryNav).getByRole('button', { name: '实验库' }))
    expect(screen.getByRole('heading', { level: 1, name: '实验库' })).toBeTruthy()

    await user.click(screen.getByRole('button', { name: '返回' }))
    expect(screen.getByRole('heading', { level: 1, name: '工作台' })).toBeTruthy()
  })

  test('retains global search input and gives honest status even on non-workbench tabs', async () => {
    const user = userEvent.setup()
    render(<Workbench />)

    const primaryNav = screen.getByRole('navigation', { name: '主导航' })
    await user.click(within(primaryNav).getByRole('button', { name: '实验库' }))

    const input = screen.getByLabelText('全局查找')
    await user.type(input, 'L-18{Enter}')
    expect((input as HTMLInputElement).value).toBe('L-18')
    expect(screen.getByText(/已收到查找关键词「L-18」/)).toBeTruthy()
  })

  test('REQ-G01-01: distinguishes 返回上一页 from direct 返回工作台 after 实验库 -> 工作流', async () => {
    const user = userEvent.setup()
    render(<Workbench />)

    const primaryNav = screen.getByRole('navigation', { name: '主导航' })
    await user.click(within(primaryNav).getByRole('button', { name: '实验库' }))
    await user.click(within(primaryNav).getByRole('button', { name: '工作流' }))
    expect(screen.getByRole('heading', { level: 1, name: '工作流' })).toBeTruthy()

    // 返回上一页 pops one level to 实验库
    await user.click(screen.getByRole('button', { name: '返回上一页' }))
    expect(screen.getByRole('heading', { level: 1, name: '实验库' })).toBeTruthy()

    // Navigate back to 工作流, then direct 返回工作台 must go straight to 工作台
    await user.click(within(primaryNav).getByRole('button', { name: '工作流' }))
    await user.click(screen.getByRole('button', { name: '返回工作台' }))
    expect(screen.getByRole('heading', { level: 1, name: '工作台' })).toBeTruthy()
  })

  test('transitioning from create-new choice to capture detail preserves focus return on cancel', async () => {
    const user = userEvent.setup()
    render(<Workbench />)

    const createBtn = screen.getByRole('button', { name: '新建记录' })
    await user.click(createBtn)
    const dialog = document.querySelector('dialog[open]')
    expect(dialog).toBeTruthy()
    await user.click(within(dialog as HTMLElement).getByRole('button', { name: /粘贴资料/ }))
    expect(screen.getByRole('heading', { name: /粘贴资料（暂未接入草稿存储）/ })).toBeTruthy()
    await user.click(screen.getByRole('button', { name: '取消并返回' }))
    expect(document.activeElement).toBe(createBtn)
  })
})
