import { describe, expect, it } from 'vitest'
import { assertSafeRelPath, planBundle } from '../src/bundle.ts'

const skill = (extra = '') => `---\nname: demo\ndescription: demo\n---\n\nbody\n${extra}`

describe('assertSafeRelPath', () => {
  it('accepts nested repository-relative paths', () => {
    expect(assertSafeRelPath('scripts/scan.sh')).toBe('scripts/scan.sh')
    expect(assertSafeRelPath('references/rules.md')).toBe('references/rules.md')
  })

  it('rejects traversal, absolute paths, and .git', () => {
    expect(() => assertSafeRelPath('../x')).toThrow(/escapes/)
    expect(() => assertSafeRelPath('a/../../x')).toThrow(/escapes/)
    expect(() => assertSafeRelPath('/etc/passwd')).toThrow(/repository-relative/)
    expect(() => assertSafeRelPath('.git/config')).toThrow(/\.git/)
    expect(() => assertSafeRelPath('a\\b')).toThrow(/POSIX/)
    expect(() => assertSafeRelPath('a//b')).toThrow(/empty segment/)
    expect(() => assertSafeRelPath('')).toThrow(/non-empty/)
  })
})

describe('planBundle', () => {
  it('accepts a SKILL.md-only save (legacy shape)', () => {
    const plan = planBundle({ content: skill() })
    expect(plan.writes).toHaveLength(1)
    expect(plan.writes[0].path).toBe('SKILL.md')
    expect(plan.deletes).toEqual([])
  })

  it('accepts a directory bundle via entries', () => {
    const plan = planBundle({
      content: skill(),
      entries: [
        { path: 'scripts/scan.sh', content: 'echo hi\n' },
        { path: 'references/rules.md', content: '# rules\n' },
      ],
    })
    expect(plan.writes.map(w => w.path).sort()).toEqual(['SKILL.md', 'references/rules.md', 'scripts/scan.sh'])
  })

  it('requires SKILL.md', () => {
    expect(() => planBundle({ entries: [{ path: 'scripts/x.sh', content: 'x' }] })).toThrow(/SKILL.md is required/)
    expect(() => planBundle({})).toThrow(/nothing to write/)
  })

  it('rejects an unsafe entry path', () => {
    expect(() => planBundle({ content: skill(), entries: [{ path: '../evil', content: 'x' }] })).toThrow(/escapes/)
    expect(() => planBundle({ content: skill(), entries: [{ path: '.git/hooks/pre-commit', content: 'x' }] })).toThrow(/\.git/)
  })

  it('rejects disagreeing content and SKILL.md entry', () => {
    expect(() => planBundle({
      content: skill('one'),
      entries: [{ path: 'SKILL.md', content: skill('two') }],
    })).toThrow(/disagree/)
  })

  it('rejects deleting SKILL.md', () => {
    expect(() => planBundle({ content: skill(), delete: ['SKILL.md'] })).toThrow(/cannot be deleted/)
  })

  it('rejects NUL bytes and oversized payloads', () => {
    expect(() => planBundle({ content: `${skill()}\0` })).toThrow(/NUL/)
    expect(() => planBundle({ content: skill('x'.repeat(600 * 1024)) })).toThrow(/cap is/)
  })
})
