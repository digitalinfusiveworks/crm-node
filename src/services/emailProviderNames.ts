/** Does this provider really deliver email? ('log' and test stand-ins do not.) Check this, never one provider's name. */
export const isLiveEmailProvider = (name?: string | null): boolean => ['brevo-smtp', 'ses', 'ses+brevo'].includes(String(name));

/** Is Amazon SES switched on (alone or with Brevo as backup)? */
export const sesIsOn = (): boolean => ['ses', 'ses-brevo'].includes(process.env.EMAIL_DELIVERY_MODE || '');
