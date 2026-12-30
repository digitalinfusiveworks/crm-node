// Which suppression entries still block. Only 'validation' entries carry an end date.
export const VALIDATION_BLOCK_DAYS = 30;

/** Filter for entries that still block. A null or missing expiresAt never expires. */
export const liveSuppression = () => ({ $or: [{ expiresAt: null }, { expiresAt: { $gt: new Date() } }] });
