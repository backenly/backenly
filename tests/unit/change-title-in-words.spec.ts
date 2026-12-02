/**
 * A CHANGE'S TITLE IS SHOWN IN WORDS
 * ==================================
 * Production QA (2026-11-27, report 78): a table drop's details in History said
 * "Asked for: DROP_TABLE reviews". The executor titles a change with its own
 * name for the action, and code reads that title as written, so it stays as it
 * is where it is stored and is put in words where it is shown
 * (lib/changes/words.ts).
 */

import { changeLabel, titleInWords } from '@/lib/changes/words'

describe('titleInWords', () => {
  it.each([
    ['DROP_TABLE reviews', 'Drop table reviews'],
    ['CREATE_TABLE order_items', 'Create table order_items'],
    ['ADD_COLUMN orders.status', 'Add column orders.status'],
    ['SET_PERMISSION orders', 'Set permission orders'],
    ['SET_BUCKET_UPLOADS product-photos', 'Set bucket uploads product-photos'],
    ['GENERATE_API orders', 'Generate API orders'],
    ['SET_ENV_VAR STRIPE_KEY', 'Set environment variable STRIPE_KEY'],
    ['ADD_FULLTEXT_SEARCH posts', 'Add full-text search posts'],
    ['ENABLE_TEAMS', 'Enable teams'],
  ])('%s reads %s', (stored, shown) => {
    expect(titleInWords(stored)).toBe(shown)
  })

  // Production QA (2026-11-30): an agent's own route module, deleted, read
  // "Asked for: Delete AI function submit-review" while every other page said
  // function. Whoever wrote its code, it is a function.
  it.each([
    ['DELETE_AI_FUNCTION submit-review', 'Delete function submit-review'],
    ['CREATE_AI_FUNCTION send-welcome', 'Create function send-welcome'],
    ['TOGGLE_AI_FUNCTION send-welcome', 'Toggle function send-welcome'],
    ['FIX_AI_FUNCTION send-welcome', 'Fix function send-welcome'],
    ['LIST_AI_FUNCTIONS', 'List functions'],
  ])('%s reads %s, never "AI function"', (stored, shown) => {
    expect(titleInWords(stored)).toBe(shown)
  })

  it('keeps a function\'s own name, even one that spells AI_FUNCTION', () => {
    expect(titleInWords('DELETE_AI_FUNCTION AI_FUNCTION_CLEANUP')).toBe('Delete function AI_FUNCTION_CLEANUP')
  })

  it('keeps what the action names exactly as it was written', () => {
    expect(titleInWords('DROP_TABLE Order Lines')).toBe('Drop table Order Lines')
    expect(titleInWords('ADD_COLUMN orders.SHIPPED_AT')).toBe('Add column orders.SHIPPED_AT')
  })

  it.each([
    'Turn on email and password sign-in',
    'Change sign-in settings',
    'Delete bucket',
    'CREATE TABLE orders (id uuid primary key)',
    'Restore the state before #12',
    'OK',
    '',
  ])('leaves a title already in words as it is: %s', (title) => {
    expect(titleInWords(title)).toBe(title)
  })

  it('reads nothing as nothing', () => {
    expect(titleInWords(null)).toBe('')
    expect(titleInWords(undefined)).toBe('')
  })
})

describe('changeLabel', () => {
  it('is the summary when the change has one', () => {
    expect(changeLabel({ summary: 'Dropped table reviews', title: 'DROP_TABLE reviews' })).toBe('Dropped table reviews')
  })

  it('is the title in words when it has none', () => {
    expect(changeLabel({ summary: null, title: 'DROP_TABLE reviews' })).toBe('Drop table reviews')
  })
})
