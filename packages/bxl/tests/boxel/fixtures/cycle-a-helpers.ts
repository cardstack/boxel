// One half of a helper cycle across two modules; see cycle-b-helpers.ts.
import { fx } from '../../../src/index.ts';

export const halve = fx`def halve(x): IF(x < 1, x, double(x / 4));`;
