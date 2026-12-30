import type { Format } from '@cardstack/base/card-api';

// The formats the kernel renders a card in. `isolated` is the default when
// the page names none.
export const kernelFormats = [
  'fitted',
  'embedded',
  'isolated',
  'edit',
] as const;
export type KernelFormat = (typeof kernelFormats)[number] & Format;

export function isKernelFormat(value: unknown): value is KernelFormat {
  return (kernelFormats as readonly unknown[]).includes(value);
}
