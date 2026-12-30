import { Model } from 'mongoose';

/**
 * Cast a find()-style filter to a model's schema types — ObjectIds, Dates,
 * numbers — including inside $in / $nin / $or / $and.
 *
 * Mongoose casts find() filters automatically but does NOT cast aggregation
 * pipelines. A filter built from request strings (workspaceId from the JWT,
 * ids from query params) therefore matches nothing inside a $match stage, and
 * every total built that way silently comes back 0. Run any filter that is
 * headed for aggregate() through this first.
 *
 * Throws a CastError for an invalid id, which the shared error handler turns
 * into a 400 naming the field.
 */
export function castFilter(model: Model<any>, filter: Record<string, any>): Record<string, any> {
  return (model.find() as any).cast(model, filter);
}