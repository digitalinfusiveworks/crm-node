import sanitizeHtml from 'sanitize-html';
import { load } from 'cheerio';
import sharp from 'sharp';
import { escapeHtml } from '../blogSeo';

export class KbError extends Error {
  constructor(public status: number, message: string, public field?: string) { super(message); }
}

export function plain(value: unknown, max: number, field: string): string {
  if (value == null) return '';
  if (typeof value !== 'string' || value.trim().length > max) {
    throw new KbError(422, `Use at most ${max} characters.`, field);
  }
  return value.trim();
}

export function slugify(value: string): string {
  const slug = value.normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase()
    .replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 160).replace(/-$/, '');
  if (!slug) throw new KbError(422, 'Enter a slug with letters or numbers.', 'slug');
  return slug;
}

interface ContentNode {
  text?: string;
  tag?: string;
  attrs?: Record<string, string>;
  children?: ContentNode[];
}

const tags = ['p', 'div', 'br', 'h2', 'h3', 'h4', 'strong', 'b', 'em', 'i', 'u', 'ul', 'ol', 'li',
  'a', 'table', 'thead', 'tbody', 'tr', 'th', 'td', 'pre', 'code', 'img', 'figure', 'figcaption', 'blockquote', 'hr'];

export function imageData(value: string): boolean {
  const match = /^data:image\/(png|jpeg|webp);base64,([A-Za-z0-9+/]+={0,2})$/.exec(value);
  if (!match || match[2].length > 660_000) return false;
  const bytes = Buffer.from(match[2], 'base64');
  if (bytes.toString('base64') !== match[2]) return false;
  if (match[1] === 'png') return bytes.length >= 33 && bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'));
  if (match[1] === 'jpeg') return bytes.length >= 8 && bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255
    && bytes[bytes.length - 2] === 255 && bytes[bytes.length - 1] === 217;
  return bytes.length >= 20 && bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP';
}

async function optimizeImage(value: string, field: string) {
  const error = new KbError(422, 'Choose a valid PNG, JPEG or WebP image under 480 KB.', field);
  if (!imageData(value)) throw error;
  const declared = value.slice('data:image/'.length, value.indexOf(';'));
  try {
    const input = Buffer.from(value.slice(value.indexOf(',') + 1), 'base64');
    const image = sharp(input, { failOn: 'error', limitInputPixels: 24_000_000 });
    const metadata = await image.metadata();
    if (metadata.format !== declared || (metadata.pages ?? 1) > 1) throw error;
    const output = await image.rotate().resize({ width: 1600, height: 1600, fit: 'inside', withoutEnlargement: true })
      .webp({ quality: 82 }).toBuffer();
    if (output.length > 480_000) throw error;
    return `data:image/webp;base64,${output.toString('base64')}`;
  } catch {
    throw error;
  }
}

export async function renderContent(value: unknown, existingHtml = '') {
  const html = plain(value, 850_000, 'content');
  const clean = sanitizeHtml(html, {
    allowedTags: tags,
    allowedAttributes: { a: ['href'], img: ['src', 'alt'] },
    allowedSchemes: ['https', 'http', 'mailto'],
    allowedSchemesByTag: { img: ['data'] },
    allowProtocolRelative: false,
    nestingLimit: 24,
    transformTags: { h1: 'h2', b: 'strong', i: 'em' },
  });
  const $ = load(clean, {}, false);
  const existing = load(existingHtml, {}, false);
  const knownImages = new Set(existing('img').toArray().map(element => existing(element).attr('src')));
  const images = $('img').toArray();
  if (images.length > 12) throw new KbError(422, 'Use up to 12 images per article.', 'content');
  for (const element of images) {
    const img = $(element);
    const source = img.attr('src') || '';
    if (!plain(img.attr('alt'), 300, 'content')) {
      throw new KbError(422, 'Add alt text to each image.', 'content');
    }
    if (!knownImages.has(source)) img.attr('src', await optimizeImage(source, 'content'));
  }
  const headings: { id: string; text: string; level: number }[] = [];
  $('h2,h3,h4').each((index, element) => {
    const text = $(element).text().trim();
    const id = `kb-heading-${index + 1}`;
    $(element).attr('id', id);
    if (text) headings.push({ id, text, level: Number(element.tagName[1]) });
  });
  const elements = $.root().contents().toArray();
  function node(element: (typeof elements)[number]): ContentNode | null {
    if (element.type === 'text') return { text: element.data };
    if (element.type !== 'tag') return null;
    return { tag: element.name, attrs: element.attribs, children: element.children.map(node).filter((item): item is ContentNode => item !== null) };
  }
  const contentJson = elements.map(node).filter((item): item is ContentNode => item !== null);
  const bodyText = $.root().contents().toArray().map(element => $(element).text())
    .join(' ').replace(/\s+/g, ' ').trim();
  const sanitizedHtml = $.html();
  if (sanitizedHtml.length > 850_000) throw new KbError(422, 'Reduce the number or sizes of the images.', 'content');
  return { contentJson, sanitizedHtml, headings, bodyText };
}

export function videoEmbed(value: unknown): string {
  const text = plain(value, 500, 'video');
  if (!text) return '';
  try {
    const url = new URL(text);
    if (url.protocol === 'https:' && !url.username && !url.password && !url.port) {
      const youtube = url.hostname === 'youtu.be' ? url.pathname.slice(1)
        : ['www.youtube.com', 'youtube.com'].includes(url.hostname) && url.pathname === '/watch' ? url.searchParams.get('v') : null;
      if (youtube && /^[\w-]{11}$/.test(youtube)) return `https://www.youtube-nocookie.com/embed/${youtube}`;
      if (['vimeo.com', 'www.vimeo.com'].includes(url.hostname) && /^\/\d{1,15}$/.test(url.pathname)) {
        return `https://player.vimeo.com/video${url.pathname}`;
      }
    }
  } catch { /* Report invalid URLs as field errors. */ }
  throw new KbError(422, 'Enter an HTTPS YouTube or Vimeo video URL.', 'video');
}

export async function featuredImage(value: unknown, alt: string, existing = '') {
  const source = plain(value, 660_100, 'featuredImage');
  if (source && !alt) throw new KbError(422, 'Add alt text for the featured image.', 'featuredImage');
  return source && source !== existing ? optimizeImage(source, 'featuredImage') : source;
}

export function renderMedia(revision: { featuredImage: string; imageAlt: string; embed: string }): string {
  const image = revision.featuredImage
    ? `<figure><img src="${escapeHtml(revision.featuredImage)}" alt="${escapeHtml(revision.imageAlt)}"></figure>` : '';
  const video = revision.embed
    ? `<iframe title="Video tutorial" loading="lazy" referrerpolicy="no-referrer" allowfullscreen src="${escapeHtml(revision.embed)}"></iframe>` : '';
  return image + video;
}
