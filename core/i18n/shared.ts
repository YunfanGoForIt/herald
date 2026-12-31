// Shared by browser and server. Keep this dependency-free and safe for worker bundles.
export const LOCALES = ['en','zh-CN'] as const;
export type Locale = typeof LOCALES[number];
export type Params = Readonly<Record<string,unknown>>;
export type Catalog = Readonly<Record<string,readonly [string,string]>>;
export type LocalePack = {en: Readonly<Record<string,string>>; 'zh-CN'?: Readonly<Record<string,string>>};
export const isLocale = (value: unknown): value is Locale => value === 'en' || value === 'zh-CN';
export function matchLocale(value: unknown): Locale | undefined {
 if (typeof value !== 'string') return;
 const tag = value.trim().toLowerCase().split(/[-_]/,1)[0];
 if (tag === 'en') return 'en';
 if (tag === 'zh') return 'zh-CN';
}

export function negotiateLocale(header: string | undefined, fallback: Locale): Locale {
 if (!header || header.length > 4096) return fallback;
 let best = fallback, max = 0;
 for (const part of header.split(',')) {
  const [range, weight] = part.trim().split(/\s*;\s*/);
  const locale = matchLocale(range);
  if (!locale) continue;
  const quality = weight == null ? 1 : /^q=(?:0(?:\.\d{0,3})?|1(?:\.0{0,3})?)$/i.test(weight) ? Number(weight.slice(2)) : 0;
  if (quality > max) { max = quality; best = locale; }
  if (max === 1) break;
 }
 return best;
}

export function interpolate(template: string, params?: Params): string {
 if (!params || !template.includes('{')) return template;
 return template.replace(/\{([a-zA-Z0-9_]+)\}/g, (whole,key) =>
  Object.hasOwn(params,key) ? String(params[key] ?? '') : whole);
}

export function translate(locale: Locale, en: string, zh: string, params?: Params) {
 return interpolate(locale === 'zh-CN' ? zh : en, params);
}

export function translator<const T extends Catalog>(catalog: T, current: () => Locale) {
 return (key: keyof T & string, params?: Params, locale = current()) => {
  const pair = Object.hasOwn(catalog,key) && catalog[key];
  return pair ? translate(locale,pair[0],pair[1],params) : key;
 };
}

// Validate extension catalogs once at registration, away from the render path.
export function validateLocalePack(pack: LocalePack) {
 const keys = (text:string) => [...new Set([...text.matchAll(/\{([a-zA-Z0-9_]+)\}/g)].map(m=>m[1]))].sort().join(',');
 if (!pack?.en || typeof pack.en !== 'object' || Array.isArray(pack.en)) throw new TypeError('Missing en catalog');
 for (const locale of LOCALES) {
  const dict = pack[locale];
  if (dict === undefined) continue;
  if (!dict || typeof dict !== 'object' || Array.isArray(dict)) throw new TypeError('Invalid catalog: '+locale);
  for (const [key, text] of Object.entries(dict)) {
   if (!Object.hasOwn(pack.en,key) || typeof text !== 'string' || !text.trim() ||
     (locale !== 'en' && keys(text) !== keys(pack.en[key]))) {
    throw new TypeError('Invalid message or placeholders: '+locale+'.'+key);
   }
  }
 }
}

export function packText(pack: LocalePack | undefined, locale: Locale, key: string, params?: Params) {
 if (!pack || !pack.en || !Object.hasOwn(pack.en,key)) return key;
 const dict = pack[locale];
 const text = dict && Object.hasOwn(dict,key) && dict[key];
 const source = typeof text === 'string' && text ? text : pack.en[key];
 return typeof source === 'string' ? interpolate(source,params) : key;
}
