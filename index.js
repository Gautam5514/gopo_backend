
const path = require("path");
require("dotenv").config({ path: path.join(__dirname, ".env"), override: true });


const { Sentry, init: initSentry } = require("./config/sentry");
initSentry();

const express = require("express");
const cors = require("cors");
const mongoose = require("mongoose");
const { startCleanupScheduler } = require("./services/cleanupService");
const { syncDefaultPlans } = require("./services/billingService");
const { globalLimiter } = require("./middleware/rateLimiter");
const { startJobRunner, stopJobRunner } = require("./workers/jobRunner");
const { plainBody } = require("./middleware/plainBody");
const { clientError, errorHandler, isServerError } = require("./middleware/errors");
const { ensureEmailImages } = require("./services/emailImages");
const { checkConfig } = require("./config/check");

checkConfig();



const app = express();
app.disable("x-powered-by");

// When deployed behind Nginx, Railway, Render, or any reverse proxy, req.ip
// would otherwise reflect the proxy IP instead of the real client IP, making
// every user share the same rate-limit counter. Trust exactly one proxy hop.
app.set("trust proxy", 1);



mongoose.set("bufferCommands", false);



const allowedOrigins = (process.env.CORS_ORIGINS || "http://localhost:3000")
  .split(",")
  .map((origin) => origin.trim())
  .filter(Boolean);

app.use(
  cors({
    origin(origin, callback) {
      // Allow non-browser tools (curl, Postman) and configured web origins.
      if (!origin || allowedOrigins.includes(origin)) {
        return callback(null, true);
      }
      return callback(clientError(403, "This website is not allowed to use the API."));
    },
    methods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
    allowedHeaders: ["Content-Type", "Authorization"],
    credentials: false,
  })
);
app.use("/api/billing/webhook", express.raw({ type: "application/json" }), require("./routes/billingWebhookRoutes"));
app.use(express.json());
app.use(express.urlencoded({ extended: false }));
app.use(plainBody);

const requireDatabaseConnection = (req, res, next) => {
  if (mongoose.connection.readyState !== 1) {
    return res.status(503).json({
      error: "The service is starting or temporarily unavailable. Please try again in a moment.",
    });
  }
  return next();
};



// For uptime monitors and the hosting platform. Not rate limited.
app.get("/health", (req, res) => {
  const connected = mongoose.connection.readyState === 1;
  res.status(connected ? 200 : 503).json({
    status: connected ? "ok" : "unavailable",
    database: connected ? "connected" : "disconnected",
    uptimeSeconds: Math.round(process.uptime()),
  });
});

app.use("/api", globalLimiter);
// Contact route only needs Resend (no DB), so register before requireDatabaseConnection.
app.use("/api/contact", require("./routes/contactRoutes"));
app.use("/api", requireDatabaseConnection);
app.use("/api/guests", require("./routes/guestRoutes"));
app.use("/api/admin", require("./routes/adminRoutes"));
app.use("/api/auth", require("./routes/authRoutes"));
app.use("/api/billing", require("./routes/billingRoutes"));
app.use("/api/superadmin", require("./routes/superadminRoutes"));



app.get("/", (req, res) => {
  res.send("🚀 API Running");
});



Sentry.setupExpressErrorHandler(app, { shouldHandleError: isServerError });



app.use((req, res) => {
  res.status(404).json({ message: "Route not found" });
});



app.use(errorHandler);


const PORT = process.env.PORT || 5000;

let server;
let shuttingDown = false;

const CONNECT_RETRY_MS = 5_000;

// Mongoose reconnects by itself after a drop, but not when the very first
// connection fails, so that one is retried here until it succeeds.
const connectDatabase = async () => {
  while (!shuttingDown) {
    try {
      await mongoose.connect(process.env.MONGO_URI, {
        serverSelectionTimeoutMS: 10_000,
        // Notice dead sockets, and ping often enough to detect failovers quickly.
        socketTimeoutMS:          90_000,
        heartbeatFrequencyMS:     10_000,
        retryWrites:              true,
        retryReads:               true,
        // Shared by HTTP requests, job workers and matching. Small Atlas tiers
        // allow a few hundred connections in total.
        maxPoolSize:              Number(process.env.MONGO_MAX_POOL_SIZE || 50),
        minPoolSize:              2,
      });
      console.log("✅ MongoDB Connected");
      return true;
    } catch (err) {
      console.error(`❌ MongoDB Error: ${err.message} — retrying in ${CONNECT_RETRY_MS / 1000}s`);
      await mongoose.disconnect().catch(() => {});
      await new Promise((resolve) => setTimeout(resolve, CONNECT_RETRY_MS));
    }
  }
  return false;
};

const startServer = async () => {
  ensureEmailImages();
  // A crowd scanning the QR code connects all at once. Node queues only 511
  // unaccepted connections by default and the rest are refused. (The OS caps
  // this too: 4096 on current Linux, 128 on macOS.)
  server = app.listen({ port: PORT, backlog: 4096 }, () => {
    console.log(`🚀 Server started on port ${PORT}`);
  });
  // Outlast the idle timeout of a proxy in front (Nginx: 60 s); otherwise it can
  // reuse a connection at the moment we close it.
  server.keepAliveTimeout = 65_000;

  if (!(await connectDatabase())) return;
  startCleanupScheduler();
  startJobRunner().catch((err) => console.error("Job runner failed to start:", err.message));
  syncDefaultPlans().catch((err) => console.error("Failed to sync billing plans:", err.message));
};

const shutdown = async (signal) => {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`\n${signal} received — shutting down gracefully`);
  await stopJobRunner();

  // Stop accepting new connections; finish in-flight requests first.
  if (server) {
    server.close(() => {
      mongoose.connection
        .close(false)
        .then(() => {
          console.log("MongoDB connection closed. Exiting.");
          process.exit(0);
        })
        .catch(() => process.exit(1));
    });
  } else {
    process.exit(0);
  }

  // Force exit after 15 s if requests are still hanging.
  // unref() prevents this timer from keeping the process alive on its own.
  setTimeout(() => {
    console.error("Graceful shutdown timed out — forcing exit.");
    process.exit(1);
  }, 15_000).unref();
};

process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT",  () => shutdown("SIGINT"));

startServer();
