export function cardCount(count: number): string {
  return `${count} ${count === 1 ? 'card' : 'cards'}`;
}
