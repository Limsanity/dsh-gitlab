/**
 * Plans the writes and deletions for saving a skill repository back to GitLab.
 *
 * A skill is a directory bundle: `SKILL.md` plus optional siblings such as
 * `scripts/` and `references/`. The save path historically accepted only
 * `SKILL.md`, which forced every script into the instruction file. This module
 * keeps that narrow tool contract working (`content`) while accepting a whole
 * bundle (`files` + `delete`), with validation done *before* anything touches
 * the checkout: repository-relative paths only, no traversal, no `.git`, text
 * payloads, and caps that stop a runaway commit.
 *
 * @module @lim324/dsh-gitlab/src/bundle
 */

import { posix } from 'node:path'

/** One file to write, with a repository-relative POSIX path. */
export interface BundleWrite {
  path: string
  content: string
}

/** Validated save plan for one skill checkout. */
export interface BundlePlan {
  writes: BundleWrite[]
  deletes: string[]
}

/** Input accepted by {@link planBundle}; every field is optional. */
export interface BundleInput {
  /** Full `SKILL.md`; equivalent to `files['SKILL.md']`. */
  content?: string
  /** Extra bundle files, each with a repository-relative path. */
  entries?: Array<{ path: string; content: string }>
  /** Repository-relative paths to remove. */
  delete?: string[]
}

/** Hard caps, chosen to stop accidents rather than to police normal skills. */
const MAX_FILES = 200
const MAX_FILE_BYTES = 512 * 1024
const MAX_TOTAL_BYTES = 4 * 1024 * 1024

/**
 * Validates one repository-relative path.
 * @param rel - the path as supplied by the caller.
 * @returns the normalized POSIX path.
 * @throws when the path is empty, absolute, escaping, or reserved.
 */
export function assertSafeRelPath(rel: string): string {
  if (typeof rel !== 'string' || rel === '') throw new Error('path must be a non-empty string')
  if (rel.includes('\0')) throw new Error(`path contains a NUL byte: ${JSON.stringify(rel)}`)
  if (rel.includes('\\')) throw new Error(`path must use POSIX separators: ${rel}`)
  if (posix.isAbsolute(rel)) throw new Error(`path must be repository-relative: ${rel}`)
  const segments = rel.split('/')
  for (const segment of segments) {
    if (segment === '' || segment === '.') throw new Error(`path has an empty segment: ${rel}`)
    if (segment === '..') throw new Error(`path escapes the repository: ${rel}`)
  }
  if (segments[0] === '.git') throw new Error(`path targets .git: ${rel}`)
  return segments.join('/')
}

/**
 * Builds and validates the write/delete plan for one skill checkout.
 * @param input - caller-supplied bundle.
 * @returns the validated plan.
 * @throws when no `SKILL.md` is written, a path is unsafe, or caps are exceeded.
 */
export function planBundle(input: BundleInput): BundlePlan {
  const files: Record<string, string> = {}
  for (const entry of input.entries ?? []) {
    if (typeof entry?.path !== 'string') throw new Error('every entry needs a string path')
    if (files[entry.path] !== undefined) throw new Error(`duplicate entry for ${entry.path}`)
    files[entry.path] = entry.content
  }
  if (typeof input.content === 'string' && input.content !== '') {
    const existing = files['SKILL.md']
    if (existing !== undefined && existing !== input.content) {
      throw new Error("content and the SKILL.md entry disagree")
    }
    files['SKILL.md'] = input.content
  }

  const writes: BundleWrite[] = []
  let total = 0
  for (const [rawPath, rawContent] of Object.entries(files)) {
    const path = assertSafeRelPath(rawPath)
    if (typeof rawContent !== 'string') throw new Error(`content for ${path} must be a string`)
    if (rawContent.includes('\0')) throw new Error(`content for ${path} contains a NUL byte`)
    const bytes = Buffer.byteLength(rawContent, 'utf8')
    if (bytes > MAX_FILE_BYTES) throw new Error(`${path} is ${bytes} bytes; the cap is ${MAX_FILE_BYTES}`)
    total += bytes
    writes.push({ path, content: rawContent })
  }
  if (writes.length === 0) throw new Error('nothing to write: pass content or files')
  if (writes.length > MAX_FILES) throw new Error(`too many files: ${writes.length} > ${MAX_FILES}`)
  if (total > MAX_TOTAL_BYTES) throw new Error(`bundle is ${total} bytes; the cap is ${MAX_TOTAL_BYTES}`)
  if (!writes.some(write => write.path === 'SKILL.md')) throw new Error('SKILL.md is required in every skill bundle')

  const deletes: string[] = []
  for (const rawPath of input.delete ?? []) {
    const path = assertSafeRelPath(rawPath)
    if (path === 'SKILL.md') throw new Error('SKILL.md cannot be deleted by a save')
    deletes.push(path)
  }

  return { writes, deletes }
}
