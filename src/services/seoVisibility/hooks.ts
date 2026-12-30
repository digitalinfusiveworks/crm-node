import mongoose, { Schema } from 'mongoose';

/**
 * Marks the SEO files "dirty" whenever blog posts or glossary terms are created, edited, published, unpublished,
 * re-slugged, scheduled-published or deleted — however the change was made (admin API, scheduler, scripts).
 * It is a single tiny write; the background job does the regeneration. The service is loaded lazily to avoid an
 * import cycle with the models, and nothing runs when there is no database connection.
 */
export function attachSeoHooks(schema: Schema, label: 'blog' | 'glossary'): void {
  const fire = () => {
    if (mongoose.connection.readyState !== 1) return;
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    require('./service').notifyContentChanged(label);
  };
  schema.post('save', fire);
  schema.post('insertMany', fire);
  for (const op of ['updateOne', 'updateMany', 'findOneAndUpdate', 'findOneAndDelete', 'deleteOne', 'deleteMany', 'findOneAndReplace', 'replaceOne'] as const) {
    schema.post(op as any, fire);
  }
}
