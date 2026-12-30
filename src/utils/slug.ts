import AppointmentCalendar from '../models/AppointmentSubmission';
import AppointmentForm from '../models/AppointmentForm';

function slugify(name: string): string {
  return name
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '') || 'form';
}

/**
 * Generates a globally-unique, URL-safe slug from a person's name for their
 * public booking page (/book/:slug). Appends -2, -3, ... on collision.
 */
export async function generateUniqueSlug(name: string): Promise<string> {
  const base = slugify(name);
  let slug = base;
  let suffix = 1;
  // eslint-disable-next-line no-await-in-loop
  while (await AppointmentCalendar.exists({ slug })) {
    suffix += 1;
    slug = `${base}-${suffix}`;
  }
  return slug;
}

/**
 * Generates a globally-unique, URL-safe slug for a custom appointment form (/book-form/:slug).
 */
export async function generateUniqueFormSlug(name: string): Promise<string> {
  const base = slugify(name);
  let slug = base;
  let suffix = 1;
  // eslint-disable-next-line no-await-in-loop
  while (await AppointmentForm.exists({ slug })) {
    suffix += 1;
    slug = `${base}-${suffix}`;
  }
  return slug;
}
