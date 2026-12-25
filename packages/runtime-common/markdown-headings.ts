// The headings of a skill's markdown and their anchors, for the base realm's
// skill cards and for the Node indexer, which computes the same fields without
// loading them.

// Shared slugify function - SINGLE SOURCE OF TRUTH for ID generation
export function slugifyHeading(text: string): string {
  return (
    text
      .toLowerCase()
      .trim()
      // Remove leading numbers and dots (e.g., "1. ", "2.1 ", "1.2.3 ")
      .replace(/^[\d.]+\s+/, '')
      .replace(/[\u{1F300}-\u{1F9FF}]/gu, '') // Remove emoji
      .replace(/[\u{2600}-\u{26FF}]/gu, '')
      .replace(/[\u{2700}-\u{27BF}]/gu, '')
      .replace(/[^\w\s-]/g, '')
      .replace(/\s+/g, '-')
      .replace(/^-+|-+$/g, '')
  );
}

export interface TocItem {
  level: number;
  text: string;
  id: string;
  badge?: string;
}

// Parse headers from markdown text with deterministic ID generation
export function parseMarkdownHeaders(markdown?: string): Array<TocItem> {
  if (!markdown) {
    return [];
  }
  const headers: Array<TocItem> = [];
  const usedIds = new Set<string>();
  const headingRe = /^ {0,3}(#{2,3})\s+(.+)$/;
  let insideFence = false;

  for (const line of markdown.split('\n')) {
    const trimmed = line.trim();
    if (trimmed.startsWith('```') || trimmed.startsWith('~~~')) {
      insideFence = !insideFence;
      continue;
    }
    if (insideFence) continue;

    const m = headingRe.exec(line);
    if (!m) continue;

    const level = m[1].length;

    // Check for explicit ID: {#custom-id}
    const idMatch = m[2].match(/\{#([a-z0-9-]+)\}/);
    const explicitId = idMatch ? idMatch[1] : null;

    // Remove {#id} from display text
    const text = m[2].replace(/\s*\{#[a-z0-9-]+\}\s*/, '').trim();

    // Generate base ID
    let baseId = explicitId || slugifyHeading(text);

    // Deduplicate IDs
    let finalId = baseId;
    let suffix = 2;
    while (usedIds.has(finalId)) {
      finalId = `${baseId}-${suffix}`;
      suffix++;
    }
    usedIds.add(finalId);

    headers.push({ level, text, id: finalId });
  }

  return headers;
}

// Pre-process markdown to inject anchor elements before each heading.
// Uses parseMarkdownHeaders for ID generation so IDs are identical to the toc field.
// Processes line-by-line to skip fenced code blocks.
export function injectHeadingAnchors(markdown?: string): string {
  if (!markdown) return '';

  const headers = parseMarkdownHeaders(markdown);
  let idx = 0;
  let insideFence = false;
  const headingRe = /^ {0,3}(#{2,3})\s+(.+)$/;

  return markdown
    .split('\n')
    .map((line) => {
      const trimmed = line.trim();
      if (trimmed.startsWith('```') || trimmed.startsWith('~~~')) {
        insideFence = !insideFence;
        return line;
      }
      if (insideFence) return line;

      const m = headingRe.exec(line);
      if (!m) return line;

      const item = headers[idx++];
      if (!item) return line;
      const cleanText = m[2].replace(/\s*\{#[a-z0-9-]+\}\s*$/, '').trim();
      return `<a id="${item.id}" aria-hidden="true"></a>\n${m[1]} ${cleanText}`;
    })
    .join('\n');
}
