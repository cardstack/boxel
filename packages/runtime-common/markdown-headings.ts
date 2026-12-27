// The headings of a skill's markdown and their anchors, and the markdown a
// skill set builds from its skills, for the base realm's skill cards and for
// the Node indexer, which computes the same fields without loading them.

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

// What a skill set reads of one of its `SkillReference`s.
export interface SkillSetEntry {
  topicName?: string | null;
  inclusionMode?: string | null;
  essentials?: string | null;
  skill?: { cardTitle?: string | null; instructions?: string | null } | null;
}

export function isFence(line: string): boolean {
  if (!line) return false;
  const c = line[0];
  return (c === '`' || c === '~') && line.startsWith(c.repeat(3));
}

export function getModeLabel(mode: string): string {
  return mode === 'full'
    ? 'Full'
    : mode === 'essential'
      ? 'Essential'
      : 'Link Only';
}

// Normalize markdown header levels so the top-level header in any skill becomes H2.
// Skips fenced code blocks. Used both for building instructions and for counting
// how many headings a skill contributes to the combined document.
export function normalizeHeaders(markdown: string): string {
  if (!markdown) return markdown;

  const lines = markdown.split('\n');
  let insideFence = false;

  // Pass 1: find minimum header level outside fenced code
  let minLevel: number | undefined;
  for (const raw of lines) {
    const trimmed = raw.trim();
    if (isFence(trimmed)) {
      insideFence = !insideFence;
      continue;
    }
    if (insideFence) continue;
    const m = trimmed.match(/^(#{1,6})\s+/);
    if (m) {
      const lvl = m[1].length;
      minLevel = minLevel === undefined ? lvl : Math.min(minLevel, lvl);
    }
  }

  if (minLevel === undefined) return markdown;

  const levelShift = 2 - minLevel; // make top level ## (H2)
  if (levelShift === 0) return markdown;

  // Pass 2: shift headers outside fences
  insideFence = false;
  const out: string[] = [];
  for (const raw of lines) {
    const trimmed = raw.trim();
    if (isFence(trimmed)) {
      insideFence = !insideFence;
      out.push(raw);
      continue;
    }
    if (insideFence) {
      out.push(raw);
      continue;
    }
    const m = raw.match(/^(\s*)(#{1,6})\s+(.*)$/);
    if (m) {
      const leading = m[1] ?? '';
      const rest = m[3] ?? '';
      const newLevel = Math.max(2, Math.min(6, m[2].length + levelShift));
      out.push(`${leading}${'#'.repeat(newLevel)} ${rest}`);
    } else {
      out.push(raw);
    }
  }
  return out.join('\n');
}

// Compute table of contents markdown for a Skill Set's related skills
// Updated to handle frontMatter, backMatter, and different indentation styles
export function computeTableOfContents(
  relatedSkills: (SkillSetEntry | null | undefined)[] = [],
  frontMatter?: string,
  backMatter?: string,
): string | undefined {
  const tocLines: string[] = [];
  let sectionNumber = 0;

  // ²⁵⁵ Parse markdown heading (## or ###) into structured data
  // Handles headers with or without leading whitespace
  const parseHeading = (
    line: string,
  ): { level: number; text: string; id: string } | null => {
    // ²⁵⁶ Match headers with optional leading whitespace (for indented content)
    const match = line.match(/^\s*(#{2,3})\s+(.+)$/);
    if (!match) return null;

    const level = match[1].length;
    let raw = match[2].trim();

    const idMatch = raw.match(/\{#([a-z0-9-]+)\}/);
    const explicitId = idMatch ? idMatch[1] : null;

    // Strip explicit ID, HTML tags, and link markdown
    raw = raw
      .replace(/\s*\{#[a-z0-9-]+\}\s*/g, '')
      .replace(/^[\d.]+\s+/, '')
      .replace(/<[^>]*>/g, '')
      .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
      .trim();

    const id = explicitId || slugifyHeading(raw);
    return { level, text: raw, id };
  };

  // Helper to extract headers from markdown content
  const extractHeadersFromMarkdown = (
    content: string,
    baseIndent: number = 1,
  ): void => {
    if (!content) return;

    let inFence = false;

    for (const rawLine of content.split('\n')) {
      if (isFence(rawLine.trim())) {
        inFence = !inFence;
        continue;
      }
      if (inFence) continue;

      const heading = parseHeading(rawLine);
      if (!heading) continue;

      // Calculate indent based on header level relative to base
      const indent = '  '.repeat(heading.level - 2 + baseIndent);
      tocLines.push(`${indent}- [${heading.text}](#${heading.id})`);
    }
  };

  // Process frontMatter headers (if any)
  if (frontMatter) {
    extractHeadersFromMarkdown(frontMatter, 0);
  }

  // Process related skills
  for (let i = 0; i < relatedSkills.length; i++) {
    const skillRef = relatedSkills[i];
    if (!skillRef) continue;

    sectionNumber += 1;

    const topicName =
      skillRef.topicName || skillRef.skill?.cardTitle || 'Untitled';
    const dividerAnchorId = `skill-divider-${i}`;
    tocLines.push(`- [**${sectionNumber}** ${topicName}](#${dividerAnchorId})`);

    const mode = skillRef.inclusionMode || 'link-only';

    // ²⁶² Get skill content based on inclusion mode
    const skillContent =
      skillRef.skill?.instructions && mode === 'full'
        ? skillRef.skill.instructions
        : mode === 'essential' && skillRef.essentials
          ? skillRef.essentials
          : '';

    if (!skillContent) continue;

    // Extract headers with indent level 1 (nested under skill divider)
    let inFence = false;

    for (const rawLine of skillContent.split('\n')) {
      if (isFence(rawLine.trim())) {
        inFence = !inFence;
        continue;
      }
      if (inFence) continue;

      const heading = parseHeading(rawLine);
      if (!heading) continue;

      // ²⁶⁴ Indent nested headers: 2 spaces for H2, 4 spaces for H3
      const indent = '  '.repeat(heading.level - 1);
      tocLines.push(`${indent}- [${heading.text}](#${heading.id})`);
    }
  }

  // Process backMatter headers (if any)
  if (backMatter) {
    extractHeadersFromMarkdown(backMatter, 0);
  }

  const toc = tocLines.join('\n');
  return toc.length > 0 ? toc : undefined;
}
