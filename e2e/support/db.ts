/**
 * Direct read access to the e2e database — reserved for values a real user
 * would get out-of-band. Specs must otherwise drive everything through the API.
 *
 * OTPs: the server stores them as an HMAC, so they can't be read back. The e2e
 * server runs with ALLOW_DEV_OTP=true, which makes every issued code E2E_OTP;
 * readOtp() waits until the code has been issued and returns that value.
 */
import { MongoClient } from 'mongodb';
import { MONGO_DB, MONGO_URI, E2E_OTP } from './env';

let client: MongoClient | null = null;

async function db() {
  if (!client) client = await new MongoClient(MONGO_URI).connect();
  return client.db(MONGO_DB);
}

export async function readOtp(email: string): Promise<string> {
  for (let i = 0; i < 20; i++) {
    const user = await (await db()).collection('users').findOne({ email: email.toLowerCase() });
    if (user?.otp?.code) return E2E_OTP;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`No OTP found for ${email}`);
}

export async function closeDb(): Promise<void> {
  await client?.close();
  client = null;
}
