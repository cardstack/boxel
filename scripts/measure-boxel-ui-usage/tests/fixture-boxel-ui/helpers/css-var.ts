export default function cssVar(values: Record<string, string>): string {
  return Object.entries(values)
    .map(([name, value]) => `--${name}: ${value}`)
    .join('; ');
}
