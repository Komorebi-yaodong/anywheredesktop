const LOCAL_FILE_FRAGMENT = '#anywhere-local-file='
const EXTERNAL_LINK_PROTOCOLS = new Set(['http:', 'https:', 'mailto:', 'tel:'])

function localFileFragment(href) {
  try {
    return (
      LOCAL_FILE_FRAGMENT +
      encodeURIComponent(new URL(href).href).replace(
        /['()]/g,
        (ch) => `%${ch.charCodeAt(0).toString(16)}`
      )
    )
  } catch {
    return ''
  }
}

// DOMPurify treats <file:///...> as markup before Markdown is parsed. Replace
// the destination before sanitizing; never restore raw URL text into clean HTML.
export function preserveAngleFileDestinations(markdown) {
  return markdown.replace(
    /(!?\[[^\][\r\n]+\]\([ \t]*|^[ \t]{0,3}\[[^\]\r\n]+\]:[ \t]*)<(file:\/\/[^<>\r\n]+)>/gim,
    (match, prefix, href) => {
      if (prefix.startsWith('!')) return match
      const fragment = localFileFragment(href)
      return fragment ? prefix + fragment : match
    }
  )
}

// Convert other parsed file links, not media src attributes, to inert fragments
// before XMarkdown's sanitizer. No file URL is navigable as an href.
export function preserveLocalFileLinks() {
  return (root) => {
    const nodes = [root]
    while (nodes.length) {
      const node = nodes.pop()
      const href = node.properties?.href
      if (node.tagName === 'a' && typeof href === 'string' && /^file:\/\//i.test(href)) {
        node.properties.href = localFileFragment(href)
      }
      if (node.children) for (const child of node.children) nodes.push(child)
    }
  }
}

export function classifyMessageLink(href) {
  const value = href.trim()
  if (value.startsWith('#') && !value.startsWith(LOCAL_FILE_FRAGMENT)) return { kind: 'anchor' }

  try {
    if (value.startsWith(LOCAL_FILE_FRAGMENT)) {
      const url = new URL(decodeURIComponent(value.slice(LOCAL_FILE_FRAGMENT.length)))
      if (url.protocol === 'file:') return { kind: 'external', url: url.href }
    } else {
      const url = new URL(value)
      if (EXTERNAL_LINK_PROTOCOLS.has(url.protocol)) return { kind: 'external', url: url.href }
    }
  } catch {
    // Empty, malformed and relative hrefs must not reload the renderer.
  }
  return { kind: 'blocked' }
}
