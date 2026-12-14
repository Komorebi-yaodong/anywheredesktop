import { createRequire } from 'node:module'

// Both synchronous callers share one vocabulary. Do not build it on app startup.
const load = createRequire(import.meta.url)
let tokenizer
export function getTokenizer() {
  tokenizer ??= load('gpt-tokenizer')
  return tokenizer
}
