import { Router } from "express";
import { getMode, setMode, type SimulatorMode } from "../services/simulator.service.ts";
import { requireAuth } from "../middleware/requireAuth.ts";

const router = Router();

const VALID_MODES: SimulatorMode[] = ["normal", "high-volatility", "crash"];

router.get("/simulator/mode", (_req, res) => {
  res.json({ status: "ok", data: { mode: getMode() } });
});

router.post("/simulator/mode", requireAuth, (req, res) => {
  const { mode } = req.body;

  if (!VALID_MODES.includes(mode)) {
    return res.status(400).json({
      status: "error",
      message: `mode must be one of: ${VALID_MODES.join(", ")}`,
    });
  }

  setMode(mode);
  res.json({ status: "ok", data: { mode } });
});

export default router;
