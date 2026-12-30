import { Router, Request, Response, NextFunction } from "express";
import { publicView, publicSign } from "../services/clientDocumentSigning";

// Mount with NO auth middleware:
//   app.use("/api/public/document-signing", publicDocumentSigningRoutes);
// Access is controlled by the private, non-guessable token in the URL.
const router = Router();

const hits = new Map<string, number[]>();
function limit(max: number, windowMs = 10 * 60 * 1000) {
  return (req: Request, res: Response, next: NextFunction) => {
    const k = `${req.ip}:${req.method}:${req.baseUrl}`;
    const now = Date.now();
    const recent = (hits.get(k) || []).filter((t) => now - t < windowMs);
    if (recent.length >= max) { res.status(429).json({ code: "RATE_LIMITED", message: "Too many requests. Please wait a few minutes and try again." }); return; }
    recent.push(now); hits.set(k, recent);
    if (hits.size > 5000) for (const [key, arr] of hits) if (!arr.some((t) => now - t < windowMs)) hits.delete(key);
    next();
  };
}
const fail = (res: Response, e: any) => {
  if (!e.status) console.error("[documentSigning]", e);
  res.status(e.status || 500).json({ code: e.status ? e.code || "ERROR" : "INTERNAL_ERROR", message: e.status ? e.message : "Unable to complete this request." });
};

router.get("/:token", limit(120), async (req, res) => {
  try { res.json(await publicView(String(req.params.token))); } catch (e) { fail(res, e); }
});
router.post("/:token/sign", limit(15), async (req, res) => {
  try { res.json(await publicSign(req, String(req.params.token))); } catch (e) { fail(res, e); }
});

export default router;
