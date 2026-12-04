#!/usr/bin/env node
/**
 * Stand-in for llama.cpp `llama-server` for tests and container-less end-to-end runs.
 *
 * Arguments (only the ones the supervisor sends are interpreted; others are ignored):
 *   -m <model>  -c <ctx>  --host <host>  --port <port>
 *
 * Behaviour:
 * - Exits 1 with a message on stderr when the model file does not exist.
 * - Prints `fake-llama-server pid=<pid> listening=<url>` on stdout once it is listening.
 * - GET /health: 503 `{"status":"loading model"}` until FAKE_LLAMA_WARMUP_MS have elapsed,
 *   then 200 `{"status":"ok"}`. After FAKE_LLAMA_HANG_AFTER_MS it never responds.
 * - GET /v1/models: one model entry named after the model file.
 * - POST /v1/chat/completions: canned reply `slm: <last user message>`, as a JSON body or,
 *   with `"stream": true`, as an SSE stream (one word per chunk, then `[DONE]`).
 * - FAKE_LLAMA_CRASH_AFTER_MS: exit(1) after that many milliseconds.
 *
 * Logs go to stderr only; stdout carries the startup line.
 */
import { existsSync, statSync } from "node:fs";
import { createServer } from "node:http";
import { basename } from "node:path";

/**
 * Parses `--flag value` and `-f value` pairs from argv.
 * @param {string[]} argv Arguments without the node binary and script path.
 * @returns {Map<string, string>} Flag name to value.
 */
function parseArgs(argv) {
  const flags = new Map();
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    const value = argv[i + 1];
    if (flag?.startsWith("-") && value !== undefined && !value.startsWith("-")) {
      flags.set(flag, value);
      i++;
    }
  }
  return flags;
}

/**
 * Reads a non-negative integer from an environment variable.
 * @param {string} name Environment variable name.
 * @returns {number | undefined} The value, or undefined when unset or not a number.
 */
function envMs(name) {
  const raw = process.env[name];
  if (raw === undefined || raw === "") {
    return undefined;
  }
  const value = Number(raw);
  return Number.isFinite(value) && value >= 0 ? value : undefined;
}

/**
 * Sends a JSON response.
 * @param {import("node:http").ServerResponse} res Response to write to.
 * @param {number} status HTTP status code.
 * @param {unknown} body Value to serialise.
 */
function sendJson(res, status, body) {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}

/**
 * Reads the request body as text.
 * @param {import("node:http").IncomingMessage} req Request to read.
 * @returns {Promise<string>} The body.
 */
function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = "";
    req.setEncoding("utf8");
    req.on("data", (chunk) => {
      data += chunk;
    });
    req.on("end", () => resolve(data));
    req.on("error", reject);
  });
}

/**
 * Returns the content of the last user message, or an empty string.
 * @param {{ role?: string, content?: unknown }[]} messages Chat messages.
 * @returns {string} Text of the last user message.
 */
function lastUserText(messages) {
  const user = [...messages].reverse().find((m) => m.role === "user");
  return typeof user?.content === "string" ? user.content : "";
}

/**
 * Writes an SSE stream of the reply, one word per chunk.
 * @param {import("node:http").ServerResponse} res Response to write to.
 * @param {string} model Model name echoed in each chunk.
 * @param {string} text Full reply text.
 */
function sendStream(res, model, text) {
  res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
  const id = `chatcmpl-${Date.now()}`;
  const words = text.split(" ");
  words.forEach((word, i) => {
    const delta = { content: i === 0 ? word : ` ${word}` };
    const chunk = { id, object: "chat.completion.chunk", model, choices: [{ index: 0, delta }] };
    res.write(`data: ${JSON.stringify(chunk)}\n\n`);
  });
  const done = {
    id,
    object: "chat.completion.chunk",
    model,
    choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
  };
  res.write(`data: ${JSON.stringify(done)}\n\ndata: [DONE]\n\n`);
  res.end();
}

/**
 * Entry point: validates the model, starts the HTTP server and applies the fault env vars.
 * @returns {void}
 */
function main() {
  const started = Date.now();
  const flags = parseArgs(process.argv.slice(2));
  const modelPath = flags.get("-m");
  const host = flags.get("--host") ?? "127.0.0.1";
  const port = Number(flags.get("--port") ?? 8081);
  const model = modelPath ? basename(modelPath) : "unknown";

  if (!modelPath || !existsSync(modelPath) || !statSync(modelPath).isFile()) {
    process.stderr.write(`fake-llama-server: error: model file not found: ${modelPath}\n`);
    process.exit(1);
  }

  const warmupMs = envMs("FAKE_LLAMA_WARMUP_MS") ?? 0;
  const hangAfterMs = envMs("FAKE_LLAMA_HANG_AFTER_MS");
  const crashAfterMs = envMs("FAKE_LLAMA_CRASH_AFTER_MS");
  const elapsed = () => Date.now() - started;
  const ready = () => elapsed() >= warmupMs;
  const hung = () => hangAfterMs !== undefined && elapsed() >= hangAfterMs;

  const server = createServer(async (req, res) => {
    try {
      await route(req, res);
    } catch (err) {
      process.stderr.write(`fake-llama-server: ${String(err)}\n`);
      if (!res.headersSent) {
        sendJson(res, 500, { error: "internal" });
      }
    }
  });

  /**
   * Dispatches one request.
   * @param {import("node:http").IncomingMessage} req Request.
   * @param {import("node:http").ServerResponse} res Response.
   */
  async function route(req, res) {
    const path = new URL(req.url ?? "/", "http://localhost").pathname;
    if (req.method === "GET" && path === "/health") {
      if (hung()) {
        return; // never respond: simulates a wedged server
      }
      if (!ready()) {
        return sendJson(res, 503, { error: { message: "Loading model", code: 503 } });
      }
      return sendJson(res, 200, { status: "ok" });
    }
    if (req.method === "GET" && path === "/v1/models") {
      return sendJson(res, 200, {
        object: "list",
        data: [{ id: model, object: "model", owned_by: "fake-llama-server" }],
      });
    }
    if (req.method === "POST" && path === "/v1/chat/completions") {
      return handleChat(req, res);
    }
    return sendJson(res, 404, { error: { message: "not found", code: 404 } });
  }

  /**
   * Answers a chat completion request.
   * @param {import("node:http").IncomingMessage} req Request.
   * @param {import("node:http").ServerResponse} res Response.
   */
  async function handleChat(req, res) {
    if (!ready()) {
      return sendJson(res, 503, { error: { message: "Loading model", code: 503 } });
    }
    const body = JSON.parse((await readBody(req)) || "{}");
    const text = `slm: ${lastUserText(body.messages ?? [])}`;
    if (body.stream === true) {
      return sendStream(res, model, text);
    }
    return sendJson(res, 200, {
      id: `chatcmpl-${Date.now()}`,
      object: "chat.completion",
      created: Math.floor(Date.now() / 1000),
      model,
      choices: [{ index: 0, message: { role: "assistant", content: text }, finish_reason: "stop" }],
      usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
    });
  }

  server.listen(port, host, () => {
    process.stdout.write(`fake-llama-server pid=${process.pid} listening=http://${host}:${port}\n`);
  });

  if (crashAfterMs !== undefined) {
    setTimeout(() => {
      process.stderr.write("fake-llama-server: simulated crash\n");
      process.exit(1);
    }, crashAfterMs);
  }
}

main();
