import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "dotenv";

const root = resolve(fileURLToPath(new URL("..", import.meta.url)));
const env = parse(await readFile(resolve(root, ".env")));
const version = /^v\d+\.\d+$/.test(env.META_GRAPH_API_VERSION || "")
  ? env.META_GRAPH_API_VERSION : "v27.0";
let failures = 0;

function expiry(value) {
  if (value === 0) return "no scheduled expiry";
  if (!Number.isFinite(value) || value < 0) return "unknown";
  return new Date(value * 1000).toISOString();
}

async function request(url, token) {
  try {
    const response = await fetch(url, {
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(15000),
    });
    const body = await response.json();
    return { ok: response.ok && !body.error, body, status: response.status };
  } catch {
    return { ok: false, body: {}, status: "network error" };
  }
}

function resultLine(label, result) {
  if (!result.ok) {
    failures++;
    const code = result.body?.error?.code;
    const subcode = result.body?.error?.error_subcode;
    console.log(`${label}: failed (HTTP ${result.status}${code ? `, Meta code ${code}` : ""}${subcode ? `, subcode ${subcode}` : ""})`);
    return;
  }
  const data = result.body.data;
  if (data) {
    if (!data.is_valid) failures++;
    console.log(`${label}: ${data.is_valid ? "valid" : "invalid"}; type=${data.type || "unknown"}; expires=${expiry(data.expires_at)}; data-access-expires=${expiry(data.data_access_expires_at)}`);
    return;
  }
  console.log(`${label}: API connection valid; expiry unknown`);
}

const user = env.META_ACCESS_TOKEN;
const page = env.FACEBOOK_PAGE_ACCESS_TOKEN;
const threads = env.THREADS_ACCESS_TOKEN;

if (user && user !== "replace_me") {
  const url = new URL(`https://graph.facebook.com/${version}/debug_token`);
  url.searchParams.set("input_token", user);
  resultLine("Instagram/User", await request(url, user));
} else { console.log("Instagram/User: not configured"); failures++; }

if (page && page !== "replace_me") {
  resultLine("Facebook Page connection", await request(`https://graph.facebook.com/${version}/me?fields=id,name`, page));
  if (user && user !== "replace_me") {
    const url = new URL(`https://graph.facebook.com/${version}/debug_token`);
    url.searchParams.set("input_token", page);
    const metadata = await request(url, user);
    if (metadata.ok) resultLine("Facebook Page expiry", metadata);
    else console.log("Facebook Page expiry: unknown (requires a valid app admin token to inspect)");
  }
} else { console.log("Facebook Page: not configured"); failures++; }

if (threads && threads !== "replace_me") {
  const threadsVersion = /^v\d+\.\d+$/.test(env.THREADS_API_VERSION || "")
    ? env.THREADS_API_VERSION : "v1.0";
  resultLine("Threads", await request(`https://graph.threads.net/${threadsVersion}/me?fields=id,username`, threads));
} else { console.log("Threads: not configured"); failures++; }

if (failures) process.exitCode = 1;
