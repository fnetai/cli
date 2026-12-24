import "./arm-root.js";
import { divertStdoutToStderr } from "./divert.js";
import argv, { argsParser } from "../default/input.args.js";
import validateInput, {
  schema as inputSchema,
} from "../default/validate_input.js";
import { default as Engine } from "../default/main.js";

import { default as Resource_0 } from "../default/tool_B_1_subworkflow.js";

import { default as Resource_1 } from "../default/tool_B_2_subworkflow.js";

import { default as Completer_0 } from "../default/tool_B_3_subworkflow.js";

import { default as Completer_1 } from "../default/tool_B_4_subworkflow.js";

// Shared: crypto module (used by MCP and Webhook modes)
import crypto from "crypto";

import {
  McpServer,
  ResourceTemplate,
  UriTemplate,
  ProtocolError,
  ProtocolErrorCode,
  fromJsonSchema,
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
  serveStdio,
  StdioServerTransport,
} from "@modelcontextprotocol/server/stdio";
import { Transform } from "node:stream";

const parseArgs = () => {
  return argsParser(process.argv.slice(2));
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

const formatAjvValidationErrors = (errors) => {
  let out = "Validation Errors:";
  for (const err of errors || []) {
    out += `\n- instancePath: ${err.instancePath || ""}\n  schemaPath: ${err.schemaPath || ""}\n  keyword: ${err.keyword || ""}`;
    const entries =
      err.params && typeof err.params === "object"
        ? Object.entries(err.params)
        : [];
    if (entries.length > 0) {
      out += "\n  params:";
      for (const [k, v] of entries) {
        const rendered =
          v !== null && typeof v === "object" ? JSON.stringify(v) : String(v);
        out += `\n    ${k}: ${rendered}`;
      }
    }
    out += `\n  message: ${err.message || "invalid"}`;
  }
  return out;
};

const run = async () => {
  const args = parseArgs();
  const cliMode = args["cli-mode"] || args.cli_mode || "default";

  if (cliMode === "default") {
    // Default mode code
    const engine = new Engine();
    const result = await engine.run(await argv());

    if (typeof result !== "undefined") {
      const stdout_format = args["stdout-format"] || args.stdout_format || null;

      if (stdout_format === "json")
        console.log(JSON.stringify(result, null, 2));
      else console.log(result);
    }
    return;
  }

  if (cliMode === "call") {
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

    const protocolStdout = divertStdoutToStderr();
    let resultWritten = false;

    const redactCallError = (err) => {
      let safeErr = err;
      const redactFn = globalThis[Symbol.for("fnet.secrets.redact")];
      if (typeof redactFn === "function") {
        safeErr = redactFn(safeErr);
      }
      const message =
        safeErr !== null &&
        typeof safeErr === "object" &&
        typeof safeErr.message === "string"
          ? safeErr.message
          : String(safeErr);
      const facts = errorFactsOf(safeErr);
      return { message: String(message), facts };
    };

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
      writeAndExit(
        { error: { message: String(message), ...(facts || {}) } },
        1,
      );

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
      const line = `${JSON.stringify({ error: { message, ...(facts || {}) } })}\n`;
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
      const engine = new Engine();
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

    const failureOf = (error) => ({
      content: [{ type: "text", text: `Error: ${error?.message ?? error}` }],
      isError: true,
      ...(errorFactsOf(error)
        ? { _meta: { "ai.flownet/error": errorFactsOf(error) } }
        : {}),
    });

    // QUESTIONS. A flow that runs as a tool asks its prompt: steps through the client, with
    // the elicitation of MCP: a form of flat fields. The tool answers that it needs input
    // (input_required); the client asks its person (or answers itself) and calls again with the
    // answer, and the flow runs again from the start with the answers it has, until it asks no
    // more. A 2025 client gets the same questions as elicitation/create requests (the SDK does
    // it). The answers of the earlier rounds travel in requestState.

    const questionError = (message, code) =>
      Object.assign(new Error(message), { code });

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
    const fieldsOf = (one, answers, asker) => {
      const type = one.type || "input";
      const text = typeof one.message === "string" ? one.message : one.name;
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
      const field = (schema) => ({
        title: text,
        ...schema,
        ...(initial !== undefined ? { default: initial } : {}),
      });

      if (type === "form") {
        // Several fields of one answer: one field of the form each, given back as one object.
        const parts = choices.map((choice) =>
          typeof choice === "string" ? { name: choice } : choice,
        );
        return {
          properties: Object.fromEntries(
            parts.map((part) => [
              `${one.name}.${part.name}`,
              {
                type: "string",
                title: part.message ?? part.name,
                ...(part.initial !== undefined
                  ? { default: String(part.initial) }
                  : {}),
              },
            ]),
          ),
          required: parts
            .filter((part) => part.initial === undefined)
            .map((part) => `${one.name}.${part.name}`),
          valueOf: (content) =>
            Object.fromEntries(
              parts.map((part) => [
                part.name,
                content[`${one.name}.${part.name}`] ??
                  (part.initial !== undefined ? String(part.initial) : ""),
              ]),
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
        schema = { type: "string", enum: names };
      else if (type === "multiselect")
        schema = { type: "array", items: { type: "string", enum: names } };
      else
        throw questionError(
          `The question "${text}" is a ${type}, ${asker.flat} (input, numeral, confirm, toggle, select, autocomplete, multiselect, list, form).`,
          "PROMPT_NOT_ASKED",
        );
      return {
        properties: { [one.name]: field(schema) },
        required: initial === undefined ? [one.name] : [],
        valueOf: (content) => {
          const value = content[one.name] ?? initial;
          return type === "list"
            ? String(value ?? "")
                .split(",")
                .map((item) => item.trim())
                .filter(Boolean)
            : value;
        },
      };
    };

    // The answer to one question: its result function, then its validate function (true, or
    // what is wrong).
    const finishAnswer = (one, value, answers) => {
      const final =
        typeof one.result === "function"
          ? one.result.call(promptThis(one, answers), value)
          : value;
      if (typeof one.validate === "function") {
        const verdict = one.validate.call(
          promptThis(one, answers),
          final,
          promptThis(one, answers),
        );
        if (verdict !== true && verdict !== undefined)
          return {
            problem:
              typeof verdict === "string"
                ? verdict
                : "That answer is not valid.",
          };
      }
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
    const createAsking = ({ known, checkAnswer, misfit = "throw", asker }) => {
      let asked = 0;
      let pending;
      const waiting = new Promise((done) => {
        pending = done;
      });
      const leave = (question) => {
        pending(question);
        return new Promise(() => {});
      };

      const elicit = async (message, requestedSchema, check) => {
        const index = asked++;
        if (index < known.length) {
          const response = known[index];
          if (response.message !== undefined && response.message !== message) {
            throw questionError(
              `The flow asked "${message}" where it asked "${response.message}" when it ran before. ${asker.again}, so its questions have to be the same each time.`,
              "PROMPT_CHANGED",
            );
          }
          if (response.action !== "accept")
            throw questionError(
              "The question was cancelled.",
              "PROMPT_CANCELLED",
            );
          const filled = contentOfReply(response, requestedSchema);
          const wrong =
            filled.problem ?? checkAnswer(requestedSchema, filled.content);
          if (wrong) {
            if (misfit === "throw")
              throw questionError(
                `The answer to "${message}" does not fit the question: ${wrong}`,
                "PROMPT_INVALID",
              );
            known.length = index;
            return leave({
              index,
              message,
              shown: `That answer does not fit the question: ${wrong}.\n${message}`,
              requestedSchema,
            });
          }
          // The reply as the content it became: the runs after this one read it so.
          known[index] = {
            message: response.message ?? message,
            action: "accept",
            content: filled.content,
          };
          const problem = check(filled.content);
          if (!problem) return filled.content;
          known.length = index;
          return leave({
            index,
            message,
            shown: `${problem}\n${message}`,
            requestedSchema,
          });
        }
        return leave({ index, message, shown: message, requestedSchema });
      };

      const ask = async (question) => {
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
            asking.push({ one, fields: fieldsOf(one, answers, asker) });
          }
          if (asking.length === 0) continue;
          const message = asking
            .map(({ one }) =>
              typeof one.message === "string" ? one.message : one.name,
            )
            .join("\n");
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
              const outcome = finishAnswer(one, fields.valueOf(content), {
                ...answers,
                ...finished,
              });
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

    // The checks of the answers, by their fields (not their texts), and not without end.
    const answerChecks = new Map();
    const checkAnswer = (schema, content) => {
      const key = JSON.stringify(schema, (name, value) =>
        name === "title" ? undefined : value,
      );
      if (!answerChecks.has(key)) {
        if (answerChecks.size >= 256) answerChecks.clear();
        answerChecks.set(key, fromJsonSchema(schema));
      }
      const checked = answerChecks.get(key)["~standard"].validate(content);
      return checked.issues
        ? checked.issues.map((issue) => issue.message).join("; ")
        : null;
    };

    // Runs the flow of a tool: gives `run` what the engine takes from the one who runs it (the
    // asker of its questions, the signal that stops it, the hearer of its steps), and gives back
    // what the flow returned, or the input the tool needs (input_required).
    const runAsking = async (run, ctx) => {
      let state = { answers: [], asking: undefined, progressed: 0 };
      try {
        const raw = ctx?.mcpReq?.requestState?.();
        if (typeof raw === "string" && raw)
          state = {
            ...state,
            ...JSON.parse(Buffer.from(raw, "base64url").toString("utf8")),
          };
      } catch {}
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

      const running = run({ ask, signal: controller.signal, step }).then(
        (value) => ({ value }),
      );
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
          requestState: Buffer.from(
            JSON.stringify({ answers: known, asking: message, progressed }),
          ).toString("base64url"),
        }),
      };
    };

    // The schemas are compiled once, when the server starts, and every server the factory makes
    // shares them (createMcpHandler makes one for each HTTP request). A schema that cannot be
    // compiled stops the program with its name, instead of failing every request.
    const compileSchema = (schema, what) => {
      try {
        return fromJsonSchema(schema);
      } catch (error) {
        console.error(
          `The ${what} cannot be compiled: ${error?.message ?? error}`,
        );
        process.exit(1);
      }
    };

    // The one tool of the project: its main (or cli) flow, with the input: of the project file,
    // and what cli.mcp.tool says of it (title, annotations, output).
    const mcpToolName = "completer-order";
    const mcpToolStructured = false;
    const mcpToolConfig = {
      description: "",
      inputSchema: compileSchema(
        inputSchema,
        `input schema of the project (input:)`,
      ),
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
        out = await new resource.List({ ask, signal }).run({});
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
        const out = await new spec.Engine({ ask, signal }).run({
          value: String(value ?? ""),
          arguments: given || {},
        });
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
      const server = new McpServer({
        name: "completer-order",
        version: "0.0.1",
      });

      server.registerTool(mcpToolName, mcpToolConfig, async (args, ctx) => {
        try {
          const outcome = await runAsking(async (given) => {
            const AskingEngine = class extends Engine {
              constructor(context) {
                super({ ...(context || {}), ...given });
              }
            };

            return await new AskingEngine().run(args);
          }, ctx);
          if (outcome.asking) return outcome.asking;
          return answerOf(outcome.value, mcpToolStructured, mcpToolName);
        } catch (error) {
          return failureOf(error);
        }
      });

      // The resources: reading one runs its flow, with the variables of its URI as the params, and
      // what the flow returns is the content. Its prompt: steps ask the client, as those of a tool.
      for (const resource of mcpResources) {
        const read = async (uri, variables, ctx) => {
          const outcome = await runAsking(async (given) => {
            const Engine = class extends resource.Engine {
              constructor(context) {
                super({ ...(context || {}), ...given });
              }
            };

            return await new Engine().run({ ...(variables || {}) });
          }, ctx);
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

      const createDepthGuardedStdioInput = (input) => {
        const MAX_LINE_BYTES = 10 * 1024 * 1024;
        let lineChunks = [];
        let lineBytes = 0;
        let depth = 0;
        let inString = false;
        let escaped = false;
        let tooDeep = false;
        let overflowed = false;
        const resetLine = () => {
          lineChunks = [];
          lineBytes = 0;
          depth = 0;
          inString = false;
          escaped = false;
          tooDeep = false;
          overflowed = false;
        };
        const guarded = new Transform({
          transform(chunk, _enc, cb) {
            const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
            let segStart = 0;
            for (let i = 0; i < buf.length; i += 1) {
              const b = buf[i];
              if (b === 10) {
                const slice = buf.subarray(segStart, i + 1);
                if (overflowed) {
                  this.push(slice);
                } else if (!tooDeep && (lineBytes > 0 || slice.length > 1)) {
                  for (const prev of lineChunks) this.push(prev);
                  this.push(slice);
                }
                resetLine();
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
                    lineChunks = [];
                  }
                } else if (b === 125 || b === 93) {
                  if (depth > 0) depth -= 1;
                }
              }
            }
            if (segStart < buf.length) {
              const tail = buf.subarray(segStart);
              if (overflowed) {
                this.push(tail);
              } else if (tooDeep) {
                lineBytes += tail.length;
                if (lineBytes > MAX_LINE_BYTES) {
                  overflowed = true;
                  this.push(Buffer.alloc(MAX_LINE_BYTES + 1, 0x20));
                }
              } else {
                lineBytes += tail.length;
                if (lineBytes > MAX_LINE_BYTES) {
                  overflowed = true;
                  for (const prev of lineChunks) this.push(prev);
                  lineChunks = [];
                  this.push(tail);
                } else {
                  lineChunks.push(tail);
                }
              }
            }
            cb();
          },
          flush(cb) {
            if (!overflowed && !tooDeep && lineChunks.length > 0) {
              for (const prev of lineChunks) this.push(prev);
            }
            resetLine();
            cb();
          },
        });
        const origPause = guarded.pause.bind(guarded);
        guarded.pause = () => {
          input.unpipe(guarded);
          input.pause();
          return origPause();
        };
        guarded.on("close", () => {
          input.unpipe(guarded);
          input.pause();
        });
        input.on("error", (err) => guarded.destroy(err));
        input.pipe(guarded);
        return guarded;
      };
      const guardedStdin = createDepthGuardedStdioInput(process.stdin);
      serveStdio(createMcpServer, {
        transport: new StdioServerTransport(guardedStdin, protocolStdout),
      });

      return;
    }

    if (transportType === "http") {
      const port = Number(
        [args["cli-port"], args.cli_port, 3000].find(
          (v) => v !== undefined && v !== null && v !== "" && v !== false,
        ),
      );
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

      const legacySessions = new Map();
      // A session nobody has asked for a while is closed (cli.mcp.session_idle, in seconds; 1800):
      // a client that never ends its session does not keep it for the life of the server.
      const sessionIdle = Number(1800) * 1000;
      const lastSeen = new Map();
      setInterval(
        () => {
          const now = Date.now();
          for (const [id, transport] of legacySessions) {
            if (now - (lastSeen.get(id) || 0) > sessionIdle) {
              legacySessions.delete(id);
              lastSeen.delete(id);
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
            return session.handleRequest(request);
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

        const transport = new WebStandardStreamableHTTPServerTransport({
          sessionIdGenerator: () => crypto.randomUUID(),
          onsessioninitialized: (id) => {
            legacySessions.set(id, transport);
            lastSeen.set(id, Date.now());
            log("session", id);
          },
          onsessionclosed: (id) => {
            legacySessions.delete(id);
            lastSeen.delete(id);
            log("session closed", id);
          },
        });
        transport.onclose = () => {
          if (transport.sessionId) legacySessions.delete(transport.sessionId);
        };
        await createMcpServer().connect(transport);

        return transport.handleRequest(request);
      };

      const httpServer = Bun.serve({
        port,
        hostname: host,
        // A stream (the progress of a long tool call, a session's own stream) stays open however
        // long it is quiet.
        idleTimeout: 0,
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
            if (
              request.method === "POST" &&
              ((request.headers.get("content-type") || "").split(";")[0] || "")
                .trim()
                .toLowerCase() === "application/json"
            ) {
              const rawBody = await request.text();
              if (checkJsonDepth(rawBody)) {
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

  console.error(`Unknown CLI mode: ${cliMode}`);
  console.error(`Available modes: default, call, mcp`);
  process.exit(1);
};

run().catch((error) => {
  console.error(error.message);
  if (
    error?.code === "ERR_FEATURE_REMOVED" ||
    String(error?.message || "").includes("ERR_FEATURE_REMOVED")
  ) {
    console.error(
      "This program was compiled with trim. Turn it off with features.cli.trim: false (or fbin compile --no-trim).",
    );
  }
  process.exit(1);
});
