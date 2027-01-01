// Runs the online connector on AWS Lambda behind the load balancer.
import { makeHandler } from "./hosted.js";
import { isDubExtra } from "./dub-extras.js";
import { isLiveExtra } from "./live.js";

interface LoadBalancerEvent {
  httpMethod: string;
  path: string;
  queryStringParameters?: Record<string, string>;
  headers?: Record<string, string>;
  body?: string | null;
  isBase64Encoded?: boolean;
}

const env = (name: string, fallback: string) => process.env[name] || fallback;

const resource = env("CONNECTOR_RESOURCE", "https://mcp.reedapt.com/mcp");
const issuer = env("CONNECTOR_ISSUER", "https://auth.reedapt.com");
const handle = makeHandler({
  resource,
  issuer,
  connectionUrl: env("CONNECTOR_CONNECTION_URL", "https://auth.reedapt.com/api/v1/oauth/connection"),
  apiUrl: env("CONNECTOR_API_URL", "https://api.reedapt.com/v1"),
  // Production: https://live-api.reedapt.com. Unset, there are no Live tools.
  liveUrl: process.env.CONNECTOR_LIVE_API_URL || undefined,
  dubEditing: process.env.CONNECTOR_DUB_EDITING === "true",
  broadcastDubbing: process.env.CONNECTOR_BROADCAST_DUBBING === "true",
  // Such as "highlights,questions,traffic", as each is released to everyone.
  liveExtras: (process.env.CONNECTOR_LIVE_EXTRAS || "").split(",").filter(isLiveExtra),
  // Such as "subtitles,requests,broadcast-upload,line-editing".
  dubExtras: (process.env.CONNECTOR_DUB_EXTRAS || "").split(",").filter(isDubExtra),
  dubExtraUsers: (process.env.CONNECTOR_DUB_EXTRA_USERS || "").split(",").map((id) => id.trim()).filter(Boolean),
  mediaOrigin: process.env.CONNECTOR_MEDIA_ORIGIN || undefined,
  driveLinks: process.env.CONNECTOR_DRIVE_LINKS === "true",
  uploadOrigins: (process.env.CONNECTOR_UPLOAD_ORIGINS || "").split(",").filter(Boolean),
  logRequests: true,
  openaiChallenge: process.env.OPENAI_APPS_CHALLENGE,
  page: process.env.CONNECTOR_PAGE || undefined,
});

export async function handler(event: LoadBalancerEvent) {
  try {
    const hasBody = event.httpMethod !== "GET" && event.httpMethod !== "HEAD";
    const response = await handle(
      new Request(new URL(event.path, new URL(resource).origin), {
        method: event.httpMethod,
        headers: event.headers,
        body: hasBody && event.body ? Buffer.from(event.body, event.isBase64Encoded ? "base64" : "utf8") : undefined,
      }),
    );
    return {
      statusCode: response.status,
      headers: Object.fromEntries(response.headers),
      body: await response.text(),
      isBase64Encoded: false,
    };
  } catch (err) {
    console.error("request failed:", err instanceof Error ? err.message : err);
    return {
      statusCode: 500,
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ error: "internal", error_description: "Something went wrong. Try again." }),
      isBase64Encoded: false,
    };
  }
}
