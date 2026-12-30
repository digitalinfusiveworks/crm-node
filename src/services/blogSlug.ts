import mongoose from 'mongoose';
import BlogPost from '../models/BlogPost';
import BlogSlugRedirect from '../models/BlogSlugRedirect';

type Id = mongoose.Types.ObjectId | string;

/**
 * True when `slug` is reserved as an old URL of a DIFFERENT post. New posts
 * must not take such a slug, or they would hijack links that belong to
 * another article.
 */
export async function slugTakenByRedirect(slug: string, exceptPostId?: Id): Promise<boolean> {
  const filter: Record<string, unknown> = { slug };
  if (exceptPostId) filter.post = { $ne: exceptPostId };
  return !!(await BlogSlugRedirect.exists(filter));
}

/**
 * Call after a post's slug has changed and been saved.
 * - If the old URL was ever public, remember it so it redirects.
 * - If the post is moving back to a slug it used before, drop that redirect
 *   (the live post always wins over a redirect).
 */
export async function recordSlugChange(args: {
  oldSlug: string;
  newSlug: string;
  postId: Id;
  wasEverPublic: boolean;
}): Promise<void> {
  const { oldSlug, newSlug, postId, wasEverPublic } = args;
  if (!oldSlug || oldSlug === newSlug) return;

  await BlogSlugRedirect.deleteOne({ slug: newSlug, post: postId });

  if (wasEverPublic) {
    await BlogSlugRedirect.updateOne({ slug: oldSlug }, { $set: { post: postId } }, { upsert: true });
  }
}

/** Remove every redirect of a post (used when the post is deleted: its old URLs should 404). */
export async function clearRedirectsFor(postId: Id): Promise<void> {
  await BlogSlugRedirect.deleteMany({ post: postId });
}

/**
 * For a slug that is not a live post: the CURRENT slug of the published post
 * it used to belong to, or null. Never returns the same slug (no loops).
 */
export async function resolveRedirectSlug(slug: string): Promise<string | null> {
  const r = await BlogSlugRedirect.findOne({ slug }).select('post').lean();
  if (!r) return null;
  const p = await BlogPost.findOne({ _id: r.post, status: 'published' }).select('slug').lean();
  if (!p || !p.slug || p.slug === slug) return null;
  return p.slug;
}
