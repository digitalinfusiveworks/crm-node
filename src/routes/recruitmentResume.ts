import { Router } from "express";
import * as handlers from "../controllers/recruitmentResume";
export const resumeRouter = Router();
resumeRouter.use((_req, res, next) => {
  res.setHeader("Cache-Control", "no-store");
  next();
});

resumeRouter.post("/upload", handlers.postUpload);

resumeRouter.post("/confirm", handlers.postConfirm);
