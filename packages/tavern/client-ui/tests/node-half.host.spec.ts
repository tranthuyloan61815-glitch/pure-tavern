/** Node half: the Host registration stub the Loader tracks this browser package by. */
import { describe, expect, it } from 'vitest'
import { apply } from '../src/index.ts'

describe('tavern client-ui node half', () => {
  it('applies without a context, so the Loader can mount this package', () => {
    let threw = false
    try {
      apply()
    } catch {
      threw = true
    }
    // The stub declares no Host service, so applying it answers nothing and
    // never throws.
    expect(threw).toBe(false)
  })
})
