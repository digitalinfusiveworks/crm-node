import { Schema, model, Types } from 'mongoose';
import { CURRENCIES } from '../../models/User';
import { PAYMENT_METHODS, type PaymentMethod } from '../../models/Payment';
import { FinanceError } from './ledger';

const extraSettings = {
  invoiceDueDays: { type: Number, min: 0, max: 365 },
  defaultPaymentMethod: { type: String, enum: PAYMENT_METHODS },
  requirePaymentReference: Boolean,
};

const extendedDefaults = {
  invoiceDueDays: 15, defaultPaymentMethod: 'Bank Transfer' as PaymentMethod, requirePaymentReference: false,
};

const configurationSchema = new Schema({
  workspaceId: { type: Schema.Types.ObjectId, required: true, unique: true },
  revision: { type: Number, required: true },
  issueGuard: String,
  issueGuardExpiresAt: Date,
  // Read only. Protects invoice issue until workspaces using the retired calculator switch to the tax engine.
  taxEnabled: Boolean,
  invoiceTerms: String,
  defaultCurrency: String,
  ...extraSettings,
  versions: [{
    _id: false, revision: Number, actor: Schema.Types.ObjectId, at: Date,
    invoiceTerms: String, defaultCurrency: String, ...extraSettings,
  }],
});

export const FinanceConfiguration = model('FinanceConfiguration', configurationSchema);

export const defaultFinanceConfiguration = { revision: 0, invoiceTerms: '', defaultCurrency: '' };
export const financeConfigurationFields = 'revision invoiceTerms defaultCurrency -_id';
export const financeSettingsFields = `${financeConfigurationFields} ${Object.keys(extraSettings).join(' ')}`;

const invalid = (message: string) => new FinanceError(400, 'FINANCE_CONFIG_INVALID', message);
function field(value: unknown, length: number) {
  if (typeof value !== 'string' || value.length > length) throw invalid('Invalid configuration field.');
  return value.trim();
}

export function validateFinanceConfiguration(input: unknown) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw invalid('Invalid finance settings or revision.');
  const values = input as Record<string, unknown>;
  if (typeof values.revision !== 'number' || !Number.isSafeInteger(values.revision) || values.revision < 0) {
    throw invalid('Invalid finance settings or revision.');
  }
  if (['taxEnabled', 'registration', 'rules'].some(key => Object.prototype.hasOwnProperty.call(values, key))) {
    throw invalid('Manage tax rules and registrations in Tax Management.');
  }
  const defaultCurrency = field(values.defaultCurrency, 3).toUpperCase();
  if (defaultCurrency && !(CURRENCIES as readonly string[]).includes(defaultCurrency)) throw invalid('Choose a supported currency.');
  return { defaultCurrency, invoiceTerms: field(values.invoiceTerms, 500) };
}

export async function getFinanceConfiguration(workspaceId: Types.ObjectId | string) {
  const saved = await FinanceConfiguration.findOne({ workspaceId }).select(financeConfigurationFields).lean();
  return { ...defaultFinanceConfiguration, ...saved };
}

export async function getFinanceSettings(workspaceId: Types.ObjectId | string) {
  const saved = await FinanceConfiguration.findOne({ workspaceId })
    .select(financeSettingsFields).lean();
  return {
    revision: saved?.revision ?? defaultFinanceConfiguration.revision,
    invoiceTerms: saved?.invoiceTerms ?? defaultFinanceConfiguration.invoiceTerms,
    defaultCurrency: saved?.defaultCurrency ?? defaultFinanceConfiguration.defaultCurrency,
    invoiceDueDays: saved?.invoiceDueDays ?? extendedDefaults.invoiceDueDays,
    defaultPaymentMethod: saved?.defaultPaymentMethod ?? extendedDefaults.defaultPaymentMethod,
    requirePaymentReference: saved?.requirePaymentReference ?? extendedDefaults.requirePaymentReference,
  };
}

export function validateExtendedFinanceSettings(input: Record<string, unknown>, current: Awaited<ReturnType<typeof getFinanceSettings>>) {
  const invoiceDueDays = input.invoiceDueDays === undefined ? current.invoiceDueDays : input.invoiceDueDays;
  if (typeof invoiceDueDays !== 'number' || !Number.isInteger(invoiceDueDays) || invoiceDueDays < 0 || invoiceDueDays > 365) {
    throw invalid('Default invoice due days must be a whole number from 0 to 365.');
  }
  const defaultPaymentMethod = input.defaultPaymentMethod === undefined ? current.defaultPaymentMethod : input.defaultPaymentMethod;
  if (typeof defaultPaymentMethod !== 'string' || !(PAYMENT_METHODS as readonly string[]).includes(defaultPaymentMethod)) {
    throw invalid('Choose a supported default payment method.');
  }
  const requirePaymentReference = input.requirePaymentReference === undefined
    ? current.requirePaymentReference : input.requirePaymentReference;
  if (typeof requirePaymentReference !== 'boolean') {
    throw invalid('Choose on or off for requiring a payment reference.');
  }
  return { invoiceDueDays, defaultPaymentMethod, requirePaymentReference };
}

export async function requiresTaxEngineSetup(workspaceId: Types.ObjectId | string) {
  return Boolean(await FinanceConfiguration.exists({ workspaceId, taxEnabled: true }));
}
