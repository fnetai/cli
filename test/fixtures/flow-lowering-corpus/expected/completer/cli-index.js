import "./arm-root.js";
import {
  divertStdoutToStderr,
  divertStdinToNull,
  writeStderrLineSync,
} from "./divert.js";
import argv, { parseCliEntry, InputError } from "../default/input.args.js";
import { formatFaultLines } from "../default/lines.js";
import validateInput, {
  schema as inputSchema,
} from "../default/validate_input.js";
import { default as Engine } from "../default/main.js";

import { default as Resource_0 } from "../default/tool_B_1_subworkflow.js";

import { default as Resource_1 } from "../default/tool_B_2_subworkflow.js";

import { default as Completer_0 } from "../default/tool_B_3_subworkflow.js";

import { default as Completer_1 } from "../default/tool_B_4_subworkflow.js";

import { AsyncLocalStorage } from "node:async_hooks";

import { redact, redactError } from "../default/secrets.js";

// Shared: crypto module (used by MCP and Webhook modes)
import crypto from "crypto";

import {
  McpServer,
  ResourceTemplate,
  UriTemplate,
  ProtocolError,
  ProtocolErrorCode,
  inputRequired,
  createMcpHandler,
  isLegacyRequest,
  WebStandardStreamableHTTPServerTransport,
  hostHeaderValidationResponse,
  originValidationResponse,
  localhostAllowedHostnames,
  localhostAllowedOrigins,
} from "@modelcontextprotocol/server";
import {
  mcpToolSchemas,
  mcpFlatValidator,
  mcpValidateFlatSchema,
} from "./mcp_validators.js";

import {
  serveStdio,
  StdioServerTransport,
} from "@modelcontextprotocol/server/stdio";
import { Transform, Writable } from "node:stream";

const parseArgs = async () => {
  try {
    return await parseCliEntry(process.argv.slice(2));
  } catch (err) {
    if (err instanceof InputError) {
      if (cliErrorFormat === "json") writeCliErrorJson(err);
      else console.error(err.message);
      process.exit(1);
    }
    throw err;
  }
};

const checkJsonDepth = (src, maxDepth = 127) => {
  if (typeof src !== "string") return null;
  let depth = 0;
  let inString = false;
  let i = 0;
  const n = src.length;
  while (i < n) {
    const ch = src.charCodeAt(i);
    if (inString) {
      if (ch === 92) {
        i += 2;
        continue;
      }
      if (ch === 34) inString = false;
      i += 1;
      continue;
    }
    if (ch === 34) {
      inString = true;
      i += 1;
      continue;
    }
    if (ch === 123 || ch === 91) {
      depth += 1;
      if (depth > maxDepth)
        return "Input JSON exceeds maximum nesting depth of 128";
      i += 1;
      continue;
    }
    if (ch === 125 || ch === 93) {
      if (depth > 0) depth -= 1;
      i += 1;
      continue;
    }
    i += 1;
  }
  return null;
};

const __BYTE_UNIT_SCALE = {
  "": 1,
  b: 1,
  kb: 1024,
  kib: 1024,
  mb: 1024 * 1024,
  mib: 1024 * 1024,
  gb: 1024 * 1024 * 1024,
  gib: 1024 * 1024 * 1024,
};

const parseByteSizeText = (raw) => {
  if (typeof raw === "number")
    return Number.isInteger(raw) && raw >= 1 && Number.isSafeInteger(raw)
      ? raw
      : null;
  if (typeof raw !== "string") return null;
  const match = /^\s*(\d+)\s*(b|kb|kib|mb|mib|gb|gib)?\s*$/i.exec(raw);
  if (!match) return null;
  const num = Number(match[1]);
  const scale = __BYTE_UNIT_SCALE[String(match[2] || "").toLowerCase()];
  if (!Number.isSafeInteger(num) || num < 1 || !scale) return null;
  const total = num * scale;
  return Number.isSafeInteger(total) && total >= 1 ? total : null;
};

const parseMaxBody = (args, configuredMaxBody, defaultBytes) => {
  const argv = process.argv.slice(2);
  let rawArg;
  let argFound = false;
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === "--") break;
    if (a === "--cli-max-body" || a === "--cli_max_body") {
      if (i + 1 >= argv.length || argv[i + 1].startsWith("--")) {
        console.error(`${a}: needs a value`);
        process.exit(1);
      }
      rawArg = argv[++i];
      argFound = true;
    } else if (
      a.startsWith("--cli-max-body=") ||
      a.startsWith("--cli_max_body=")
    ) {
      rawArg = a.slice(a.indexOf("=") + 1);
      argFound = true;
    }
  }
  if (argFound) {
    const parsed = parseByteSizeText(rawArg);
    if (parsed === null) {
      console.error("--cli-max-body: must be a byte size like 1mb");
      process.exit(1);
    }
    return parsed;
  }
  if (configuredMaxBody !== null && configuredMaxBody !== undefined) {
    const parsed = parseByteSizeText(configuredMaxBody);
    if (parsed === null) {
      console.error(
        `Error: Invalid value for cli.max_body: ${configuredMaxBody}`,
      );
      process.exit(1);
    }
    return parsed;
  }
  return defaultBytes;
};

const parseStrictContentLength = (headerVal) => {
  if (typeof headerVal !== "string") return null;
  const trimmed = headerVal.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const n = Number(trimmed);
  return Number.isSafeInteger(n) ? n : null;
};

const maxBodyMessage = (maxBody) =>
  `Payload Too Large: Request body must not exceed ${maxBody} bytes`;

const sendNode413 = (req, res, maxBody, allowHeaders, rawPayload) => {
  const payload =
    rawPayload ?? JSON.stringify({ error: maxBodyMessage(maxBody) });
  if (!res.headersSent) {
    const headers = {
      "Content-Type": "application/json",
      Connection: "close",
      "Content-Length": String(Buffer.byteLength(payload)),
    };
    if (allowHeaders !== null) {
      headers["Access-Control-Allow-Origin"] = "*";
      headers["Access-Control-Allow-Methods"] = "POST, OPTIONS";
      headers["Access-Control-Allow-Headers"] = allowHeaders || "Content-Type";
    }
    res.writeHead(413, headers);
  }
  res.write(payload);
  let done = false;
  const finish = () => {
    if (done) return;
    done = true;
    clearTimeout(drainTimer);
    try {
      res.end();
    } catch {}
  };
  const drainTimer = setTimeout(finish, 2000);
  drainTimer.unref?.();
  req.on("data", () => {});
  req.once("end", finish);
  req.once("close", finish);
  req.once("error", finish);
  req.resume();
};

const readNodeBodyLimited = (req, res, maxBody, allowHeaders) =>
  new Promise((resolve) => {
    const contentLen = parseStrictContentLength(req.headers["content-length"]);
    if (contentLen !== null && contentLen > maxBody) {
      sendNode413(req, res, maxBody, allowHeaders);
      resolve({ tooLarge: true });
      return;
    }
    const chunks = [];
    let totalBytes = 0;
    let settled = false;
    req.on("data", (chunk) => {
      if (settled) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      totalBytes += buf.length;
      if (totalBytes > maxBody) {
        settled = true;
        chunks.length = 0;
        sendNode413(req, res, maxBody, allowHeaders);
        resolve({ tooLarge: true });
        return;
      }
      chunks.push(buf);
    });
    req.on("end", () => {
      if (settled) return;
      settled = true;
      resolve({ tooLarge: false, buffer: Buffer.concat(chunks) });
    });
    req.on("error", (error) => {
      if (settled) return;
      settled = true;
      chunks.length = 0;
      resolve({ tooLarge: false, error });
    });
  });

const drainWebReader = async (reader) => {
  let cancelled = false;
  const timer = setTimeout(() => {
    cancelled = true;
    reader.cancel().catch(() => {});
  }, 2000);
  timer.unref?.();
  try {
    while (!cancelled) {
      const { done } = await reader.read();
      if (done) break;
    }
  } catch {
  } finally {
    clearTimeout(timer);
  }
};

const readWebBodyLimited = async (request, maxBody) => {
  const contentLen = parseStrictContentLength(
    request.headers.get("content-length"),
  );
  if (contentLen !== null && contentLen > maxBody) {
    if (request.body) await drainWebReader(request.body.getReader());
    return { tooLarge: true };
  }
  if (!request.body) return { tooLarge: false, text: "" };
  const reader = request.body.getReader();
  const chunks = [];
  let totalBytes = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      totalBytes += value.byteLength;
      if (totalBytes > maxBody) {
        chunks.length = 0;
        await drainWebReader(reader);
        return { tooLarge: true };
      }
      chunks.push(value);
    }
  } catch (error) {
    chunks.length = 0;
    return { tooLarge: false, error };
  }
  const combined = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { tooLarge: false, text: new TextDecoder().decode(combined) };
};

const web413JsonRpcResponse = (maxBody) =>
  Response.json(
    {
      jsonrpc: "2.0",
      id: null,
      error: { code: -32000, message: maxBodyMessage(maxBody) },
    },
    { status: 413, headers: { Connection: "close" } },
  );

const web413JsonResponse = (maxBody) =>
  Response.json(
    { error: maxBodyMessage(maxBody) },
    { status: 413, headers: { Connection: "close" } },
  );

const errorFactsOf = (error) => {
  if (error === null || typeof error !== "object") return undefined;
  // Read where a failure is answered: an error that cannot be read says nothing of itself.
  try {
    const facts = {};
    if (typeof error.name === "string" && error.name && error.name !== "Error")
      facts.name = error.name;
    if (
      typeof error.code === "string" ||
      (typeof error.code === "number" && Number.isFinite(error.code))
    )
      facts.code = error.code;
    if (typeof error.status === "number" && Number.isFinite(error.status))
      facts.status = error.status;
    return Object.keys(facts).length > 0 ? facts : undefined;
  } catch {
    return undefined;
  }
};

const resolveCliErrorFormat = (argv, defaultFormat) => {
  let raw;
  let found = false;
  let missingFlag;
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === "--") break;
    if (a === "--cli-error-format" || a === "--cli_error_format") {
      if (i + 1 >= argv.length || argv[i + 1].startsWith("--")) {
        found = true;
        missingFlag = a;
        raw = undefined;
      } else {
        found = true;
        missingFlag = undefined;
        raw = argv[++i];
      }
    } else if (
      a.startsWith("--cli-error-format=") ||
      a.startsWith("--cli_error_format=")
    ) {
      found = true;
      missingFlag = undefined;
      raw = a.slice(a.indexOf("=") + 1);
    }
  }
  if (!found) return defaultFormat === "json" ? "json" : "text";
  if (missingFlag) {
    console.error(`${missingFlag}: needs a value`);
    process.exit(1);
  }
  if (raw === "text" || raw === "json") return raw;
  console.error(
    `Error: Invalid value for --cli-error-format: ${raw} (expected text or json)`,
  );
  process.exit(1);
};

const redactErrorFacts = (err) => {
  let safeErr = err;
  const redactFn = globalThis[Symbol.for("fnet.secrets.redact")];
  if (typeof redactFn === "function") {
    safeErr = redactFn(safeErr);
  }
  let message =
    safeErr !== null &&
    typeof safeErr === "object" &&
    typeof safeErr.message === "string"
      ? safeErr.message
      : String(safeErr);
  let facts = errorFactsOf(safeErr);
  if (typeof redactFn === "function") {
    message = String(redactFn(String(message)));
    if (facts) {
      const next = {};
      if (typeof facts.name === "string") {
        const rn = String(redactFn(facts.name));
        if (rn && rn !== "Error") next.name = rn;
      }
      if (typeof facts.code === "string") {
        next.code = String(redactFn(facts.code));
      } else if (facts.code !== undefined) {
        next.code = facts.code;
      }
      if (facts.status !== undefined) {
        next.status = facts.status;
      }
      facts = Object.keys(next).length > 0 ? next : undefined;
    }
  }
  return { message: String(message), facts };
};

