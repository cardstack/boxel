export function Timestamped<T extends new (...args: any[]) => object>(Base: T) {
  return class extends Base {};
}
