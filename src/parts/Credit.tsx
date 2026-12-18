// Symbols, footprints and 3D models of imported parts are the supplier's drawings.
// Their library asks to be named, with both of its home pages, wherever its data
// is shown or passed on, so this line goes with it and is not to be dropped.
export const LIBRARY = 'JLCEDA/EasyEDA Official Library';
export const LIBRARY_HOMES = ['https://easyeda.com', 'https://lceda.cn/'] as const;

export function LibraryCredit({ what }: { what: string }) {
  return (
    <span className="library-credit">
      {what}: {LIBRARY}{' '}
      ({LIBRARY_HOMES.map((url, i) => (
        <span key={url}>{i > 0 && ', '}<a className="link" href={url} target="_blank" rel="noreferrer">{new URL(url).host}</a></span>
      ))}).
    </span>
  );
}
