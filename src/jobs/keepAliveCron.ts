import cron from "node-cron";

/**
 * Ping /api/health so Render does not spin the service down while this process is up.
 * Note: once the free instance has already slept, only an *external* request can wake it
 * (frontend WarmApi, UptimeRobot, etc.). Internal cron cannot run while the dyno is asleep.
 */
export function startKeepAliveCron() {
  const port = process.env.PORT || "4000";
  const external = (process.env.RENDER_EXTERNAL_URL || "").replace(/\/+$/, "");
  const base = external || `http://127.0.0.1:${port}`;
  const url = `${base}/api/health`;

  if (!external) {
    console.warn(
      "[keep-alive] RENDER_EXTERNAL_URL is unset — pinging localhost only. " +
        "On Render, set RENDER_EXTERNAL_URL (or rely on Render’s built-in var) so idle spin-down is prevented.",
    );
  }

  // Every 5 minutes — under typical free-tier idle windows.
  cron.schedule("*/5 * * * *", async () => {
    try {
      const res = await fetch(url, { method: "GET" });
      if (!res.ok) {
        console.warn(`[keep-alive] ping ${url} → HTTP ${res.status}`);
      }
    } catch (err) {
      console.warn("[keep-alive] ping failed:", err instanceof Error ? err.message : err);
    }
  });

  console.log(`[keep-alive] pinging ${url} every 5 minutes`);
}
