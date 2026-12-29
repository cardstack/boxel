import type { Path } from './utils.ts';
import {
  access,
  elementIndex,
  isSliceAccessor,
  normalizeLeadingSliceAccessors,
  setOwn,
  shallowClone,
  Type,
  typeOf,
} from './utils.ts';
import { JqEvaluateError } from '../../errors.ts';
import { chargeAllocation, sizeOfArraySlots } from '../runtimeState.ts';

export function setPath(input: any, path: Path, value: any) {
  if (path.length === 0) return value;
  const type = typeOf(input);
  const normalizedPath = normalizeLeadingSliceAccessors(
    type === Type.array ? input.length : 0,
    path,
  );
  let accessor = normalizedPath[0];
  if (
    typeof accessor === 'number' &&
    (type === Type.array || input === null || input === undefined)
  ) {
    accessor = elementIndex(type === Type.array ? input.length : 0, accessor);
    if (accessor < 0) {
      throw new JqEvaluateError('Out of bounds negative array index');
    }
  }
  // Writing past an array's end fills the gap with nulls, so `.[n] = x`
  // allocates n slots however small the input is.
  if (typeof accessor === 'number') {
    const length = type === Type.array ? input.length : 0;
    if (accessor >= length)
      chargeAllocation(sizeOfArraySlots(accessor - length + 1));
  }
  const clone =
    input === undefined || input === null
      ? typeOf(accessor) === Type.string
        ? {}
        : []
      : shallowClone(input);
  access(clone, accessor);
  if (normalizedPath.length === 1) {
    if (isSliceAccessor(accessor)) {
      if (typeOf(value) !== Type.array) {
        throw new JqEvaluateError(
          `An array slice can only be assigned an array`,
        );
      }
      clone.splice(accessor.start, accessor.end - accessor.start, ...value);
    } else {
      setOwn(clone, accessor as string | number, value);
    }
  } else {
    if (isSliceAccessor(accessor)) {
      throw new JqEvaluateError(
        'setPath: Leading slice accessors are not normalized',
      );
    }
    setOwn(
      clone,
      accessor as string | number,
      setPath(access(clone, accessor), normalizedPath.slice(1), value),
    );
  }
  return clone;
}
