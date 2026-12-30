import * as R from './recruitmentRules';

export const PROFILE_FIELDS = ['name', 'email', 'phone', 'location', 'skills', 'experienceYears', 'education', 'experience', 'currentCompany', 'currentDesignation', 'noticePeriodDays', 'currentSalary', 'expectedSalary', 'availability', 'compensationCurrency'] as const;
export function snapshotProfile(value: any) {
  const result: Record<string, any> = {};
  for (const key of PROFILE_FIELDS) if (value?.[key] !== undefined) result[key] = Array.isArray(value[key]) ? [...value[key]] : value[key];
  return result;
}
export function publicProfile(body: any) {
  for (const [key, label] of [["name", "Full name"], ["email", "Email"], ["education", "Education"], ["experience", "Work experience"]]) {
    if (typeof body[key] !== "string" || !body[key].trim()) R.fail(400, `${label} is required.`);
  }
  if (body.name.trim().length < 2) R.fail(400, "Full name must contain at least 2 characters.");
  if (body.phone && (typeof body.phone !== "string" || !/^[+\d\s().-]+$/.test(body.phone) || body.phone.replace(/\D/g, "").length < 7 || body.phone.replace(/\D/g, "").length > 15)) R.fail(400, "Enter a valid phone number containing 7 to 15 digits.");
  for (const [key, label] of [["experienceYears", "Experience"], ["noticePeriodDays", "Notice period"], ["currentSalary", "Current salary"], ["expectedSalary", "Expected salary"]]) {
    const value = body[key];
    if (value !== undefined && value !== null && value !== "" && !((typeof value === "number" || (typeof value === "string" && value.trim())) && Number.isFinite(Number(value)))) R.fail(400, `${label} must be a valid number.`);
  }
  if (body.noticePeriodDays !== undefined && body.noticePeriodDays !== "" && body.noticePeriodDays !== null && !Number.isInteger(Number(body.noticePeriodDays))) R.fail(400, "Notice period must be a whole number of days.");
  const profile: Record<string, any> = {
    name: R.text(body.name, 200, true), email: R.email(body.email),
    phone: R.text(body.phone, 40), location: R.text(body.location, 200),
    education: R.text(body.education, 5000, true), experience: R.text(body.experience, 10000, true),
    experienceYears: R.number(body.experienceYears, 0, 80),
    skills: R.list(Array.isArray(body.skills) ? body.skills : R.text(body.skills, 5000, true).split(',').map((v) => v.trim()).filter(Boolean)),
    currentCompany: R.text(body.currentCompany), currentDesignation: R.text(body.currentDesignation),
    availability: R.text(body.availability),
    compensationCurrency: R.text(body.compensationCurrency || 'INR', 3).toUpperCase(),
  };
  if (!['INR', 'USD', 'EUR', 'GBP', 'AUD', 'CAD', 'SGD', 'AED'].includes(profile.compensationCurrency)) R.fail(400, 'Choose a supported compensation currency.');
  if (!profile.skills.length) R.fail(400, 'Add at least one skill.');
  for (const key of ['noticePeriodDays', 'currentSalary', 'expectedSalary']) if (body[key] !== undefined && body[key] !== null && body[key] !== '') profile[key] = R.number(body[key], 0, key === 'noticePeriodDays' ? 3650 : 1e10);
  return profile;
}
export function recruitmentUpdates(body: any) {
  const allowed = ['revision', 'notes', 'tags', 'recruiterId', 'talentPool', 'source'];
  if (Object.keys(body).some((key) => !allowed.includes(key))) R.fail(403, 'Candidate profile details are read-only for staff, including owners. Update recruitment notes, tags, sourcing or assignment separately.');
  const data: Record<string, any> = {};
  if (body.notes !== undefined) data.notes = R.text(body.notes, 15000);
  if (body.tags !== undefined) data.tags = R.list(body.tags);
  if (body.source !== undefined) data.source = R.text(body.source);
  if (body.talentPool !== undefined) {
    if (typeof body.talentPool !== 'boolean') R.fail(400, 'Talent pool must be true or false.');
    data.talentPool = body.talentPool;
  }
  return data;
}
export function visibleProfile(value: any, canReadCompensation: boolean) {
  const profile = snapshotProfile(value);
  if (!canReadCompensation) { delete profile.currentSalary; delete profile.expectedSalary; }
  return profile;
}
