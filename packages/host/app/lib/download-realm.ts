import { createURLSignature } from '@cardstack/runtime-common/url-signature';

function fallbackDownloadName(realmURL: URL) {
  let segments = realmURL.pathname.split('/').filter(Boolean);
  let base =
    segments.length >= 2
      ? segments.slice(-2).join('-')
      : (segments[0] ?? realmURL.hostname);
  base = base.replace(/[^a-zA-Z0-9._-]+/g, '-').replace(/^-+|-+$/g, '');
  return base.length > 0 ? `${base}.zip` : 'realm.zip';
}

// Downloads a realm's files as a zip, from the realm server at `serverURL`.
// Without a token the server answers as it does anyone who isn't signed in,
// so only a realm everyone may read is downloaded.
export async function downloadRealm({
  realmURL,
  serverURL,
  token,
}: {
  realmURL: string;
  serverURL: string;
  token: string | undefined;
}): Promise<void> {
  let downloadURL = new URL('/_download-realm', serverURL);
  downloadURL.searchParams.set('realm', realmURL);
  if (token) {
    downloadURL.searchParams.set('token', token);
    // The signature binds the token to this URL.
    downloadURL.searchParams.set(
      'sig',
      await createURLSignature(token, downloadURL),
    );
  }

  // An anchor makes the browser stream the file to disk, without loading it
  // into memory.
  let link = document.createElement('a');
  link.href = downloadURL.href;
  link.download = fallbackDownloadName(new URL(realmURL));
  document.body.appendChild(link);
  link.click();
  link.remove();
}
