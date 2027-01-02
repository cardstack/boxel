// The made-up notifications a page can send, by the name the realm server
// knows each by (`realm-server/lib/notifications/demo.ts`).
export const SAMPLES: Record<string, string> = {
  urgent: 'Something stopped',
  'needs-you': 'Something needs a look',
  approval: 'An approval',
  update: 'A quiet update',
  long: 'Very long text',
  several: 'Several at once',
  flood: 'Forty at once',
  worse: 'Make it worse',
  settle: 'Settle one',
  twice: 'The same event twice',
  expires: 'Ends in a minute',
  clear: 'Clear the samples',
};
