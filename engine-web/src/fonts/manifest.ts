import { assFontNames } from './ass-font-names.js';

const keys = ['url', 'file', 'file_name', 'path', 'href'];
const extension = /\.(?:ttf|otf|woff2?|ttc|eot)(?:[?#]|$)/iu;
type Candidate = { path: string; family: string[] };

function entries(value: unknown): Candidate[] {
  if (typeof value === 'string') return [{ path: value, family: [] }];
  if (Array.isArray(value)) return value.flatMap(entries);
  if (!value || typeof value !== 'object') return [];
  const map = new Map<string, unknown>(Object.entries(value));
  for (const key of keys) {
    const path = map.get(key);
    const family = map.get('family');
    if (typeof path === 'string') {
      return [{ path, family: Array.isArray(family) ? family.filter((v): v is string => typeof v === 'string') : [] }];
    }
  }
  return [...map.values()].flatMap(entries);
}

export function manifestUrls(value: unknown, url: string, script: string, direct: readonly string[] = []): string[] {
  return parseManifest(value, url)(script, direct);
}

export function parseManifest(value: unknown, url: string) {
  const fonts = entries(value).filter(font => extension.test(font.path));
  if (!fonts.length && !(Array.isArray(value) && !value.length)) throw Error('Invalid font manifest');
  const named = Array.isArray(value) && fonts.every(font => font.family.length > 0);
  const base = url.slice(0, url.lastIndexOf('/') + 1);
  const resolve = (path: string) => /^https?:\/\//iu.test(path) ? path : base + path.replace(/^\//u, '');
  const listed = new Set(fonts.map(({ path }) => resolve(path)));
  return (script: string, direct: readonly string[]) => {
    const required = new Set(named ? assFontNames(script).map(name => name.toLowerCase()) : []);
    const selected = fonts.filter(font => !named || font.family.some(name => required.has(name.toLowerCase())))
      .map(({ path }) => resolve(path));
    return [...direct.filter(path => !listed.has(path)), ...selected];
  };
}
