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
        d="M8.5 5.2H19.5L18.4 11.8C17.9 14.7 16 16.6 14 16.6C12 16.6 10.1 14.7 9.6 11.8L8.5 5.2Z"
        stroke="currentColor"
        strokeWidth="1.75"
        strokeLinejoin="round"
      />
      <path d="M14 16.6V22.4M10 22.4H18" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" />
      <path
        d="M9.6 10.1C11.4 9.5 13 10.8 14.6 10.2C15.9 9.7 17.2 9.9 18.4 10.2"
        stroke="currentColor"
        strokeWidth="1.45"
        strokeLinecap="round"
      />
      <circle cx="21.4" cy="6.8" r="1.65" fill="currentColor" className={css.brandMarkAccent} />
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
  return <span className={css.brandNameText}>{t('brand.name')}</span>
}
