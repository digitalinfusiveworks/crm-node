import { Evaluator } from './types';
import { cfg, fail, list, na, notChecked, pass, plural, warn } from './helpers';

const real = (i: { src: string }) => !!i.src;
const fileName = (u: string) => decodeURIComponent((u.split('?')[0].split('/').pop() || u));
const GENERIC_FILE = /^(img|image|dsc|dscn|dscf|photo|pic|picture|screenshot|screen[-_ ]shot|untitled|capture|download|banner|scan|whatsapp[-_ ]image)[-_ ]?\d*([-_ ]?\d+)*\./i;
const HASHED_FILE = /^[a-f0-9]{16,}\./i;

export const mediaEvaluators: Record<string, Evaluator> = {
  'img.load': {
    needs: 'snap',
    needsRendered: true,
    run: (ctx) => {
      if (!ctx.images) return notChecked('Image checking is switched off in the audit settings, or the page has no fetchable images.');
      if (!ctx.images.length) return na('The page has no images to fetch.');
      const bad = ctx.images.filter((p) => p.status === 0 || p.status >= 400);
      const total = new Set(ctx.snap!.images.filter((i) => i.abs).map((i) => i.abs)).size;
      const limitation = total > ctx.images.length ? `Checked ${ctx.images.length} of ${total} images.` : undefined;
      if (!bad.length) return pass(`${ctx.images.length} images load`, 'Every image checked loads successfully.', { limitation });
      return fail(plural(bad.length, 'broken image'), `Images that do not load: ${list(bad.map((b) => `${fileName(b.url)} (${b.status || b.error || 'no response'})`), 4)}.`, { evidence: { broken: bad.slice(0, 25) }, limitation });
    },
  },

  'img.decorative_alt': {
    needs: 'snap',
    needsRendered: true,
    run: (ctx) => {
      const imgs = ctx.snap!.images.filter(real);
      if (!imgs.length) return na('The page has no images.');
      const bad = imgs.filter((i) => (i.role === 'presentation' || i.role === 'none' || i.ariaHidden) && i.alt !== null && i.alt.trim() !== '');
      if (!bad.length) return pass('appropriate', 'Decorative images (if any) use an empty alt attribute.');
      return warn(`${bad.length} decorative with alt text`, `Images marked decorative still have alt text: ${list(bad.map((b) => fileName(b.src)), 4)}. Use alt="".`);
    },
  },

  'img.filenames': {
    needs: 'snap',
    needsRendered: true,
    run: (ctx) => {
      const imgs = ctx.snap!.images.filter((i) => i.abs);
      if (!imgs.length) return na('The page has no image files.');
      const bad = imgs.filter((i) => { const f = fileName(i.abs!); return GENERIC_FILE.test(f) || HASHED_FILE.test(f); });
      if (!bad.length) return pass('descriptive', 'Image file names are descriptive.');
      return warn(`${bad.length} of ${imgs.length} generic`, `Generic file names: ${list(bad.map((b) => fileName(b.abs!)), 4)}.`, { evidence: { files: bad.slice(0, 25).map((b) => b.abs) } });
    },
  },

  'img.formats': {
    needs: 'snap',
    needsRendered: true,
    run: (ctx) => {
      const imgs = ctx.snap!.images.filter((i) => i.ext && !(i.ext === 'svg'));
      if (!imgs.length) return na('The page has no raster images.');
      const legacy = imgs.filter((i) => ['jpg', 'jpeg', 'png', 'gif', 'bmp'].includes(i.ext) && !i.inPicture);
      if (legacy.length / imgs.length <= 0.3) return pass(`${imgs.length - legacy.length} of ${imgs.length} modern`, 'Most images use efficient formats.');
      return warn(`${legacy.length} of ${imgs.length} older formats`, `${legacy.length} images use JPEG/PNG/GIF; WebP or AVIF is typically 25–50% smaller.`, { evidence: { files: legacy.slice(0, 25).map((i) => i.abs || i.src) } });
    },
  },

  'img.dimensions': {
    needs: 'snap',
    needsRendered: true,
    run: (ctx) => {
      const imgs = ctx.snap!.images.filter((i) => real(i) && i.ext !== 'svg');
      if (!imgs.length) return na('The page has no images.');
      const bad = imgs.filter((i) => !(i.width && i.height) && !i.hasAspectRatio);
      if (!bad.length) return pass(`${imgs.length} images`, 'Every image declares its dimensions, so space is reserved while it loads.');
      return warn(`${bad.length} of ${imgs.length} without dimensions`, `Images without width and height can shift the layout as they load: ${list(bad.map((b) => fileName(b.src)), 4)}.`, { evidence: { files: bad.slice(0, 25).map((i) => i.src) } });
    },
  },

  'img.oversized': {
    needs: 'snap',
    needsRendered: true,
    run: (ctx) => {
      if (!ctx.images) return notChecked('Image checking is switched off in the audit settings.');
      const sized = ctx.images.filter((p) => p.bytes > 0);
      if (!sized.length) return notChecked('The servers did not report image sizes, so file weight could not be checked.');
      const maxKb = cfg(ctx, 'maxKb', 300);
      const big = sized.filter((p) => p.bytes > maxKb * 1024).sort((a, b) => b.bytes - a.bytes);
      const kb = (n: number) => `${Math.round(n / 1024)} KB`;
      if (!big.length) return pass(`largest ${kb(Math.max(...sized.map((s) => s.bytes)))}`, `No image checked exceeds ${maxKb} KB.`);
      return warn(`${big.length} over ${maxKb} KB`, `Heavy images: ${list(big.map((b) => `${fileName(b.url)} (${kb(b.bytes)})`), 4)}.`, { evidence: { heavy: big.slice(0, 25) } });
    },
  },

  'img.lazy_below_fold': {
    needs: 'snap',
    needsRendered: true,
    run: (ctx) => {
      const imgs = ctx.snap!.images.filter(real);
      if (imgs.length <= 3) return na('The page has too few images for lazy loading to matter.');
      const later = imgs.slice(3);
      const eager = later.filter((i) => i.loading !== 'lazy');
      if (eager.length / later.length <= 0.5) return pass(`${later.length - eager.length} of ${later.length} lazy`, 'Images further down the page are lazy-loaded.');
      return warn(`${eager.length} of ${later.length} eager`, `${eager.length} images below the first screen load immediately; add loading="lazy".`, { evidence: { files: eager.slice(0, 25).map((i) => i.src) } });
    },
  },

  'img.no_lazy_hero': {
    needs: 'snap',
    needsRendered: true,
    run: (ctx) => {
      const first = ctx.snap!.images.find(real);
      if (!first) return na('The page has no images.');
      if (first.loading === 'lazy') return fail('first image is lazy', `The first image (${fileName(first.src)}) is lazy-loaded, which delays the main content. Remove loading="lazy" and add fetchpriority="high".`, { evidence: { src: first.src } });
      return pass(first.fetchPriority === 'high' ? 'eager, high priority' : 'eager', 'The first image is not lazy-loaded.');
    },
  },
};