const buildErrorEnvelope = (message, facts) => ({
  error: {
    message: String(message),
    ...(facts || {}),
  },
});

const ERR_FEATURE_REMOVED_HINT =
  "This program was compiled with trim. Turn it off with features.cli.trim: false (or fbin compile --no-trim).";

const formatCliErrorJson = (err, { trimHint = false } = {}) => {
  const { message, facts } = redactErrorFacts(err);
  let finalMessage = message;
  if (
    trimHint &&
    (err?.code === "ERR_FEATURE_REMOVED" ||
      String(err?.message || "").includes("ERR_FEATURE_REMOVED"))
  ) {
    finalMessage = finalMessage
      ? `${finalMessage} (${ERR_FEATURE_REMOVED_HINT})`
      : ERR_FEATURE_REMOVED_HINT;
  }
  return JSON.stringify(buildErrorEnvelope(finalMessage, facts));
};

const writeCliErrorJson = (err, opts) => {
  writeStderrLineSync(formatCliErrorJson(err, opts));
};

const installCrashHandlers = (formatError) => {
  let crashHandled = false;
  const arm = (kind) => {
    const ours = (err) => {
      // What ends the programs of the run (`@fnet/end-tree`) listens too; it is not the user's.
      const ending = globalThis[Symbol.for("@fnet/ending")]?.listeners;
      const others = process.listeners(kind).filter((one) => one !== ours);
      if (others.some((one) => !ending?.has(one))) return;
      if (crashHandled) return;
      crashHandled = true;
      const text = formatError(err);
      writeStderrLineSync(text);
      if (others.length === 0) {
        process.exit(1);
      }
      // Hand off to `@fnet/end-tree` so running programs get their TERM and grace period before exit 1,
      // silencing its own report so the formatted text is written exactly once even with multiple copies.
      const origError = console.error;
      ending.add(ours);
      console.error = () => {};
      try {
        for (const one of others) one(text);
      } finally {
        console.error = origError;
        ending.delete(ours);
      }
    };
    process.prependListener(kind, ours);
  };
  arm("uncaughtException");
  arm("unhandledRejection");
};

const installJsonCrashHandlers = () => {
  installCrashHandlers((err) => formatCliErrorJson(err, { trimHint: true }));
};

const formatValidationErrors = (errors, { mode = "pipeline", value } = {}) =>
  formatFaultLines(errors, { mode, value }).join("\n");

const cliErrorFormat = resolveCliErrorFormat(process.argv.slice(2), "text");

