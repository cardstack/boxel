// Coded values keep the file's own number — a `flash` of 25 stays 25 — while
// still reading as English. Persisting the label instead would throw away the
// only thing that survives a vocabulary correction, and persisting the code
// alone would make every consumer re-implement the lookup.
export const METADATA_VOCABULARIES: Record<
  string,
  Record<string, string>
> = Object.freeze({
  'exif-orientation': {
    '1': 'Normal',
    '2': 'Mirror horizontal',
    '3': 'Rotate 180',
    '4': 'Mirror vertical',
    '5': 'Mirror + rotate 270',
    '6': 'Rotate 90 CW',
    '7': 'Mirror + rotate 90',
    '8': 'Rotate 270 CW',
  },
  'exif-flash': {
    '0': 'No flash',
    '1': 'Fired',
    '5': 'Fired, no return',
    '7': 'Fired, return detected',
    '16': 'Off, did not fire',
    '24': 'Auto, did not fire',
    '25': 'Auto, fired',
  },
  'geo-source': {
    'exif-gps': 'EXIF GPS IFD',
    'ios-photos': 'iOS Photos convention',
    'android-photos': 'Android Photos convention',
  },
  // Which tagging convention the track's descriptive metadata came from. Worth
  // recording because the schemes disagree about what a field means — an ID3v2
  // `TRCK` is "4/12" while an MP4 `trkn` atom is a pair of integers — so a
  // consumer comparing two files needs to know which it is reading.
  'tag-scheme': {
    id3v2: 'ID3v2',
    'riff-info': 'RIFF LIST-INFO',
    'mp4-atoms': 'MP4 metadata atoms',
    'vorbis-comment': 'Vorbis comment',
    xmp: 'XMP',
  },
  'channel-mode': {
    mono: 'Mono',
    stereo: 'Stereo',
    'joint-stereo': 'Joint stereo',
    'dual-mono': 'Dual mono',
    surround: 'Surround',
  },
  'color-space': {
    srgb: 'sRGB',
    'display-p3': 'Display P3',
    'adobe-rgb': 'Adobe RGB',
    rec2020: 'Rec. 2020',
    grayscale: 'Grayscale',
    'grayscale-alpha': 'Grayscale + alpha',
    indexed: 'Indexed color',
    ycbcr: 'YCbCr',
    cmyk: 'CMYK',
    uncalibrated: 'Uncalibrated',
  },
});

// An unrecognized code renders as itself rather than disappearing: a file
// carrying a vendor extension we don't have a word for is still evidence.
export function labelForCode(scheme?: string, code?: string): string {
  if (!scheme || code === undefined || code === null || code === '') {
    return '';
  }
  return METADATA_VOCABULARIES[scheme]?.[String(code)] ?? String(code);
}
