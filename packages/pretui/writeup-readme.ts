// The readMe a search returns for a Pret UI component Spec, built from the
// component's write-up. A search entry carries a Spec's readMe and none of its
// links, so what an agent needs to call the component travels in the readMe,
// while the write-up stays the only place it is written.

const FENCE = '```';
const SENTENCE_END = /(?<=[.!?])\s+/;

// The text under `## <heading>`, up to the next `## ` heading.
export function writeupSection(markdown: string, heading: string): string {
  let start = markdown.indexOf(`## ${heading}`);
  if (start === -1) {
    return '';
  }
  let body = markdown.slice(markdown.indexOf('\n', start) + 1);
  let next = body.indexOf('\n## ');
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
// first two sentences of its "What it is", with where the full write-up is.
export function readMeFromWriteup(
  ref: { module?: string; name?: string } | undefined,
  writeup: string | undefined,
): string {
  let parts: string[] = [];
  if (ref?.module && ref?.name) {
    let binding = ref.name === 'default' ? 'Component' : `{ ${ref.name} }`;
    parts.push(
      `${FENCE}gts\nimport ${binding} from '${ref.module}';\n${FENCE}`,
    );
  }
  if (!writeup) {
    return parts.join('\n\n');
  }
  let contract = firstFencedBlock(writeupSection(writeup, 'The contract'));
  if (contract) {
    parts.push(`**Contract:**\n\n${FENCE}\n${contract}\n${FENCE}`);
  }
  let lead = writeupSection(writeup, 'What it is').split('\n\n')[0] ?? '';
  let sentences = lead.split(SENTENCE_END).slice(0, 2).join(' ').trim();
  let name = ref?.module?.split('/').pop();
  let pointer = name
    ? `Full write-up: \`components/${name}.md\` in the Pret UI realm.`
    : '';
  let closing = [sentences, pointer].filter(Boolean).join(' ');
  if (closing) {
    parts.push(closing);
  }
  return parts.join('\n\n');
}
