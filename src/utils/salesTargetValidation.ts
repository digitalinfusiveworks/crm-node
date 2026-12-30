import { fromZonedTime } from 'date-fns-tz';
import { fail } from '../services/salesTargetAccess';
import { METRICS, isRateMetric, isCountMetric } from '../utils/salesTargetCalculations';
export function text(v: any, label: string, max: number, required = false) {
  if (v === undefined || v === null) v = '';
  if (typeof v !== 'string' || v.length > max || (required && !v.trim())) fail(`${label} is required and must be at most ${max} characters`);
  return v.trim();
}
export function calendarDate(value: unknown) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) fail('Dates must use YYYY-MM-DD');
  const probe = new Date(`${value}T00:00:00Z`);
  if (!Number.isFinite(+probe) || probe.toISOString().slice(0, 10) !== value) fail('Invalid calendar date');
  return value;
}
export function dateRange(data: any) {
  const timezone = text(data.timezone || 'Asia/Kolkata', 'Timezone', 80, true);
  try { new Intl.DateTimeFormat('en-US', { timeZone: timezone }).format(); } catch { fail('Invalid timezone'); }
  const parse = (v: any, end: boolean) => {
    calendarDate(v);
    return fromZonedTime(`${v}T${end ? '23:59:59.999' : '00:00:00.000'}`, timezone);
  };
  const startDate = parse(data.startDate, false), endDate = parse(data.endDate, true);
  if (+endDate < +startDate || +endDate - +startDate > 366 * 5 * 86400000) fail('End date must follow start date, within five years');
  return { startDate, endDate, timezone };
}
export function targetFields(data: any) {
  const period = text(data.period, 'Period', 20, true);
  if (!['Daily', 'Weekly', 'Monthly', 'Quarterly', 'Yearly', 'Custom'].includes(period)) fail('Invalid period');
  if (!METRICS.some(m => m.key === data.metric)) fail('This metric is not supported by the current CRM data');
  const targetValue = Number(data.targetValue);
  if (!Number.isFinite(targetValue) || targetValue <= 0 || targetValue > 1e15) fail('Enter a positive target value up to 1,000,000,000,000,000');
  if (isRateMetric(data.metric) && targetValue > 100) fail('Win rate must be between 0 and 100');
  if (isCountMetric(data.metric) && !Number.isInteger(targetValue)) fail('Count targets must be whole numbers');
  const minimumDeals = isRateMetric(data.metric) ? Number(data.minimumDeals ?? 1) : 1;
  if (!Number.isSafeInteger(minimumDeals) || minimumDeals < 1) fail('Minimum deals must be a positive whole number');
  if (!['INR', 'USD', 'EUR', 'GBP', 'AUD', 'CAD', 'SGD', 'AED', 'JPY', 'CNY'].includes(data.currency)) fail('Invalid currency');
  if (!['Active', 'Paused', 'Completed'].includes(data.status)) fail('Invalid target status');
  return { name: text(data.name, 'Target name', 150, true), description: text(data.description, 'Description', 2000),
    period, ...dateRange(data), metric: data.metric, targetValue, minimumDeals, currency: data.currency, status: data.status };
}
