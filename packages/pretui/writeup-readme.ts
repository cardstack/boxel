// The readMe a search returns for a Pret UI component Spec, built from the
// component's write-up. A search entry carries a Spec's readMe and none of its
// links, so what an agent needs to call the component travels in the readMe,
// while the write-up stays the only place it is written.

const FENCE = '```';
const SENTENCE_END = /(?<=[.!?])\s+/;
const NEXT_HEADING = /^## /m;

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// The text under the line `## <heading>`, up to the next `## ` heading.
function writeupSection(markdown: string, heading: string): string {
  let match = new RegExp(`^## ${escapeRegExp(heading)}[ \\t]*$`, 'm').exec(
    markdown,
  );
  if (!match) {
    return '';
  }
  let body = markdown.slice(match.index + match[0].length).replace(/^\n/, '');
  let next = body.search(NEXT_HEADING);
  return (next === -1 ? body : body.slice(0, next)).trim();
}

// The first fenced block in a section, without its fences.
function firstFencedBlock(section: string): string | undefined {
  let open = section.indexOf(FENCE);
  if (open === -1) {
    return undefined;
  }
  let blockStart = section.indexOf('\n', open) + 1;
  let close = section.indexOf(FENCE, blockStart);
  return close === -1 ? undefined : section.slice(blockStart, close).trim();
}

// The import line, the args block of the write-up's "The contract", and the
// first two sentences of its "What it is", with the write-up's own URL.
export function readMeFromWriteup(
  ref: { module?: string; name?: string } | undefined,
  writeup: { id?: string | null; content?: string | null } | undefined,
): string {
  let parts: string[] = [];
  if (ref?.module && ref?.name) {
    let binding = ref.name === 'default' ? 'Component' : `{ ${ref.name} }`;
    parts.push(
      `${FENCE}gts\nimport ${binding} from '${ref.module}';\n${FENCE}`,
    );
  }
  let content = writeup?.content;
  if (content) {
    let contract = firstFencedBlock(writeupSection(content, 'The contract'));
    if (contract) {
      parts.push(`**Contract:**\n\n${FENCE}\n${contract}\n${FENCE}`);
    }
  }
  let lead = content
    ? (writeupSection(content, 'What it is').split('\n\n')[0] ?? '')
    : '';
  let sentences = lead.split(SENTENCE_END).slice(0, 2).join(' ').trim();
  let pointer = writeup?.id ? `Full write-up: \`${writeup.id}\`.` : '';
  let closing = [sentences, pointer].filter(Boolean).join(' ');
  if (closing) {
    parts.push(closing);
  }
  return parts.join('\n\n');
}
