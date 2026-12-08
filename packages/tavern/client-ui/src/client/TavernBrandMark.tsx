import type { ReactNode } from 'react'
import type { PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import css from './tavern-ui.module.css'

/**
 * Pure Tavern 首屏星辰酒杯品牌徽标 (`conversation.hero.brand.mark`)。
 * @param props - 容器要求的像素尺寸与附加类名。
 */
export function TavernBrandMark({ size, className }: { readonly size: number; readonly className?: string | undefined }): ReactNode {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 28 28"
      fill="none"
      aria-hidden="true"
      className={className}
    >
      <path
        d="M8.5 5.5H19.5L18.2 12.2C17.7 14.8 15.9 16.5 14 16.5C12.1 16.5 10.3 14.8 9.8 12.2L8.5 5.5Z"
        stroke="currentColor"
        strokeWidth="1.8"
        strokeLinejoin="round"
      />
      <path d="M14 16.5V22.5M10 22.5H18" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" />
      <path d="M9.6 10.2H18.4" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
      <circle cx="21.5" cy="7" r="1.4" fill="currentColor" />
    </svg>
  )
}

/** 工作室右侧边栏页签标题图标。 */
export function TavernStudioTitle({ useTabInfo }: PropsRuntime<'sidebar.right.pane.tab.title'>): ReactNode {
  const { tab } = useTabInfo()
  return (
    <>
      <svg width={15} height={15} viewBox="0 0 16 16" fill="none" aria-hidden="true" className={css.titleIcon}>
        <path d="M4.5 3H11.5L10.6 7.5C10.3 9.1 9.2 10.2 8 10.2C6.8 10.2 5.7 9.1 5.4 7.5L4.5 3Z" stroke="currentColor" strokeWidth="1.3" />
        <path d="M8 10.2V13.5M5.5 13.5H10.5" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" />
      </svg>
      {tab.title}
    </>
  )
}

/** MVU 状态面板右侧边栏页签标题图标。 */
export function TavernMvuTitle({ useTabInfo }: PropsRuntime<'sidebar.right.pane.tab.title'>): ReactNode {
  const { tab } = useTabInfo()
  return (
    <>
      <svg width={15} height={15} viewBox="0 0 16 16" fill="none" aria-hidden="true" className={css.titleIcon}>
        <rect x="2.5" y="3" width="11" height="10" rx="2" stroke="currentColor" strokeWidth="1.3" />
        <path d="M5 6.5H11M5 9.5H9" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" />
      </svg>
      {tab.title}
    </>
  )
}

/** 左侧边栏纯酒馆品牌名称渲染。 */
export function TavernSidebarBrandName({ t }: { readonly t: (key: 'brand.name') => string }): ReactNode {
  return <span>{t('brand.name')}</span>
}
