/**
 * Formula functions that take rows plus the names of the row fields to read,
 * such as `SUMIF_BY(rows; "status"; "open"; "amount")`. A static reader needs
 * this to see `amount` as a field name rather than as text.
 */
export interface RowKeyArgs {
  /** Position of the rows argument. */
  rows: number;
  /** Positions of the arguments that each name one field of a row. */
  keys: readonly number[];
  /** Position of the criteria object, whose keys name fields of a row. */
  criteria?: number;
}

export const ROW_KEY_ARGS: Readonly<Record<string, RowKeyArgs>> = {
  'COL/2': { rows: 0, keys: [1] },
  'SUMIF_BY/4': { rows: 0, keys: [1, 2] },
  'AVERAGEIF_BY/4': { rows: 0, keys: [1, 2] },
  'COUNTIF_BY/3': { rows: 0, keys: [1] },
  'SUMIFS_BY/3': { rows: 0, keys: [1], criteria: 2 },
  'AVERAGEIFS_BY/3': { rows: 0, keys: [1], criteria: 2 },
  'COUNTIFS_BY/2': { rows: 0, keys: [], criteria: 1 },
  'LOOKUP_BY/4': { rows: 0, keys: [1, 3] },
  'NPV_BY/3': { rows: 1, keys: [2] },
  'IRR_BY/2': { rows: 0, keys: [1] },
  'IRR_BY/3': { rows: 0, keys: [1] },
  'XNPV_BY/4': { rows: 1, keys: [2, 3] },
  'XIRR_BY/3': { rows: 0, keys: [1, 2] },
  'XIRR_BY/4': { rows: 0, keys: [1, 2] },
  'VLOOKUP_BY/4': { rows: 0, keys: [1, 3] },
  'VLOOKUP_BY/5': { rows: 0, keys: [1, 3] },
};
