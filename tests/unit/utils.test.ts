import { describe, expect, it } from 'vitest'
import { cn } from '../../src/renderer/src/lib/utils'

describe('class name utility', () => {
  it('merges conditional classes and Tailwind conflicts', () => {
    expect(cn('p-2', false && 'hidden', 'p-4')).toBe('p-4')
  })
})
