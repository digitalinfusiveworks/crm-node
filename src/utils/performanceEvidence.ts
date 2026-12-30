import { problem } from '../services/performanceScoring';

export const EVIDENCE_TYPES: Record<string, string> = {
  pdf: 'application/pdf', doc: 'application/msword',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp',
  mp4: 'video/mp4', webm: 'video/webm', mp3: 'audio/mpeg', wav: 'audio/wav',
};
export const evidenceLimit = (mime: string) => /^(video|audio)\//.test(mime) ? 25 * 1024 * 1024 : 10 * 1024 * 1024;
export function evidenceLinks(raw: unknown): string[] {
  if (raw == null) return [];
  if (!Array.isArray(raw) || raw.length > 5) problem('Add up to five evidence links.');
  return [...new Set(raw.map(value => {
    if (typeof value !== 'string' || value.length > 2048) problem('Enter a valid evidence link up to 2,048 characters.');
    try {
      const url = new URL(value.trim());
      if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) throw Error();
      return url.href;
    } catch { return problem('Evidence links must begin with http:// or https:// and contain no login credentials.'); }
  }))];
}
export function evidenceSignature(ext: string, header: Buffer): boolean {
  const hex = header.toString('hex');
  if (ext === 'pdf') return header.subarray(0, 5).toString() === '%PDF-';
  if (ext === 'doc') return hex.startsWith('d0cf11e0a1b11ae1');
  if (ext === 'docx') return hex.startsWith('504b0304');
  if (ext === 'png') return hex.startsWith('89504e470d0a1a0a');
  if (['jpg', 'jpeg'].includes(ext)) return hex.startsWith('ffd8ff');
  if (ext === 'webp') return header.subarray(0, 4).toString() === 'RIFF' && header.subarray(8, 12).toString() === 'WEBP';
  if (ext === 'wav') return header.subarray(0, 4).toString() === 'RIFF' && header.subarray(8, 12).toString() === 'WAVE';
  if (ext === 'mp4') return header.subarray(4, 8).toString() === 'ftyp';
  if (ext === 'webm') return hex.startsWith('1a45dfa3');
  if (ext === 'mp3') return header.subarray(0, 3).toString() === 'ID3' || (header[0] === 0xff && (header[1] & 0xe0) === 0xe0);
  return false;
}
