import { Router } from "express";
import { getMode, setMode, type SimulatorMode } from "../services/simulator.service.ts";
import { requireAuth } from "../middleware/requireAuth.ts";

const router = Router();

const VALID_MODES: SimulatorMode[] = ["normal", "high-volatility", "crash"];

router.get("/simulator/mode", async (_req, res) => {
  try {
    res.json({ status: "ok", data: { mode: await getMode() } });
  } catch {
    res.status(503).json({ status: "error", message: "Simulator mode unavailable" });
  }
});

router.post("/simulator/mode", requireAuth, async (req, res) => {
  // Market mode affects every account. Keep the control local to development.
  if (process.env.NODE_ENV === "production") {
    return res.status(403).json({ status: "error", message: "Simulator controls disabled" });
  }
  const { mode } = req.body ?? {};

  if (!VALID_MODES.includes(mode)) {
    return res.status(400).json({
      status: "error",
      message: `mode must be one of: ${VALID_MODES.join(", ")}`,
    });
  }

  try {
    await setMode(mode);
  } catch {
    return res.status(503).json({ status: "error", message: "Simulator mode unavailable" });
  }
  res.json({ status: "ok", data: { mode } });
});

export default router;
