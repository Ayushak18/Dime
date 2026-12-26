import { requestLogging, requestError } from "./middleware/request-logging.ts";
import notificationRouter from "./routes/notification.routes.ts";
import "./lib/env.ts";
import express from "express";
import cors from "cors";
import cookieParser from "cookie-parser";
import healthRouter from "./routes/health.routes.ts";
import stocksRouter from "./routes/stock.routes.ts";
import authRouter from "./routes/auth.routes.ts";
import simulatorRouter from "./routes/simulator.routes.ts";
import portfolioRouter from "./routes/portfolio.routes.ts";
import orderRouter from "./routes/order.routes.ts";
import walletRouter from "./routes/wallet.routes.ts";
import watchlistRouter from "./routes/watchlist.routes.ts";

const app = express();
app.use(requestLogging);

app.use(
  cors({
    origin: process.env.WEB_ORIGIN ?? "http://localhost:3000",
    credentials: true,
    exposedHeaders: ["X-Request-Id"],
  }),
);
app.use(express.json());
app.use(cookieParser());
app.use("/api/v1", healthRouter);
app.use("/api/v1", stocksRouter);
app.use("/api/v1/notifications", notificationRouter);
app.use("/api/v1/wallet", walletRouter);
app.use("/api/v1/watchlist", watchlistRouter);
app.use("/api/v1", authRouter);
app.use("/api/v1", simulatorRouter);
app.use("/api/v1/portfolio", portfolioRouter);
app.use("/api/v1", orderRouter);

app.use(requestError);

export default app;
