import { Request, Response } from 'express';
import { verifyEmail } from '../services/emailVerificationService';

export async function verify(req: Request, res: Response): Promise<void> {
  const email = typeof req.body?.email === 'string' ? req.body.email.trim() : '';
  if (!email || email.length > 254) { res.status(400).json({ message: 'email is required (up to 254 characters)', field: 'email' }); return; }
  res.json({ result: await verifyEmail(String((req as any).workspaceId), email) });
}