const run = async () => {
  const args = await parseArgs();
  const cliMode = args["cli-mode"] || args.cli_mode || "default";
  if (
    cliErrorFormat === "json" &&
    (cliMode === "default" || cliMode === "pipeline")
  ) {
    installJsonCrashHandlers();
  }

  const cliInteractive =
    cliMode === "default" ||
    (cliMode !== "pipeline" &&
      cliMode !== "call" &&
      !(
        cliMode === "mcp" &&
        (args["mcp-transport"] || args.mcp_transport || "stdio") === "stdio"
      ) &&
      Boolean(process.stdin?.isTTY));

  if (cliMode === "default") {
    // Default mode code
    const _defaultInput =
      cliErrorFormat === "json"
        ? await argv({
            skipValidate: true,
            throwOnError: true,
            throwOnJsonError: true,
          })
        : await argv();

    const engine = new Engine();
    const result = await engine.run(_defaultInput);

    if (typeof result !== "undefined") {
      const stdout_format = args["stdout-format"] || args.stdout_format || null;

      if (stdout_format === "json")
        console.log(JSON.stringify(result, null, 2));
      else console.log(result);
    }
    return;
  }

  if (cliMode === "call") {
    const protocolStdout = divertStdoutToStderr();
    let resultWritten = false;

    const redactCallError = redactErrorFacts;

    const writeAndExit = async (payload, exitCode) => {
      const raw = JSON.stringify(payload);
      const line = `${raw === undefined ? "null" : raw}\n`;
      resultWritten = true;
      try {
        await protocolStdout.writeProtocol(line);
      } catch (writeErr) {
        try {
          process.stderr.write(
            `Failed to write call/1 output: ${writeErr?.message ?? writeErr}\n`,
          );
        } catch {}
        process.exit(2);
      }
      process.exit(exitCode);
    };

    const failEnvelope = (message, facts) =>
      writeAndExit(buildErrorEnvelope(message, facts), 1);

    const handleUncaught = (err) => {
      if (resultWritten) return;
      resultWritten = true;
      const { message, facts } = redactCallError(err);
      if (
        err?.code === "ERR_FEATURE_REMOVED" ||
        String(err?.message || "").includes("ERR_FEATURE_REMOVED")
      ) {
        try {
          process.stderr.write(
            "This program was compiled with trim. Turn it off with features.cli.trim: false (or fbin compile --no-trim).\n",
          );
        } catch {}
      }
      const line = `${JSON.stringify(buildErrorEnvelope(message, facts))}\n`;
      try {
        protocolStdout.writeProtocolSync(line);
      } catch (writeErr) {
        try {
          process.stderr.write(
            `Failed to write call/1 output: ${writeErr?.message ?? writeErr}\n`,
          );
        } catch {}
        process.exit(2);
      }
      process.exit(1);
    };
    process.once("uncaughtException", handleUncaught);
    process.once("unhandledRejection", handleUncaught);

    const parseHex4 = (src, pos) => {
      if (pos + 4 > src.length) return -1;
      let val = 0;
      for (let k = 0; k < 4; k += 1) {
        const c = src.charCodeAt(pos + k);
        let d;
        if (c >= 48 && c <= 57) d = c - 48;
        else if (c >= 65 && c <= 70) d = c - 55;
        else if (c >= 97 && c <= 102) d = c - 87;
        else return -1;
        val = (val << 4) | d;
      }
      return val;
    };

    const validateCallJsonInput = (src, maxDepth) => {
      let depth = 0;
      let inString = false;
      let i = 0;
      const n = src.length;
      while (i < n) {
        const ch = src.charCodeAt(i);
        if (inString) {
          if (ch === 92) {
            // Escape sequence
            if (i + 1 < n && src.charCodeAt(i + 1) === 117) {
              const code = parseHex4(src, i + 2);
              if (code >= 0xd800 && code <= 0xdbff) {
                // High surrogate must be paired with \uDC00..\uDFFF
                if (
                  i + 7 < n &&
                  src.charCodeAt(i + 6) === 92 &&
                  src.charCodeAt(i + 7) === 117
                ) {
                  const low = parseHex4(src, i + 8);
                  if (low >= 0xdc00 && low <= 0xdfff) {
                    i += 12;
                    continue;
                  }
                }
                return "Input JSON contains an unpaired surrogate";
              }
              if (code >= 0xdc00 && code <= 0xdfff) {
                return "Input JSON contains an unpaired surrogate";
              }
              if (code >= 0) {
                i += 6;
                continue;
              }
            }
            i += 2;
            continue;
          }
          if (ch === 34) inString = false;
          i += 1;
          continue;
        }

        if (ch === 34) {
          inString = true;
          i += 1;
          continue;
        }
        if (ch === 123 || ch === 91) {
          depth += 1;
          if (depth > maxDepth)
            return "Input JSON exceeds maximum nesting depth of 128";
          i += 1;
          continue;
        }
        if (ch === 125 || ch === 93) {
          if (depth > 0) depth -= 1;
          i += 1;
          continue;
        }
        if (ch === 45 || (ch >= 48 && ch <= 57)) {
          const start = i;
          let hasDotOrExp = false;
          if (ch === 45) i += 1;
          while (i < n) {
            const c = src.charCodeAt(i);
            if (c >= 48 && c <= 57) {
              i += 1;
            } else if (c === 46 || c === 101 || c === 69) {
              hasDotOrExp = true;
              i += 1;
              if ((c === 101 || c === 69) && i < n) {
                const s = src.charCodeAt(i);
                if (s === 43 || s === 45) i += 1;
              }
            } else {
              break;
            }
          }
          const token = src.slice(start, i);
          if (!hasDotOrExp) {
            const digits =
              token.charCodeAt(0) === 45 ? token.length - 1 : token.length;
            if (digits > 4300)
              return "Input JSON integer exceeds maximum of 4300 digits";
          }
          if (!Number.isFinite(Number(token))) {
            return "Input JSON number is out of range";
          }
          continue;
        }
        i += 1;
      }
      return null;
    };

    let rawBytes;
    try {
      const chunks = [];
      for await (const chunk of process.stdin) {
        chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
      }
      rawBytes = Buffer.concat(chunks);
    } catch (err) {
      await failEnvelope(`Failed to read stdin: ${err?.message ?? err}`, {
        name: "InputError",
      });
      return;
    }

    if (
      rawBytes.length >= 3 &&
      rawBytes[0] === 0xef &&
      rawBytes[1] === 0xbb &&
      rawBytes[2] === 0xbf
    ) {
      await failEnvelope("Input JSON must not start with a UTF-8 BOM", {
        name: "InputError",
      });
      return;
    }

    let inputText;
    try {
      inputText = new TextDecoder("utf-8", { fatal: true }).decode(rawBytes);
    } catch {
      await failEnvelope("Input is not valid UTF-8", { name: "InputError" });
      return;
    }

    if (!inputText.trim()) {
      await failEnvelope("Input JSON is empty", { name: "InputError" });
      return;
    }

    const scanErr = validateCallJsonInput(inputText, 127);
    if (scanErr) {
      await failEnvelope(scanErr, { name: "InputError" });
      return;
    }

    let parsed;
    try {
      parsed = JSON.parse(inputText);
    } catch (err) {
      await failEnvelope(`Invalid JSON input: ${err?.message ?? err}`, {
        name: "InputError",
      });
      return;
    }

    if (
      parsed === null ||
      typeof parsed !== "object" ||
      Array.isArray(parsed)
    ) {
      await failEnvelope("Input JSON must be an object", {
        name: "InputError",
      });
      return;
    }

    try {
      const engine = new Engine(
        cliInteractive ? undefined : { interactive: false },
      );
      const result = await engine.run(parsed);

      await writeAndExit(result, 0);
    } catch (err) {
      if (
        err?.code === "ERR_FEATURE_REMOVED" ||
        String(err?.message || "").includes("ERR_FEATURE_REMOVED")
      ) {
        try {
          process.stderr.write(
            "This program was compiled with trim. Turn it off with features.cli.trim: false (or fbin compile --no-trim).\n",
          );
        } catch {}
      }
      const { message, facts } = redactCallError(err);
      await failEnvelope(message, facts);
    }
    return;
  }

  if (cliMode === "mcp") {
    function readMcpStateKey() {
      const raw = process.env.FNET_MCP_STATE_KEY;
      if (raw === undefined) {
        return crypto.randomBytes(32);
      }
      if (process.platform === "win32") {
        for (const k of Object.keys(process.env)) {
          if (k.toLowerCase() === "fnet_mcp_state_key") delete process.env[k];
        }
      } else {
        delete process.env.FNET_MCP_STATE_KEY;
      }
      if (typeof raw !== "string" || Buffer.byteLength(raw, "utf8") < 32) {
        throw new Error(
          "FNET_MCP_STATE_KEY must be at least 32 bytes (UTF-8); refusing to start MCP server.",
        );
      }
      const EVER = Symbol.for("fnet.secrets.read");
      const everRead =
        globalThis[EVER] instanceof Map
          ? globalThis[EVER]
          : (globalThis[EVER] = new Map());
      everRead.set(raw, "FNET_MCP_STATE_KEY");
      return Buffer.from(raw, "utf8");
    }
    let mcpStateKey;
    try {
      mcpStateKey = readMcpStateKey();
    } catch (error) {
      console.error(error?.message ?? error);
      process.exit(1);
    }

    // What a run gives the client: the JSON of the value, and with an output schema the value
    // as structured content too. A failure is a result marked as an error, with its message.
    const answerOf = (result, structured, name) => {
      if (
        structured &&
        (result === null || typeof result !== "object" || Array.isArray(result))
      ) {
        return {
          content: [
            {
              type: "text",
              text: `Error: the flow of ${name} returned ${JSON.stringify(result ?? null)}, and its output is an object`,
            },
          ],
          isError: true,
        };
      }
      return {
        content: [{ type: "text", text: JSON.stringify(result ?? null) }],
        ...(structured ? { structuredContent: result } : {}),
      };
    };
    // The text is the message, as it always was; what else the error says of itself (its name, its
    // code, its status) goes beside it in _meta, for a client that acts on which failure it was.

    const errorFactsOf = (error) => {
      if (error === null || typeof error !== "object") return undefined;
      // Read where a failure is answered: an error that cannot be read says nothing of itself.
      try {
        const facts = {};
        if (
          typeof error.name === "string" &&
          error.name &&
          error.name !== "Error"
        )
          facts.name = error.name;
        if (
          typeof error.code === "string" ||
          (typeof error.code === "number" && Number.isFinite(error.code))
        )
          facts.code = error.code;
        if (typeof error.status === "number" && Number.isFinite(error.status))
          facts.status = error.status;
        return Object.keys(facts).length > 0 ? facts : undefined;
      } catch {
        return undefined;
      }
    };

    const failureOf = (error) => {
      const safe = redactError(error);
      return {
        content: [{ type: "text", text: `Error: ${safe?.message ?? safe}` }],
        isError: true,
        ...(errorFactsOf(safe)
          ? { _meta: { "ai.flownet/error": errorFactsOf(safe) } }
          : {}),
      };
    };

    function createMcpRequestStateCodec(keyBytes) {
      const REQUEST_STATE_PREFIX = "fn1";
      const REQUEST_STATE_DOMAIN = Buffer.from(
        "flownet/mcp/request-state/v1\0",
        "utf8",
      );
      const REQUEST_STATE_B64URL = /^[A-Za-z0-9_-]+$/;
      const INVALID_REQUEST_STATE_MSG =
        "Invalid or expired requestState; send the request again without requestState.";

      const canonicalJson = (value) => {
        if (Array.isArray(value)) {
          return value.map((item) =>
            item === undefined ? null : canonicalJson(item),
          );
        }
        if (value !== null && typeof value === "object") {
          const out = Object.create(null);
          for (const key of Object.keys(value).sort()) {
            const entry = value[key];
            if (entry === undefined) continue;
            Object.defineProperty(out, key, {
              value: canonicalJson(entry),
              enumerable: true,
              configurable: true,
              writable: true,
            });
          }
          return out;
        }
        return value;
      };

      const lenPrefix = (buf) => {
        const header = Buffer.allocUnsafe(4);
        header.writeUInt32BE(buf.length, 0);
        return Buffer.concat([header, buf]);
      };

      const associatedDataOf = (method, target, args) => {
        const canonical = JSON.stringify(canonicalJson(args ?? {}));
        const argsHash = crypto
          .createHash("sha256")
          .update(canonical, "utf8")
          .digest();
        return Buffer.concat([
          Buffer.from(String(method), "utf8"),
          Buffer.from([0]),
          Buffer.from(String(target), "utf8"),
          Buffer.from([0]),
          argsHash,
        ]);
      };

      const computeMac = (ad, payloadB64) =>
        crypto
          .createHmac("sha256", keyBytes)
          .update(REQUEST_STATE_DOMAIN)
          .update(lenPrefix(ad))
          .update(lenPrefix(Buffer.from(payloadB64, "ascii")))
          .digest();

      const fail = () => {
        throw new ProtocolError(
          ProtocolErrorCode.InvalidParams,
          INVALID_REQUEST_STATE_MSG,
        );
      };

      return {
        seal(method, target, args, payload) {
          const payloadB64 = Buffer.from(
            JSON.stringify(payload),
            "utf8",
          ).toString("base64url");
          const ad = associatedDataOf(method, target, args);
          const macB64 = computeMac(ad, payloadB64).toString("base64url");
          return `${REQUEST_STATE_PREFIX}.${payloadB64}.${macB64}`;
        },
        open(method, target, args, token) {
          if (typeof token !== "string" || !token) fail();
          const parts = token.split(".");
          if (parts.length !== 3) fail();
          const [prefix, payloadB64, macB64] = parts;
          if (prefix !== REQUEST_STATE_PREFIX || !payloadB64 || !macB64) fail();
          if (
            !REQUEST_STATE_B64URL.test(payloadB64) ||
            !REQUEST_STATE_B64URL.test(macB64)
          )
            fail();
          const providedMac = Buffer.from(macB64, "base64url");
          const expectedMac = computeMac(
            associatedDataOf(method, target, args),
            payloadB64,
          );
          if (
            providedMac.length !== expectedMac.length ||
            !crypto.timingSafeEqual(providedMac, expectedMac)
          )
            fail();
          try {
            const parsed = JSON.parse(
              Buffer.from(payloadB64, "base64url").toString("utf8"),
            );
            if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
              fail();
            return parsed;
          } catch {
            fail();
          }
        },
      };
    }

    function installMcpToolStateGuard(server, codec, rawArgsBySignal) {
      const rawSetHandler = server.server.setRequestHandler.bind(server.server);
      server.server.setRequestHandler = (method, handler) =>
        rawSetHandler(
          method,
          method === "tools/call"
            ? async (request, ctx) => {
                const rawArgs = request?.params?.arguments ?? {};
                const rawState = ctx?.mcpReq?.requestState?.();
                if (rawState !== undefined) {
                  codec.open(
                    "tools/call",
                    request?.params?.name ?? "",
                    rawArgs,
                    rawState,
                  );
                }
                const sig = ctx?.mcpReq?.signal;
                if (sig) rawArgsBySignal.set(sig, rawArgs);
                try {
                  return await handler(request, ctx);
                } finally {
                  if (sig) rawArgsBySignal.delete(sig);
                }
              }
            : handler,
        );
    }
    const mcpStateCodec = createMcpRequestStateCodec(mcpStateKey);
    const mcpToolRawArgs = new WeakMap();

    // QUESTIONS. A flow that runs as a tool asks its prompt: steps through the client, with
    // the elicitation of MCP: a form of flat fields. The tool answers that it needs input
    // (input_required); the client asks its person (or answers itself) and calls again with the
    // answer, and the flow runs again from the start with the answers it has, until it asks no
    // more. A 2025 client gets the same questions as elicitation/create requests (the SDK does
    // it). The answers of the earlier rounds travel in requestState.

    const questionError = (message, code) =>
      Object.assign(new Error(message), { code });
    const fnetAskerStorage =
      globalThis[Symbol.for("fnet.asker")] ||
      (globalThis[Symbol.for("fnet.asker")] = new AsyncLocalStorage());
    const runWithAsker = (ask, fn) =>
      fnetAskerStorage.run(
        {
          version: 1,
          ask: (question, options) => ask(question, undefined, options),
        },
        fn,
      );

    const HIDDEN_DEFAULT_HINT = "Leave empty to keep the default.";

    const redactTextOf = (redact, value) =>
      typeof redact === "function" && typeof value === "string"
        ? redact(value)
        : value;

    const holdsSecret = (redact, value) => {
      if (typeof redact !== "function" || value === undefined || value === null)
        return false;
      if (typeof value === "string") return redact(value) !== value;
      if (typeof value === "number") {
        const text = String(value);
        return redact(text) !== text;
      }
      if (Array.isArray(value))
        return value.some((item) => holdsSecret(redact, item));
      return false;
    };

    const choiceCollisionError = (stepPath, fieldName) =>
      questionError(
        stepPath
          ? `Step ${stepPath}, field "${fieldName}" has choices that become identical after secret redaction and cannot be asked.`
          : `Field "${fieldName}" has choices that become identical after secret redaction and cannot be asked.`,
        "PROMPT_NOT_ASKED",
      );

    const redactChoices = (redact, rawNames, stepPath, fieldName) => {
      const redactedNames = rawNames.map((name) => redactTextOf(redact, name));
      for (let i = 0; i < redactedNames.length; i++) {
        for (let j = i + 1; j < redactedNames.length; j++) {
          if (
            redactedNames[i] === redactedNames[j] &&
            rawNames[i] !== rawNames[j]
          ) {
            throw choiceCollisionError(stepPath, fieldName);
          }
        }
      }
      return {
        redactedNames,
        restore: (value) => {
          const idx = redactedNames.indexOf(value);
          return idx !== -1 ? rawNames[idx] : value;
        },
      };
    };

    const redactFormParts = (redact, parts, stepPath, fieldName) => {
      const rawNames = parts.map((part) => String(part.name));
      const redactedNames = rawNames.map((name) => redactTextOf(redact, name));
      for (let i = 0; i < redactedNames.length; i++) {
        for (let j = i + 1; j < redactedNames.length; j++) {
          if (
            redactedNames[i] === redactedNames[j] &&
            rawNames[i] !== rawNames[j]
          ) {
            throw choiceCollisionError(stepPath, fieldName);
          }
        }
      }
      return parts.map((part, idx) => ({
        part,
        wireKey: `${fieldName}.${redactedNames[idx]}`,
        wireTitle: redactTextOf(redact, part.message ?? part.name),
        hiddenDefault:
          part.initial !== undefined &&
          holdsSecret(redact, String(part.initial)),
      }));
    };

    // If an enum choice was answered before the secret was read in this process, the stored
    // reply still holds the raw value while the replayed schema holds its redacted label.
    // Normalize only enum-constrained fields (never free text) before the fit check.
    const normalizeEnumReply = (schema, content, redact) => {
      if (typeof redact !== "function" || !schema?.properties || !content)
        return content;
      let out = content;
      const set = (key, val) => {
        if (out === content) out = { ...content };
        out[key] = val;
      };
      for (const [key, field] of Object.entries(schema.properties)) {
        const val = content[key];
        if (field?.type === "string" && Array.isArray(field.enum)) {
          if (typeof val === "string" && !field.enum.includes(val)) {
            const redacted = redact(val);
            if (field.enum.includes(redacted)) set(key, redacted);
          }
        } else if (
          field?.type === "array" &&
          Array.isArray(field.items?.enum) &&
          Array.isArray(val)
        ) {
          let changed = false;
          const mapped = val.map((item) => {
            if (typeof item === "string" && !field.items.enum.includes(item)) {
              const redacted = redact(item);
              if (field.items.enum.includes(redacted)) {
                changed = true;
                return redacted;
              }
            }
            return item;
          });
          if (changed) set(key, mapped);
        }
      }
      return out;
    };

    // The questions of a prompt: step, named as @fnet/prompt names them: a question alone is
    // input when it has no name, the questions of a list input_0, input_1 ...
    const questionsOf = (question) =>
      Array.isArray(question)
        ? question.map((one, index) => ({
            type: "input",
            ...(typeof one === "string" ? { message: one } : one || {}),
            name:
              (one && typeof one === "object" && one.name) || `input_${index}`,
          }))
        : [
            {
              type: "input",
              ...(typeof question === "string"
                ? { message: question }
                : question || {}),
              name:
                (question && typeof question === "object" && question.name) ||
                "input",
            },
          ];

    // A function of a question (skip, initial, choices, validate, result) is called as enquirer
    // calls it: `this` holds the answers given before it in the same step.
    const promptThis = (one, answers) => ({
      name: one.name,
      options: one,
      answers,
      enquirer: { answers },
      state: { answers },
    });
    const valueOfKey = (one, key, answers) =>
      typeof one[key] === "function"
        ? one[key].call(promptThis(one, answers), promptThis(one, answers))
        : one[key];
    const choiceName = (choice) =>
      typeof choice === "string"
        ? choice
        : String(choice?.name ?? choice?.value ?? choice?.message);

    // One question as fields of a form: what it asks, and how the content becomes its answer.
    // `asker` says who asks, in the words of a question that cannot be asked.
    const EMPTY_OK_TYPES = ["input", "text", "list", "multiselect"];
    const fieldsOf = (one, answers, asker, redact, stepPath, omit = false) => {
      const type = one.type || "input";
      const rawText = typeof one.message === "string" ? one.message : one.name;
      const text = redactTextOf(redact, rawText);
      const rawTitle =
        typeof one.title === "string" && one.title.trim() !== ""
          ? one.title
          : rawText;
      const title = redactTextOf(redact, rawTitle);
      const rawDesc =
        typeof one.description === "string" && one.description.trim() !== ""
          ? one.description
          : undefined;
      if (["password", "invisible", "basicauth"].includes(type)) {
        throw questionError(
          `The question "${text}" asks for a secret (${type}); ${asker.secret}`,
          "PROMPT_NOT_ASKED",
        );
      }
      const choices = Array.isArray(valueOfKey(one, "choices", answers))
        ? valueOfKey(one, "choices", answers)
        : [];
      const names = choices.map(choiceName);
      const { redactedNames, restore } = [
        "select",
        "autocomplete",
        "multiselect",
      ].includes(type)
        ? redactChoices(redact, names, stepPath, one.name)
        : { redactedNames: names, restore: (v) => v };
      let initial = valueOfKey(one, "initial", answers);
      // A number as the initial of a choice is its index, as in enquirer.
      if (
        ["select", "autocomplete"].includes(type) &&
        typeof initial === "number"
      )
        initial = names[initial];
      if (type === "multiselect" && initial !== undefined)
        initial = (Array.isArray(initial) ? initial : [initial]).map((item) =>
          typeof item === "number" ? names[item] : choiceName(item),
        );
      if (
        ["input", "text", "list"].includes(type) &&
        initial !== undefined &&
        typeof initial !== "string"
      )
        initial = Array.isArray(initial) ? initial.join(", ") : String(initial);
      const hiddenDefault =
        initial !== undefined && holdsSecret(redact, initial);
      const descParts = [
        rawDesc !== undefined ? redactTextOf(redact, rawDesc) : null,
        hiddenDefault ? HIDDEN_DEFAULT_HINT : null,
      ].filter(Boolean);
      const field = (schema) => ({
        title,
        ...(descParts.length ? { description: descParts.join("\n") } : {}),
        ...schema,
        ...(initial !== undefined && !hiddenDefault
          ? { default: initial }
          : {}),
      });

      if (type === "form") {
        // Several fields of one answer: one field of the form each, given back as one object.
        const parts = choices.map((choice) =>
          typeof choice === "string" ? { name: choice } : choice,
        );
        const wireParts = redactFormParts(redact, parts, stepPath, one.name);
        return {
          label: title,
          properties: Object.fromEntries(
            wireParts.map(
              ({ part, wireKey, wireTitle, hiddenDefault: partHidden }) => [
                wireKey,
                {
                  type: "string",
                  title: wireTitle,
                  ...(partHidden ? { description: HIDDEN_DEFAULT_HINT } : {}),
                  ...(part.initial !== undefined && !partHidden
                    ? { default: String(part.initial) }
                    : {}),
                },
              ],
            ),
          ),
          required: wireParts
            .filter(
              ({ part }) =>
                part.initial === undefined &&
                one.required !== false &&
                part.required !== false,
            )
            .map(({ wireKey }) => wireKey),
          isOmitted: (content) =>
            omit &&
            one.required === false &&
            wireParts.every(
              ({ part, wireKey }) =>
                part.initial === undefined && content[wireKey] === undefined,
            ),
          valueOf: (content) =>
            Object.fromEntries(
              wireParts.map(({ part, wireKey, hiddenDefault: partHidden }) => {
                const given = content[wireKey];
                const useInit =
                  given === undefined || (partHidden && given === "");
                return [
                  part.name,
                  useInit
                    ? part.initial !== undefined
                      ? String(part.initial)
                      : ""
                    : given,
                ];
              }),
            ),
        };
      }
      let schema;
      if (["input", "text", "list"].includes(type)) schema = { type: "string" };
      else if (["numeral", "number"].includes(type))
        schema = {
          type: one.float === false ? "integer" : "number",
          ...(one.min !== undefined ? { minimum: one.min } : {}),
          ...(one.max !== undefined ? { maximum: one.max } : {}),
        };
      else if (["confirm", "toggle"].includes(type))
        schema = { type: "boolean" };
      else if (["select", "autocomplete"].includes(type))
        schema = { type: "string", enum: redactedNames };
      else if (type === "multiselect")
        schema = {
          type: "array",
          items: { type: "string", enum: redactedNames },
        };
      else
        throw questionError(
          `The question "${text}" is a ${type}, ${asker.flat} (input, numeral, confirm, toggle, select, autocomplete, multiselect, list, form).`,
          "PROMPT_NOT_ASKED",
        );
      const canOmit =
        initial === undefined &&
        one.required === false &&
        (omit || EMPTY_OK_TYPES.includes(type));
      return {
        label: title,
        properties: { [one.name]: field(schema) },
        required: initial === undefined && !canOmit ? [one.name] : [],
        isOmitted: (content) =>
          omit &&
          initial === undefined &&
          one.required === false &&
          content[one.name] === undefined,
        valueOf: (content) => {
          const given = content[one.name];
          const useInit =
            given === undefined ||
            (hiddenDefault &&
              ((["input", "text", "list"].includes(type) && given === "") ||
                (type === "multiselect" &&
                  Array.isArray(given) &&
                  given.length === 0)));
          const value = useInit
            ? initial !== undefined
              ? initial
              : ["input", "text"].includes(type)
                ? ""
                : type === "multiselect"
                  ? []
                  : initial
            : ["select", "autocomplete"].includes(type)
              ? restore(given)
              : type === "multiselect" && Array.isArray(given)
                ? given.map(restore)
                : given;
          return type === "list"
            ? String(value ?? "")
                .split(",")
                .map((item) => item.trim())
                .filter(Boolean)
            : value;
        },
      };
    };

    // The answer to one question: its validate function on the raw value (true, or what is
    // wrong), then its result function, matching enquirer in a terminal.
    const finishAnswer = (one, value, answers, fieldLabel) => {
      if (typeof one.validate === "function") {
        const verdict = one.validate.call(
          promptThis(one, answers),
          value,
          promptThis(one, answers),
        );
        if (verdict !== true && verdict !== undefined) {
          return {
            problem:
              typeof verdict === "string"
                ? verdict
                : fieldLabel
                  ? `${fieldLabel}: That answer is not valid.`
                  : "That answer is not valid.",
          };
        }
      }
      const final =
        typeof one.result === "function"
          ? one.result.call(promptThis(one, answers), value)
          : value;
      return { value: final };
    };

    // A text as the value of a field: a number, yes or no, a choice by its name (in any case), a
    // list of choices by commas; else the text as it is (and the check says what is wrong).
    const valueOfText = (text, field) => {
      const said = String(text).trim();
      if (field?.type === "number" || field?.type === "integer") {
        const number = Number(said);
        return said !== "" && Number.isFinite(number) ? number : said;
      }
      if (field?.type === "boolean") {
        if (/^(y|yes|true|ok)$/i.test(said)) return true;
        if (/^(n|no|false)$/i.test(said)) return false;
        return said;
      }
      const byName = (names, item) =>
        Array.isArray(names)
          ? (names.find(
              (name) => String(name).toLowerCase() === item.toLowerCase(),
            ) ?? item)
          : item;
      if (field?.type === "array")
        return said
          .split(",")
          .map((item) => item.trim())
          .filter(Boolean)
          .map((item) => byName(field.items?.enum, item));
      if (Array.isArray(field?.enum)) return byName(field.enum, said);
      return String(text);
    };

    // The content of a reply to a form: its data, and its text as the one field the data leaves
    // open (the one it leaves open of the required ones). A text beside data that fills every
    // field is only words. An empty text takes the initial of a question that has one, and is
    // the empty answer of the one text field left open that has none.
    const contentOfReply = (response, schema) => {
      const content = { ...(response?.content || {}) };
      const text = response?.text;
      if (text === undefined || text === null) return { content };
      const keys = Object.keys(schema?.properties || {});
      if (String(text).trim() === "") {
        const empty = (schema?.required || []).filter(
          (key) => content[key] === undefined,
        );
        if (
          empty.length === 1 &&
          schema.properties[empty[0]]?.type === "string" &&
          !Array.isArray(schema.properties[empty[0]]?.enum)
        )
          content[empty[0]] = "";
        return { content };
      }
      let open = keys.filter((key) => content[key] === undefined);
      if (open.length > 1)
        open = open.filter((key) => (schema.required || []).includes(key));
      if (open.length === 0 && keys.every((key) => content[key] !== undefined))
        return { content };
      if (open.length !== 1)
        return { problem: `answer with data that holds ${keys.join(", ")}` };
      content[open[0]] = valueOfText(text, schema.properties[open[0]]);
      return { content };
    };

    // Whether a content fits the flat schema of a form (the schemas fieldsOf makes): what is wrong
    // with it, or null.
    const fitOfAnswer = (schema, content) => {
      const problems = [];
      for (const key of schema?.required || [])
        if (content?.[key] === undefined) problems.push(`${key} is missing`);
      const fits = (field, value) => {
        if (field.type === "string")
          return (
            typeof value === "string" &&
            (!Array.isArray(field.enum) || field.enum.includes(value))
          );
        if (field.type === "number" || field.type === "integer") {
          return (
            typeof value === "number" &&
            Number.isFinite(value) &&
            (field.type !== "integer" || Number.isInteger(value)) &&
            (field.minimum === undefined || value >= field.minimum) &&
            (field.maximum === undefined || value <= field.maximum)
          );
        }
        if (field.type === "boolean") return typeof value === "boolean";
        if (field.type === "array")
          return (
            Array.isArray(value) &&
            value.every((item) => fits(field.items || {}, item))
          );
        return true;
      };
      const expected = (field) => {
        if (Array.isArray(field.enum)) return `one of ${field.enum.join(", ")}`;
        if (field.type === "array")
          return Array.isArray(field.items?.enum)
            ? `a list of ${field.items.enum.join(", ")}`
            : "a list";
        const range = [
          field.minimum !== undefined ? `at least ${field.minimum}` : "",
          field.maximum !== undefined ? `at most ${field.maximum}` : "",
        ]
          .filter(Boolean)
          .join(" and ");
        return `${field.type === "integer" ? "a whole number" : field.type === "number" ? "a number" : field.type === "boolean" ? "yes or no" : "a text"}${range ? ` ${range}` : ""}`;
      };
      for (const [key, field] of Object.entries(schema?.properties || {})) {
        const value = content?.[key];
        if (value !== undefined && !fits(field, value))
          problems.push(
            `${key} is ${expected(field)}, not ${JSON.stringify(value)}`,
          );
      }
      return problems.length ? problems.join("; ") : null;
    };

    // The questions of one run of a flow. `known` holds the replies of the runs before (each
    // { message, action, content, text }); the run asks the next question, and is left there
    // (`waiting` gives the question: index, message, what is shown, the schema). A reply that does
    // not pass validate is asked again; one that does not fit the question fails the step
    // (misfit: 'throw') or is asked again (misfit: 'ask').
    const createAsking = ({
      known,
      checkAnswer,
      misfit = "throw",
      asker,
      redact,
    }) => {
      let asked = 0;
      let pending;
      const safe = (text) => redactTextOf(redact, text);
      const waiting = new Promise((done) => {
        pending = done;
      });
      const leave = (question) => {
        pending(question);
        return new Promise(() => {});
      };

      const elicit = async (message, requestedSchema, check) => {
        const index = asked++;
        const safeMsg = safe(message);
        if (index < known.length) {
          const response = known[index];
          if (
            response.message !== undefined &&
            safe(response.message) !== safeMsg
          ) {
            throw questionError(
              `The flow asked "${safeMsg}" where it asked "${safe(response.message)}" when it ran before. ${asker.again}, so its questions have to be the same each time.`,
              "PROMPT_CHANGED",
            );
          }
          if (response.action !== "accept")
            throw questionError(
              "The question was cancelled.",
              "PROMPT_CANCELLED",
            );
          const filled = contentOfReply(response, requestedSchema);
          if (!filled.problem)
            filled.content = normalizeEnumReply(
              requestedSchema,
              filled.content,
              redact,
            );
          const wrong =
            filled.problem ?? checkAnswer(requestedSchema, filled.content);
          if (wrong) {
            if (misfit === "throw")
              throw questionError(
                `The answer to "${safeMsg}" does not fit the question: ${safe(wrong)}`,
                "PROMPT_INVALID",
              );
            known.length = index;
            return leave({
              index,
              message: safeMsg,
              shown: safe(
                `That answer does not fit the question: ${wrong}.\n${safeMsg}`,
              ),
              requestedSchema,
            });
          }
          // The reply as the content it became: the runs after this one read it so.
          known[index] = {
            message: safeMsg,
            action: "accept",
            content: filled.content,
          };
          const problem = check(filled.content);
          if (!problem) return filled.content;
          known.length = index;
          return leave({
            index,
            message: safeMsg,
            shown: safe(`${problem}\n${safeMsg}`),
            requestedSchema,
          });
        }
        return leave({
          index,
          message: safeMsg,
          shown: safeMsg,
          requestedSchema,
        });
      };

      const ask = async (question, stepPath, options) => {
        if (options?.signal?.aborted)
          throw questionError("The run was stopped.", "RUN_STOPPED");
        const omit = Boolean(options?.omit);
        const about =
          typeof options?.about === "string" && options.about.trim() !== ""
            ? options.about
            : undefined;
        let usedAbout = false;
        const questions = questionsOf(question);
        const answers = {};
        const dynamic = questions.some((one) =>
          ["skip", "initial", "choices"].some(
            (key) => typeof one[key] === "function",
          ),
        );
        // Questions that look at the answers before them are asked one by one; the others in one form.
        const groups = dynamic ? questions.map((one) => [one]) : [questions];
        for (const group of groups) {
          const asking = [];
          for (const one of group) {
            if (valueOfKey(one, "skip", answers) === true) {
              // A skipped question keeps its key, with its initial or an empty text.
              const initial = valueOfKey(one, "initial", answers);
              answers[one.name] = initial === undefined ? "" : initial;
              continue;
            }
            asking.push({
              one,
              fields: fieldsOf(one, answers, asker, redact, stepPath, omit),
            });
          }
          if (asking.length === 0) continue;
          const baseMessage = asking
            .map(({ one }) =>
              typeof one.message === "string" ? one.message : one.name,
            )
            .join("\n");
          const message =
            about && !usedAbout
              ? ((usedAbout = true),
                baseMessage ? `${about}\n${baseMessage}` : about)
              : baseMessage;
          const requestedSchema = {
            type: "object",
            properties: Object.assign(
              {},
              ...asking.map(({ fields }) => fields.properties),
            ),
            ...(asking.some(({ fields }) => fields.required.length)
              ? { required: asking.flatMap(({ fields }) => fields.required) }
              : {}),
          };
          let finished;
          await elicit(message, requestedSchema, (content) => {
            finished = {};
            for (const { one, fields } of asking) {
              if (omit && fields.isOmitted(content)) continue;
              const outcome = finishAnswer(
                one,
                fields.valueOf(content),
                { ...answers, ...finished },
                asking.length > 1 ? fields.label : undefined,
              );
              if (outcome.problem) return outcome.problem;
              finished[one.name] = outcome.value;
            }
            return null;
          });
          Object.assign(answers, finished);
        }
        return answers;
      };

      return { ask, waiting };
    };

    const toolAsker = {
      secret:
        "a tool does not ask its client for one, as MCP keeps secrets out of its forms.",
      flat: "which a tool cannot ask its client: MCP asks with flat fields",
      again: "A tool runs its flow again with each answer",
    };

    // The answers to flat elicitation forms are validated with Flownet's own flat-form checker.
    const checkAnswer = (schema, content) =>
      mcpValidateFlatSchema(schema, content);

    // Runs the flow of a tool: gives `run` what the engine takes from the one who runs it (the
    // asker of its questions, the signal that stops it, the hearer of its steps), and gives back
    // what the flow returned, or the input the tool needs (input_required).
    const runAsking = async (run, ctx, binding) => {
      let state = { answers: [], asking: undefined, progressed: 0 };
      const raw = ctx?.mcpReq?.requestState?.();
      if (raw !== undefined) {
        state = {
          ...state,
          ...mcpStateCodec.open(
            binding.method,
            binding.target,
            binding.args,
            raw,
          ),
        };
      }
      const known = Array.isArray(state.answers) ? state.answers : [];
      for (const [key, response] of Object.entries(
        ctx?.mcpReq?.inputResponses || {},
      )) {
        if (key === `q${known.length}`)
          known.push({ ...response, message: state.asking });
      }

      const { ask, waiting } = createAsking({
        known,
        checkAnswer,
        misfit: "throw",
        asker: toolAsker,
        redact,
      });

      // The run can be stopped: when the client cancels the call, and when it is left at a question
      // (no step of it starts again; a step that runs ends as it would).
      const controller = new AbortController();
      const cancelled = ctx?.mcpReq?.signal;
      if (cancelled?.aborted) controller.abort();
      else
        cancelled?.addEventListener?.("abort", () => controller.abort(), {
          once: true,
        });
      // Each step the run starts is progress for the client, when it asked for it (a progress token).
      const token = ctx?.mcpReq?._meta?.progressToken;
      // The count goes on from the round before (a call that asks runs its flow again): progress
      // only goes up for one call.
      let progressed =
        Number.isInteger(state.progressed) && state.progressed > 0
          ? state.progressed
          : 0;
      // The notifications go out in order, and all of them before the result: a client drops the
      // progress of a call that has ended, so the last step would be lost.
      let sent = Promise.resolve();
      const step =
        token === undefined
          ? undefined
          : (path) => {
              const params = {
                progressToken: token,
                progress: ++progressed,
                message: path,
              };
              sent = sent
                .then(() =>
                  ctx.mcpReq.notify({
                    method: "notifications/progress",
                    params,
                  }),
                )
                .catch(() => {});
            };

      const running = runWithAsker(ask, () =>
        run({ ask, signal: controller.signal, step }),
      ).then((value) => ({ value }));
      // A run that is left, and stopped later, ends with an error nobody waits for.
      running.catch(() => {});
      const outcome = await Promise.race([
        running,
        waiting.then((question) => ({ question })),
      ]);
      await sent;
      if (!outcome.question) return outcome;
      controller.abort();
      const { index, message, shown, requestedSchema } = outcome.question;
      return {
        asking: inputRequired({
          inputRequests: {
            [`q${index}`]: inputRequired.elicit({
              message: shown,
              requestedSchema,
            }),
          },
          requestState: mcpStateCodec.seal(
            binding.method,
            binding.target,
            binding.args,
            { answers: known, asking: message, progressed },
          ),
        }),
      };
    };

    // The one tool of the project: its main (or cli) flow, with the input: of the project file,
    // and what cli.mcp.tool says of it (title, annotations, output).
    const mcpToolName = "completer-order";
    const mcpToolStructured = false;
    const mcpToolConfig = {
      description: "",
      inputSchema: mcpToolSchemas.project_in,
    };

    // The resources: the flows of the project that say resource:, in the order of the flows file.
    // A URI with variables is a template: its variables are the params of the flow.
    const mcpResources = [
      {
        name: "order",
        uri: "cafe://orders/{id}",
        template: true,
        metadata: {},
        Engine: Resource_0,
        List: Completer_0,
        variables: ["id"],
        extended: false,
      },

      {
        name: "table",
        uri: "cafe://tables/{seat}",
        template: true,
        metadata: {},
        Engine: Resource_1,
        List: null,
        variables: ["seat"],
        extended: false,
      },
    ];

    // The resources a template holds (list: <flow>): what the flow returns, each item a text (the
    // value of the one variable of the template) or a map of all its variables, with name, title,
    // description and mimeType if it has them. Each is the template with its variables put in
    // (encoded as a URI needs; a read decodes them). The flow does not ask, and stops when the
    // client cancels; a flow that fails lists nothing, and says why on standard error.
    const listOf = async (resource, signal) => {
      const ask = async () => {
        throw new Error(
          "A flow that lists resources does not ask: it has nobody to answer.",
        );
      };
      let out;
      try {
        out = await new resource.List({ ask, signal, interactive: false }).run(
          {},
        );
      } catch (error) {
        // One list that fails leaves out its own resources, not those of the others.
        console.error(
          `The resources of ${resource.uri} cannot be listed: ${error?.message ?? error}`,
        );
        return { resources: [], failed: true };
      }
      const items = Array.isArray(out)
        ? out
        : out && Array.isArray(out.resources)
          ? out.resources
          : [];
      const template = new UriTemplate(resource.uri);
      const listed = [];
      for (const item of items) {
        const values =
          typeof item === "string" || typeof item === "number"
            ? resource.variables.length === 1
              ? { [resource.variables[0]]: String(item) }
              : null
            : item && typeof item === "object"
              ? Object.fromEntries(
                  resource.variables
                    .filter(
                      (name) => item[name] !== undefined && item[name] !== null,
                    )
                    .map((name) => [
                      name,
                      Array.isArray(item[name])
                        ? item[name].map(String)
                        : String(item[name]),
                    ]),
                )
              : null;
        // An item that does not give every variable would be a URI no read can match: it is left out.
        if (
          !values ||
          resource.variables.some((name) => values[name] === undefined)
        )
          continue;
        const label = Object.values(values).flat().join(", ");
        listed.push({
          uri: template.expand(values),
          name:
            item?.name !== undefined
              ? String(item.name)
              : `${resource.name} ${label}`,
          ...(item?.title !== undefined ? { title: String(item.title) } : {}),
          ...(item?.description !== undefined
            ? { description: String(item.description) }
            : {}),
          ...((item?.mimeType ?? resource.metadata.mimeType) !== undefined
            ? { mimeType: String(item?.mimeType ?? resource.metadata.mimeType) }
            : {}),
        });
      }
      return { resources: listed };
    };

    // What the flow of a resource returns, as the contents of the resource: a text as it is, bytes
    // as a blob, anything else as its JSON.
    const contentsOf = (uri, value, mimeType) => {
      if (value instanceof Uint8Array)
        return [
          {
            uri,
            mimeType: mimeType || "application/octet-stream",
            blob: Buffer.from(value).toString("base64"),
          },
        ];
      if (typeof value === "string")
        return [{ uri, mimeType: mimeType || "text/plain", text: value }];
      return [
        {
          uri,
          mimeType: mimeType || "application/json",
          text: JSON.stringify(value ?? null),
        },
      ];
    };

    // What completes the arguments of the prompts and the variables of the resource templates
    // (complete:): a list of values, or a flow that gives them.
    const mcpCompletions = { prompts: {}, resources: {} };

    (mcpCompletions.resources["cafe://tables/{seat}"] ||= {})["seat"] = {
      Engine: Completer_1,
    };

    // The prompts and resources of the server: a completion for another is refused.
    const completablePrompts = new Set([]);
    const completableResources = new Set([
      "cafe://orders/{id}",
      "cafe://tables/{seat}",
    ]);

    // The values for what has been typed: those of a list that start with it (case ignored), or what
    // the flow returns for { value, arguments }: a list (a text is one value), or { values, total,
    // hasMore }. Values that are not texts, numbers or booleans are left out. At most 100 go out,
    // as MCP says. A completing flow does not ask (prompt:): a completion has nobody to answer,
    // and on stdio the question would go where the messages go. It stops when the client cancels.
    const completionOf = async (spec, value, given, signal) => {
      let values = [];
      let total;
      let hasMore;
      if (spec.values) {
        const typed = String(value ?? "").toLowerCase();
        values = spec.values.filter((one) =>
          one.toLowerCase().startsWith(typed),
        );
      } else {
        const ask = async () => {
          throw new Error(
            "A flow that completes does not ask: it has nobody to answer.",
          );
        };
        const out = await new spec.Engine({
          ask,
          signal,
          interactive: false,
        }).run({ value: String(value ?? ""), arguments: given || {} });
        const list =
          typeof out === "string"
            ? [out]
            : Array.isArray(out)
              ? out
              : out && Array.isArray(out.values)
                ? out.values
                : [];
        values = list
          .filter((one) => ["string", "number", "boolean"].includes(typeof one))
          .map(String);
        if (out && !Array.isArray(out) && typeof out === "object") {
          total = out.total;
          hasMore = out.hasMore;
        }
      }
      const more = values.length > 100;
      return {
        completion: {
          values: values.slice(0, 100),
          total: Number.isInteger(total) ? total : values.length,
          hasMore: more || hasMore === true,
        },
      };
    };

    const createMcpServer = () => {
      const server = new McpServer(
        {
          name: "completer-order",
          version:
            typeof __FNET_VERSION__ === "string" && __FNET_VERSION__
              ? __FNET_VERSION__
              : "0.1.0",
        },
        { jsonSchemaValidator: mcpFlatValidator },
      );

      installMcpToolStateGuard(server, mcpStateCodec, mcpToolRawArgs);

      server.registerTool(mcpToolName, mcpToolConfig, async (args, ctx) => {
        try {
          const outcome = await runAsking(
            async (given) => {
              const AskingEngine = class extends Engine {
                constructor(context) {
                  super({
                    ...(cliInteractive ? {} : { interactive: false }),
                    ...(context || {}),
                    ...given,
                  });
                }
              };

              return await new AskingEngine().run(args);
            },
            ctx,
            {
              method: "tools/call",
              target: mcpToolName,
              args: mcpToolRawArgs.get(ctx?.mcpReq?.signal) ?? (args || {}),
            },
          );
          if (outcome.asking) return outcome.asking;
          return answerOf(outcome.value, mcpToolStructured, mcpToolName);
        } catch (error) {
          if (error instanceof ProtocolError) throw error;
          return failureOf(error);
        }
      });

      // The resources: reading one runs its flow, with the variables of its URI as the params, and
      // what the flow returns is the content. Its prompt: steps ask the client, as those of a tool.
      for (const resource of mcpResources) {
        const read = async (uri, variables, ctx) => {
          const outcome = await runAsking(
            async (given) => {
              const Engine = class extends resource.Engine {
                constructor(context) {
                  super({
                    ...(cliInteractive ? {} : { interactive: false }),
                    ...(context || {}),
                    ...given,
                  });
                }
              };

              return await new Engine().run({ ...(variables || {}) });
            },
            ctx,
            {
              method: "resources/read",
              target: uri.href,
              args: variables || {},
            },
          );
          if (outcome.asking) return outcome.asking;
          return {
            contents: contentsOf(
              uri.href,
              outcome.value,
              resource.metadata.mimeType,
            ),
          };
        };
        if (resource.template) {
          // The variables come as they stand in the URI: they are decoded, so that the flow gets the
          // value a list or a completion gave ("a b", not "a%20b").
          const decoded = (variables) =>
            Object.fromEntries(
              Object.entries(variables || {}).map(([key, value]) => {
                const decode = (one) => {
                  try {
                    return decodeURIComponent(one);
                  } catch {
                    return one;
                  }
                };
                return [
                  key,
                  Array.isArray(value) ? value.map(decode) : decode(value),
                ];
              }),
            );
          server.registerResource(
            resource.name,
            new ResourceTemplate(resource.uri, {
              list: resource.List
                ? (ctx) => listOf(resource, ctx?.mcpReq?.signal)
                : undefined,
            }),
            resource.metadata,
            (uri, variables, ctx) => read(uri, decoded(variables), ctx),
          );
        } else {
          server.registerResource(
            resource.name,
            resource.uri,
            resource.metadata,
            (uri, ctx) => read(uri, {}, ctx),
          );
        }
      }

      // completion/complete, answered here for prompts and resource templates alike: the SDK reads
      // completion only from zod schemas, and the schemas of the prompts are JSON schemas.
      server.server.registerCapabilities({ completions: {} });
      server.server.setRequestHandler(
        "completion/complete",
        async (request, ctx) => {
          const { ref, argument, context } = request.params || {};
          // A prompt or a resource the server does not have is an invalid reference, as MCP says.
          if (ref?.type === "ref/prompt" && !completablePrompts.has(ref.name))
            throw new ProtocolError(
              ProtocolErrorCode.InvalidParams,
              `Prompt ${ref.name} not found`,
            );
          if (
            ref?.type === "ref/resource" &&
            !completableResources.has(ref.uri)
          )
            throw new ProtocolError(
              ProtocolErrorCode.InvalidParams,
              `Resource template ${ref.uri} not found`,
            );
          const table =
            ref?.type === "ref/prompt"
              ? mcpCompletions.prompts[ref.name]
              : mcpCompletions.resources[ref?.uri];
          const spec = table?.[argument?.name];
          if (!spec)
            return { completion: { values: [], total: 0, hasMore: false } };
          return completionOf(
            spec,
            argument.value,
            context?.arguments,
            ctx?.mcpReq?.signal,
          );
        },
      );

      return server;
    };

    const transportType =
      args["mcp-transport"] || args.mcp_transport || "stdio";

    if (transportType === "stdio") {
      // Standard output carries only MCP messages: what the program would print there
      // (print_steps, console.log, or direct process.stdout.write) goes to standard error instead (#286).
      const protocolStdout = divertStdoutToStderr();
      const protocolStdin = divertStdinToNull();

      const createOversizedIdScanner = () => {
        const BEFORE_ROOT = 0;
        const EXPECT_KEY_OR_END = 1;
        const KEY = 2;
        const EXPECT_COLON = 3;
        const VALUE = 4;
        const CLOSED = 5;
        const INVALID = 6;
        const SAFE_INT_RE = /^-?(?:0|[1-9]\d*)$/;
        const utf8 = new TextDecoder("utf-8", { fatal: false });
        const isWs = (b) =>
          b === 0x20 || b === 0x09 || b === 0x0a || b === 0x0d;

        let phase = BEFORE_ROOT;
        let depth = 0;
        let inString = false;
        let escaped = false;
        let keyBuf = [];
        let keyOverflow = false;
        let readingId = false;
        let idBuf = [];
        let idOverflow = false;
        let hasId = false;
        let lastId = undefined;

        const finishId = () => {
          readingId = false;
          if (idOverflow || idBuf.length === 0) return;
          const trimmed = utf8.decode(Uint8Array.from(idBuf)).trim();
          if (!trimmed) return;
          let val;
          try {
            val = JSON.parse(trimmed);
          } catch {
            return;
          }
          if (typeof val === "string") {
            hasId = true;
            lastId = val;
          } else if (
            typeof val === "number" &&
            Number.isSafeInteger(val) &&
            Math.abs(val) < 9007199254740992 &&
            SAFE_INT_RE.test(trimmed)
          ) {
            hasId = true;
            lastId = val;
          }
        };

        const pushByte = (b) => {
          if (inString) {
            if (phase === KEY && depth === 1) {
              if (keyBuf.length < 16) keyBuf.push(b);
              else keyOverflow = true;
            } else if (phase === VALUE && depth === 1 && readingId) {
              if (idBuf.length < 256) idBuf.push(b);
              else idOverflow = true;
            }
            if (escaped) {
              escaped = false;
            } else if (b === 0x5c) {
              escaped = true;
            } else if (b === 0x22) {
              inString = false;
            }
            return;
          }

          if (phase === BEFORE_ROOT) {
            if (isWs(b)) return;
            if (b === 0x7b) {
              depth = 1;
              phase = EXPECT_KEY_OR_END;
            } else {
              phase = INVALID;
            }
            return;
          }

          if (phase === EXPECT_KEY_OR_END) {
            if (isWs(b)) return;
            if (b === 0x22) {
              keyBuf = [];
              keyOverflow = false;
              readingId = false;
              inString = true;
              phase = KEY;
            } else if (b === 0x7d) {
              depth = 0;
              phase = CLOSED;
            } else {
              phase = INVALID;
            }
            return;
          }

          if (phase === EXPECT_COLON) {
            if (isWs(b)) return;
            if (b === 0x3a) {
              idBuf = [];
              idOverflow = false;
              phase = VALUE;
            } else {
              phase = INVALID;
            }
            return;
          }

          if (phase === VALUE) {
            if (depth === 1) {
              if (b === 0x2c) {
                if (readingId) finishId();
                phase = EXPECT_KEY_OR_END;
              } else if (b === 0x7d) {
                if (readingId) finishId();
                depth = 0;
                phase = CLOSED;
              } else if (b === 0x22) {
                inString = true;
                if (readingId) {
                  if (idBuf.length < 256) idBuf.push(b);
                  else idOverflow = true;
                }
              } else if (b === 0x7b || b === 0x5b) {
                depth += 1;
                readingId = false;
                idBuf = [];
              } else if (readingId) {
                if (!isWs(b) || idBuf.length > 0) {
                  if (idBuf.length < 256) idBuf.push(b);
                  else idOverflow = true;
                }
              }
            } else {
              if (b === 0x22) inString = true;
              else if (b === 0x7b || b === 0x5b) depth += 1;
              else if (b === 0x7d || b === 0x5d) depth -= 1;
            }
          }
        };

        // Correct closing quote capture in KEY phase cleanly using slice before quote.
        const feed = (chunk) => {
          if (phase === CLOSED || phase === INVALID) return;
          const len = chunk.length;
          for (let i = 0; i < len; i += 1) {
            const b = chunk[i];
            if (
              inString &&
              phase === KEY &&
              depth === 1 &&
              !escaped &&
              b === 0x22
            ) {
              inString = false;
              if (!keyOverflow) {
                try {
                  const rawKey = utf8.decode(Uint8Array.from(keyBuf));
                  readingId = JSON.parse(`"${rawKey}"`) === "id";
                } catch {
                  readingId = false;
                }
              } else {
                readingId = false;
              }
              phase = EXPECT_COLON;
              continue;
            }
            pushByte(b);
            if (phase === CLOSED || phase === INVALID) break;
          }
        };

        return {
          feed,
          takeId() {
            return hasId ? { found: true, id: lastId } : { found: false };
          },
        };
      };

      const createDepthGuardedStdioInput = (
        input,
        { createScanner, onOversized, onEof } = {},
      ) => {
        const MAX_LINE_BYTES = 16 * 1024 * 1024;
        let lineChunks = [];
        let lineBytes = 0;
        let depth = 0;
        let inString = false;
        let escaped = false;
        let tooDeep = false;
        let overflowed = false;
        let scanner = null;
        let pendingCr = false;
        let eofHandled = false;

        const resetLine = () => {
          lineChunks = [];
          lineBytes = 0;
          depth = 0;
          inString = false;
          escaped = false;
          tooDeep = false;
          overflowed = false;
          scanner = null;
          pendingCr = false;
        };

        const ensureScanner = () => {
          if (!scanner && createScanner) {
            scanner = createScanner();
            for (const prev of lineChunks) scanner.feed(prev);
          }
          lineChunks = [];
        };

        const feedScannerWithoutTrailingCr = (buf) => {
          if (!scanner || buf.length === 0) return;
          if (pendingCr) {
            scanner.feed(Uint8Array.of(0x0d));
            pendingCr = false;
          }
          if (buf[buf.length - 1] === 0x0d) {
            if (buf.length > 1) scanner.feed(buf.subarray(0, buf.length - 1));
            pendingCr = true;
          } else {
            scanner.feed(buf);
          }
        };

        const finalizeLine = (stream, sliceWithNewline) => {
          const content = sliceWithNewline.subarray(
            0,
            sliceWithNewline.length - 1,
          );
          const effectiveLen =
            lineBytes +
            content.length -
            (content.length > 0 && content[content.length - 1] === 0x0d
              ? 1
              : 0);
          if (!overflowed && effectiveLen > MAX_LINE_BYTES) {
            overflowed = true;
            ensureScanner();
          }
          if (overflowed) {
            if (content.length > 0) feedScannerWithoutTrailingCr(content);
            pendingCr = false;
            const scan = scanner ? scanner.takeId() : { found: false };
            if (onOversized) onOversized(scan);
          } else if (!tooDeep && (lineBytes > 0 || content.length > 0)) {
            for (const prev of lineChunks) stream.push(prev);
            stream.push(sliceWithNewline);
          }
          resetLine();
        };

        const flushPending = (stream) => {
          if (overflowed) {
            pendingCr = false;
            const scan = scanner ? scanner.takeId() : { found: false };
            if (onOversized) onOversized(scan);
          } else if (!tooDeep && lineChunks.length > 0) {
            for (const prev of lineChunks) stream.push(prev);
            stream.push(Buffer.from("\n"));
          }
          resetLine();
        };

        const guarded = new Transform({
          transform(chunk, _enc, cb) {
            const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
            let segStart = 0;
            for (let i = 0; i < buf.length; i += 1) {
              const b = buf[i];
              if (b === 10) {
                finalizeLine(this, buf.subarray(segStart, i + 1));
                segStart = i + 1;
                continue;
              }
              if (!overflowed && !tooDeep) {
                if (inString) {
                  if (escaped) escaped = false;
                  else if (b === 92) escaped = true;
                  else if (b === 34) inString = false;
                } else if (b === 34) {
                  inString = true;
                } else if (b === 123 || b === 91) {
                  depth += 1;
                  if (depth > 127) {
                    tooDeep = true;
                    ensureScanner();
                  }
                } else if (b === 125 || b === 93) {
                  if (depth > 0) depth -= 1;
                }
              }
            }
            if (segStart < buf.length) {
              const tail = buf.subarray(segStart);
              if (overflowed) {
                feedScannerWithoutTrailingCr(tail);
              } else if (tooDeep) {
                lineBytes += tail.length;
                feedScannerWithoutTrailingCr(tail);
                if (lineBytes > MAX_LINE_BYTES) overflowed = true;
              } else {
                lineBytes += tail.length;
                if (lineBytes > MAX_LINE_BYTES) {
                  overflowed = true;
                  ensureScanner();
                  feedScannerWithoutTrailingCr(tail);
                } else {
                  lineChunks.push(tail);
                }
              }
            }
            cb();
          },
          flush(cb) {
            flushPending(this);
            cb();
          },
        });

        const handleInputEnd = () => {
          if (eofHandled) return;
          eofHandled = true;
          try {
            input.unpipe(guarded);
            input.pause();
          } catch {}
          // Flush any unterminated trailing line without calling guarded.end() so StdioServerTransport stays open during the 5 s drain.
          flushPending(guarded);
          setImmediate(() => {
            if (onEof) onEof();
          });
        };

        input.once("end", handleInputEnd);
        input.once("close", handleInputEnd);

        const origPause = guarded.pause.bind(guarded);
        guarded.pause = () => {
          input.unpipe(guarded);
          input.pause();
          return origPause();
        };
        guarded.on("close", () => {
          input.off("end", handleInputEnd);
          input.off("close", handleInputEnd);
          input.unpipe(guarded);
          input.pause();
        });
        input.on("error", (err) => guarded.destroy(err));
        input.pipe(guarded, { end: false });
        return guarded;
      };

      const createProtocolStdoutMux = (rawStdout) => {
        const queue = [];
        let writing = false;
        let broken = false;
        let sdkBuf = [];
        let flushWaiters = [];
        let brokenCb = null;

        const resolveFlushers = () => {
          if (flushWaiters.length === 0) return;
          const waiters = flushWaiters;
          flushWaiters = [];
          for (const fn of waiters) fn();
        };

        const markBroken = () => {
          if (broken) return;
          broken = true;
          queue.length = 0;
          sdkBuf = [];
          resolveFlushers();
          try {
            brokenCb?.();
          } catch {}
        };

        const pump = () => {
          if (writing || broken) return;
          if (queue.length === 0) {
            resolveFlushers();
            return;
          }
          writing = true;
          const item = queue.shift();
          try {
            rawStdout.write(item, (err) => {
              writing = false;
              if (err) {
                markBroken();
                return;
              }
              pump();
            });
          } catch {
            writing = false;
            markBroken();
          }
        };

        const writeLine = (line) => {
          if (broken) return;
          queue.push(Buffer.isBuffer(line) ? line : Buffer.from(line, "utf8"));
          pump();
        };

        const sdkStdout = new Writable({
          write(chunk, _enc, cb) {
            const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
            let start = 0;
            for (let i = 0; i < buf.length; i += 1) {
              if (buf[i] === 0x0a) {
                const piece = buf.subarray(start, i + 1);
                if (sdkBuf.length > 0) {
                  sdkBuf.push(piece);
                  writeLine(Buffer.concat(sdkBuf));
                  sdkBuf = [];
                } else {
                  writeLine(piece);
                }
                start = i + 1;
              }
            }
            if (start < buf.length)
              sdkBuf.push(Buffer.from(buf.subarray(start)));
            cb();
          },
          final(cb) {
            if (sdkBuf.length > 0) {
              writeLine(Buffer.concat(sdkBuf));
              sdkBuf = [];
            }
            cb();
          },
        });

        sdkStdout.on("error", markBroken);

        rawStdout.on?.("error", markBroken);

        return {
          sdkStdout,
          writeLine,
          onBroken(fn) {
            brokenCb = fn;
            if (broken) {
              try {
                fn();
              } catch {}
            }
          },
          flush() {
            if (sdkBuf.length > 0) {
              writeLine(Buffer.concat(sdkBuf));
              sdkBuf = [];
            }
            if (broken || (!writing && queue.length === 0))
              return Promise.resolve();
            return new Promise((resolve) => flushWaiters.push(resolve));
          },
        };
      };

      const createDrainingStdioTransport = (
        baseTransport,
        input,
        guardedInput,
        stdoutMux,
        { drainMs = 5000 } = {},
      ) => {
        const inFlightClientReqs = new Set();
        const pendingElicitations = new Map();
        let drainWaiters = [];
        let draining = false;
        let userOnMessage;
        let userOnClose;
        let userOnError;
        let suppressClose = false;

        const eachMsg = (msg, fn) => {
          if (Array.isArray(msg)) {
            for (const item of msg) {
              if (item && typeof item === "object") fn(item);
            }
          } else if (msg && typeof msg === "object") {
            fn(msg);
          }
        };

        const hasId = (m) => m.id !== undefined && m.id !== null;
        const keyOf = (id) => JSON.stringify(id);

        const checkDrained = () => {
          if (inFlightClientReqs.size > 0 || drainWaiters.length === 0) return;
          const waiters = drainWaiters;
          drainWaiters = [];
          for (const fn of waiters) fn();
        };

        baseTransport.onmessage = (message, extra) => {
          eachMsg(message, (m) => {
            if (hasId(m) && typeof m.method === "string") {
              // subscriptions/listen stays open by design until cancelled or transport closes.
              if (m.method !== "subscriptions/listen") {
                inFlightClientReqs.add(keyOf(m.id));
              }
            } else if (
              m.method === "notifications/cancelled" &&
              m.params?.requestId !== undefined &&
              m.params?.requestId !== null
            ) {
              inFlightClientReqs.delete(keyOf(m.params.requestId));
              checkDrained();
            } else if (hasId(m) && !("method" in m)) {
              pendingElicitations.delete(keyOf(m.id));
            }
          });
          userOnMessage?.(message, extra);
        };

        baseTransport.onclose = () => {
          if (suppressClose) return;
          userOnClose?.();
        };

        baseTransport.onerror = (err) => {
          userOnError?.(err);
        };

        stdoutMux.onBroken?.(() => {
          onEof();
        });

        const onOversized = (scan) => {
          try {
            process.stderr.write(
              "MCP stdio message exceeded 16 MiB limit; discarding\n",
            );
          } catch {}
          if (scan?.found) {
            stdoutMux.writeLine(
              `${JSON.stringify({ jsonrpc: "2.0", id: scan.id, error: { code: -32600, message: "Request too large" } })}\n`,
            );
          }
        };

        const stopSchedules = () => {
          const tasks = globalThis[Symbol.for("fnet.schedules")];
          if (!tasks) return;
          for (const task of Array.from(tasks)) {
            tasks.delete(task);
            try {
              task.stop?.();
            } catch {}
          }
        };

        const onEof = async () => {
          if (draining) return;
          draining = true;
          try {
            input.unpipe(guardedInput);
            input.pause();
            input.destroy?.();
          } catch {}

          // Fail pending server->client elicitations immediately so waiting tools do not hang 5 s.
          if (pendingElicitations.size > 0) {
            const pending = Array.from(pendingElicitations.values());
            pendingElicitations.clear();
            for (const rawId of pending) {
              try {
                userOnMessage?.({
                  jsonrpc: "2.0",
                  id: rawId,
                  error: {
                    code: -32000,
                    message: "Client disconnected (stdin EOF)",
                  },
                });
              } catch {}
            }
          }

          if (inFlightClientReqs.size > 0) {
            // Keep the 5 s deadline timer ref'd during active drain so an unref'd promise cannot stall exit.
            await new Promise((resolve) => {
              let settled = false;
              const done = () => {
                if (settled) return;
                settled = true;
                clearTimeout(timer);
                drainWaiters = drainWaiters.filter((fn) => fn !== done);
                resolve();
              };
              const timer = setTimeout(done, drainMs);
              drainWaiters.push(done);
              checkDrained();
            });
          }

          stopSchedules();
          const endAll = globalThis[Symbol.for("fnet.endTree.endAll")];
          if (typeof endAll === "function") {
            try {
              await endAll();
            } catch {}
          }
          try {
            await stdoutMux.flush();
          } catch {}
          suppressClose = true;
          try {
            guardedInput.destroy();
          } catch {}
          try {
            await baseTransport.close?.();
          } catch {}
          process.exit(0);
        };

        const transport = {
          get onmessage() {
            return userOnMessage;
          },
          set onmessage(fn) {
            userOnMessage = fn;
          },
          get onclose() {
            return userOnClose;
          },
          set onclose(fn) {
            userOnClose = fn;
          },
          get onerror() {
            return userOnError;
          },
          set onerror(fn) {
            userOnError = fn;
          },
          setProtocolVersion(version) {
            baseTransport.setProtocolVersion?.(version);
          },
          start() {
            return baseTransport.start();
          },
          async send(message, options) {
            eachMsg(message, (m) => {
              if (m.method === "elicitation/create" && hasId(m)) {
                pendingElicitations.set(keyOf(m.id), m.id);
              }
            });
            try {
              return await baseTransport.send(message, options);
            } finally {
              eachMsg(message, (m) => {
                if (hasId(m) && !("method" in m)) {
                  inFlightClientReqs.delete(keyOf(m.id));
                }
              });
              checkDrained();
            }
          },
          close() {
            if (draining) return Promise.resolve();
            return baseTransport.close();
          },
        };

        return { transport, onOversized, onEof };
      };
      const stdoutMux = createProtocolStdoutMux(protocolStdout);
      let onOversizedRef = () => {};
      let onEofRef = () => {};
      const guardedStdin = createDepthGuardedStdioInput(protocolStdin, {
        createScanner: createOversizedIdScanner,
        onOversized: (scan) => onOversizedRef(scan),
        onEof: () => onEofRef(),
      });
      const baseTransport = new StdioServerTransport(
        guardedStdin,
        stdoutMux.sdkStdout,
        {
          // stdio-guard.njk is the single 16 MiB cap enforcer; prevent ReadBuffer from throwing on 16 MiB + "\n" / "\r\n" or multi-line chunks.
          maxBufferSize: Number.MAX_SAFE_INTEGER,
        },
      );
      const draining = createDrainingStdioTransport(
        baseTransport,
        protocolStdin,
        guardedStdin,
        stdoutMux,
      );
      onOversizedRef = draining.onOversized;
      onEofRef = draining.onEof;
      serveStdio(createMcpServer, { transport: draining.transport });

      return;
    }

    if (transportType === "http") {
      const port = (() => {
        const argv = process.argv.slice(2);
        let rawArg;
        let argFound = false;
        for (let i = 0; i < argv.length; i += 1) {
          const a = argv[i];
          if (a === "--") break;
          if (a === "--cli-port" || a === "--cli_port") {
            if (i + 1 >= argv.length || argv[i + 1].startsWith("--")) {
              console.error(`${a}: needs a value`);
              process.exit(1);
            }
            rawArg = argv[++i];
            argFound = true;
          } else if (
            a.startsWith("--cli-port=") ||
            a.startsWith("--cli_port=")
          ) {
            rawArg = a.slice(a.indexOf("=") + 1);
            argFound = true;
          }
        }
        const checkInt = (raw, label, max) => {
          const trimmed = String(raw).trim();
          if (!/^\d+$/.test(trimmed)) {
            console.error(`Error: ${label}: ${raw}`);
            process.exit(1);
          }
          const n = Number(trimmed);
          if (
            !Number.isSafeInteger(n) ||
            n < 0 ||
            (max !== undefined && n > max)
          ) {
            console.error(`Error: ${label}: ${raw}`);
            process.exit(1);
          }
          return n;
        };
        if (argFound && String(rawArg).trim() !== "")
          return checkInt(rawArg, "Invalid value for --cli-port", 65535);
        for (const key of ["cli-port", "cli_port"]) {
          if (!Object.prototype.hasOwnProperty.call(args, key)) continue;
          let val = args[key];
          if (Array.isArray(val)) val = val[val.length - 1];
          if (val === true) {
            console.error(`--${key}: needs a value`);
            process.exit(1);
          }
          if (
            val !== undefined &&
            val !== null &&
            val !== false &&
            val !== ""
          ) {
            return checkInt(val, "Invalid value for --cli-port", 65535);
          }
        }

        return 3000;
      })();
      const configuredHost = args["cli-host"] || args.cli_host;
      const host = String(configuredHost || "0.0.0.0");
      const basePath = "mcp";
      const mcpEndpoint = `/${basePath}`;
      const verbose = !!(args["cli-verbose"] || args.cli_verbose);
      const log = (...values) => {
        if (verbose) console.log("[MCP]", new Date().toISOString(), ...values);
      };

      // Who may reach the server. On a loopback address: local hosts and pages (against DNS
      // rebinding), and those the project file names (cli.mcp.hosts, cli.mcp.origins), such as
      // the name a reverse proxy in front of it keeps. On any other address: those it names, or
      // every one when it names none.
      const loopback = ["127.0.0.1", "localhost", "::1", "[::1]"].includes(
        host,
      );
      const namedHosts = null;
      const namedOrigins = null;
      const allowedHosts = loopback
        ? [...localhostAllowedHostnames(), ...(namedHosts || [])]
        : namedHosts;
      const allowedOrigins = loopback
        ? [...localhostAllowedOrigins(), ...(namedOrigins || [])]
        : namedOrigins;

      // A 2026-07-28 request is served by a server of its own (createMcpHandler). A 2025 client
      // is served in a session it opens with initialize, as the SDK v1 served it (Mcp-Session-Id,
      // its own stream with GET, DELETE to end it): in a session the server can send it requests,
      // such as the questions of a tool (elicitation/create).
      const handler = createMcpHandler(createMcpServer, { legacy: "reject" });

      const trackSessionActivity = async (
        getSessionId,
        request,
        run,
        activeCounts,
        lastSeen,
        legacySessions,
      ) => {
        const startId =
          typeof getSessionId === "function" ? getSessionId() : getSessionId;
        if (startId)
          activeCounts.set(startId, (activeCounts.get(startId) || 0) + 1);
        let trackedId = startId || null;
        let released = false;
        let onAbort;
        const resolveId = () =>
          trackedId ||
          (typeof getSessionId === "function"
            ? getSessionId()
            : getSessionId) ||
          null;
        const ensureCounted = () => {
          if (trackedId) return;
          const sid = resolveId();
          if (!sid) return;
          trackedId = sid;
          activeCounts.set(sid, (activeCounts.get(sid) || 0) + 1);
        };
        const release = () => {
          if (released) return;
          released = true;
          if (onAbort) request.signal?.removeEventListener?.("abort", onAbort);
          const sid = resolveId();
          if (!sid) return;
          if (trackedId) {
            const next = (activeCounts.get(sid) || 0) - 1;
            if (next > 0) activeCounts.set(sid, next);
            else activeCounts.delete(sid);
          }
          if (legacySessions.has(sid)) lastSeen.set(sid, Date.now());
        };

        let res;
        try {
          res = await run();
        } catch (err) {
          ensureCounted();
          release();
          throw err;
        }

        ensureCounted();
        const ct = (res?.headers?.get?.("content-type") || "").toLowerCase();
        if (res?.body && !res.body.locked && ct.includes("text/event-stream")) {
          const reader = res.body.getReader();
          onAbort = () => {
            release();
            reader.cancel().catch(() => {});
          };
          if (request.signal?.aborted) {
            onAbort();
          } else {
            request.signal?.addEventListener?.("abort", onAbort, {
              once: true,
            });
          }
          const body = new ReadableStream({
            async pull(controller) {
              try {
                const { done, value } = await reader.read();
                if (done) {
                  release();
                  controller.close();
                } else {
                  controller.enqueue(value);
                }
              } catch (err) {
                release();
                controller.error(err);
              }
            },
            cancel(reason) {
              release();
              return reader.cancel(reason).catch(() => {});
            },
          });
          return new Response(body, {
            status: res.status,
            statusText: res.statusText,
            headers: res.headers,
          });
        }

        release();
        return res;
      };
      const legacySessions = new Map();
      // A session nobody has asked for a while is closed (cli.mcp.session_idle, in seconds; 1800):
      // a client that never ends its session does not keep it for the life of the server.
      const sessionIdle = Number(1800) * 1000;
      const lastSeen = new Map();
      const activeCounts = new Map();
      const dropSession = (id) => {
        legacySessions.delete(id);
        lastSeen.delete(id);
        activeCounts.delete(id);
      };
      setInterval(
        () => {
          const now = Date.now();
          for (const [id, transport] of legacySessions) {
            if ((activeCounts.get(id) || 0) > 0) continue;

            if (now - (lastSeen.get(id) || 0) > sessionIdle) {
              dropSession(id);
              transport.close().catch(() => {});
              log("session idle, closed", id);
            }
          }
        },
        Math.min(sessionIdle, 60000),
      ).unref?.();
      const serveLegacy = async (request) => {
        const sessionId = request.headers.get("mcp-session-id");
        if (sessionId) {
          const session = legacySessions.get(sessionId);
          if (session) {
            lastSeen.set(sessionId, Date.now());
            return trackSessionActivity(
              sessionId,
              request,
              () => session.handleRequest(request),
              activeCounts,
              lastSeen,
              legacySessions,
            );
          }
          return Response.json(
            {
              jsonrpc: "2.0",
              error: { code: -32001, message: "Session not found" },
              id: null,
            },
            { status: 404 },
          );
        }
        let initSessionId = null;

        const transport = new WebStandardStreamableHTTPServerTransport({
          sessionIdGenerator: () => crypto.randomUUID(),
          onsessioninitialized: (id) => {
            initSessionId = id;
            legacySessions.set(id, transport);
            lastSeen.set(id, Date.now());
            log("session", id);
          },
          onsessionclosed: (id) => {
            dropSession(id);
            log("session closed", id);
          },
        });
        transport.onclose = () => {
          if (transport.sessionId) dropSession(transport.sessionId);
        };
        await createMcpServer().connect(transport);

        return trackSessionActivity(
          () => initSessionId,
          request,
          () => transport.handleRequest(request),
          activeCounts,
          lastSeen,
          legacySessions,
        );
      };

      const maxBody = parseMaxBody(args, null, 134217728);

      const httpServer = Bun.serve({
        port,
        hostname: host,
        // A stream (the progress of a long tool call, a session's own stream) stays open however
        // long it is quiet.
        idleTimeout: 0,
        maxRequestBodySize: Number.MAX_SAFE_INTEGER,
        async fetch(request, server) {
          const url = new URL(request.url);
          log(request.method, url.pathname);

          // Every endpoint of the server runs the project: the same guards for each.
          const refused =
            (allowedHosts &&
              hostHeaderValidationResponse(request, allowedHosts)) ||
            (allowedOrigins &&
              originValidationResponse(request, allowedOrigins));
          if (refused) return refused;

          if (url.pathname === mcpEndpoint) {
            if (request.method === "POST") {
              const bodyRes = await readWebBodyLimited(request, maxBody);
              if (bodyRes.tooLarge) return web413JsonRpcResponse(maxBody);
              if (bodyRes.error) {
                return Response.json(
                  {
                    jsonrpc: "2.0",
                    error: {
                      code: -32700,
                      message: "Parse error: Invalid JSON",
                    },
                    id: null,
                  },
                  { status: 400 },
                );
              }
              const rawBody = bodyRes.text;
              if (
                (
                  (request.headers.get("content-type") || "").split(";")[0] ||
                  ""
                )
                  .trim()
                  .toLowerCase() === "application/json" &&
                checkJsonDepth(rawBody)
              ) {
                return Response.json(
                  {
                    jsonrpc: "2.0",
                    error: {
                      code: -32700,
                      message: "Parse error: Invalid JSON",
                    },
                    id: null,
                  },
                  { status: 400 },
                );
              }
              request = new Request(request.url, {
                method: request.method,
                headers: request.headers,
                body: rawBody,
                signal: request.signal,
              });
            }
            return (await isLegacyRequest(request.clone()))
              ? serveLegacy(request)
              : handler.fetch(request);
          }

          return new Response("Not found", { status: 404 });
        },
      });

      const boundPort = httpServer.port ?? port;
      console.log(`MCP server started with Streamable HTTP transport`);
      console.log(`MCP endpoint: http://${host}:${boundPort}${mcpEndpoint}`);

      console.log(`Listening on ${host}:${boundPort}`);
      if (!configuredHost)
        console.error(
          "listening on all interfaces; use --cli-host 127.0.0.1 or cli.host to restrict",
        );
      return;
    }

    console.error(`Unknown MCP transport type: ${transportType}`);
    console.error(`Supported types: stdio, http`);
    process.exit(1);
  }

  if (cliErrorFormat === "json") {
    const err = new Error(
      `Unknown CLI mode: ${cliMode}. Available modes: default, call, mcp`,
    );
    err.name = "InputError";
    writeCliErrorJson(err);
  } else {
    console.error(`Unknown CLI mode: ${cliMode}`);
    console.error(`Available modes: default, call, mcp`);
  }
  process.exit(1);
};

run().catch((error) => {
  if (cliErrorFormat === "json") {
    writeCliErrorJson(error, { trimHint: true });
  } else {
    console.error(error.message);
    if (
      error?.code === "ERR_FEATURE_REMOVED" ||
      String(error?.message || "").includes("ERR_FEATURE_REMOVED")
    ) {
      console.error(
        "This program was compiled with trim. Turn it off with features.cli.trim: false (or fbin compile --no-trim).",
      );
    }
  }
  process.exit(1);
});
