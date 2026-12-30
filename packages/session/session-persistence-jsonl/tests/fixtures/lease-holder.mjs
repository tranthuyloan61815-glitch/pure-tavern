/** 用普通 Node 加载构建产物，在持锁或重写的指定阶段等待父进程强杀。 */

import { once } from 'node:events'
import { Context } from '@deepseek-ai/cordis'
import { SESSION_FORMAT_VERSION } from '@deepseek-ai/dsh-session'
import * as JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'

const [root, sessionId, compression, phase] = process.argv.slice(2)
const [{ initial, replacement }] = await once(process, 'message')
const ctx = new Context()
await ctx.plugin(JsonlSessionPersistence, { root, compression })
const storage = ctx.sessionPersistence
const handle = await storage.create({
  version: SESSION_FORMAT_VERSION,
  id: sessionId,
  createdAt: 1000,
  cwd: '/work',
  isSeeded: false,
})
await handle.append(initial)

function pauseAt(stage) {
  return new Promise((_, reject) => {
    process.once('disconnect', () => reject(new Error('父进程已断开，终止持锁测试。')))
    process.send(stage)
  })
}

// 仅拦截这个子进程的后端实例，初次创建日志必须走完真实发布流程。
if (phase === 'holding') {
  await pauseAt('holding')
} else if (phase === 'before-replace') {
  const write = storage.writeSyncedTempFile.bind(storage)
  storage.writeSyncedTempFile = async (...args) => {
    await write(...args)
    return pauseAt('before-replace')
  }
} else if (phase === 'before-dir-sync') {
  // 此时真实替换已经完成；Windows 已执行写穿透，POSIX 尚未同步目录。
  storage.syncDirPosix = () => pauseAt('before-dir-sync')
} else {
  throw new Error('未知的进程中断阶段。')
}

await handle.rewriteFrom(6, replacement, { expectedGeneration: 0 })
throw new Error('重写在预期屏障前返回。')
