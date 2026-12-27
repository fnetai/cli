// BLOCK: /main/h

import Message from "../../core/message.js";

export default function Block(context) {
  if (this.constructor !== Block) throw Error(Message.USE_CONSTRUCTOR);

  this.context = context;

  const { engine, flow, caller, error } = context || {};

  const _this = this;

  this.run = function () {
    const args = Array.from(arguments);
    const input = arguments[0];

    return new Promise((resolve, reject) => {
      (async () => {
        try {
          const v = flow.get();

          const m = null;

          const form = null;

          const c = {
            caller,
            resolve,
            reject,
            args,
            get form() {
              return form || caller?.form;
            },

            get module() {
              return m || caller?.module;
            },

            get for() {
              // Proxy pattern for nested loop variable resolution with closure semantics
              // Inner loops shadow outer loops, but parent scope is accessible via fallback
              return caller?.for || {};
            },
          };

          if (engine?.signal?.aborted)
            throw Object.assign(new Error("The run was stopped."), {
              code: "RUN_STOPPED",
            });

          engine?.step?.("/main/h");

          // HTTP configuration
          let url = "https://x.test/";
          let method = "GET";
          let headers = {};
          let timeout = 30000;

          let body = "";

          let params = { q: "s" + v.q };

          // Create HTTP context for modules
          const httpContext = {
            url,
            method,
            headers,
            timeout,
            params: params,
            body: body,
          };

          // If any property is a module function (m::), call it with HTTP context
          if (typeof url === "function") {
            url = await url(httpContext);
          }

          if (typeof method === "function") {
            method = await method(httpContext);
          }

          if (typeof headers === "function") {
            headers = await headers(httpContext);
          }

          if (typeof timeout === "function") {
            timeout = await timeout(httpContext);
          }

          if (typeof params === "function") {
            params = await params(httpContext);
          }

          if (typeof body === "function") {
            body = await body(httpContext);
          }

          // Build URL with query parameters if provided
          let finalUrl = url;

          if (params && Object.keys(params).length > 0) {
            const queryString = new URLSearchParams(params).toString();
            finalUrl = url + (url.includes("?") ? "&" : "?") + queryString;
          }

          // Prepare fetch options (skip null/undefined header values)
          const cleanHeaders = {};
          if (headers && typeof headers === "object") {
            for (const [k, v] of Object.entries(headers)) {
              if (v !== null && v !== undefined) cleanHeaders[k] = v;
            }
          }
          const fetchOptions = {
            method: method,
            headers: cleanHeaders,
          };

          // Add body if present (and not GET/HEAD)

          if (
            body !== undefined &&
            body !== null &&
            method !== "GET" &&
            method !== "HEAD"
          ) {
            // Auto JSON.stringify if body is object
            if (typeof body === "object") {
              fetchOptions.body = JSON.stringify(body);
              // Auto set Content-Type if not already set (case-insensitive)
              if (
                !Object.keys(fetchOptions.headers).some(
                  (k) => k.toLowerCase() === "content-type",
                )
              ) {
                fetchOptions.headers["Content-Type"] = "application/json";
              }
            } else {
              fetchOptions.body =
                typeof body === "string" ? body : String(body);
            }
          }

          // Create abort controller for timeout and outer stop signal
          const controller = new AbortController();
          let timedOut = false;
          const outerSignal = engine?.signal;
          const onOuterAbort = () => controller.abort();
          if (outerSignal) {
            if (outerSignal.aborted) controller.abort();
            else
              outerSignal.addEventListener("abort", onOuterAbort, {
                once: true,
              });
          }
          const timeoutId = setTimeout(() => {
            timedOut = true;
            controller.abort();
          }, timeout);
          fetchOptions.signal = controller.signal;

          let result;

          try {
            // Execute HTTP request
            const response = await fetch(finalUrl, fetchOptions);
            clearTimeout(timeoutId);

            // Check if response is successful (2xx)
            if (!response.ok) {
              throw new Error(
                `HTTP ${response.status}: ${response.statusText}`,
              );
            }

            // Parse response based on Content-Type
            const contentType = response.headers.get("content-type");

            if (contentType && contentType.includes("application/json")) {
              result = await response.json();
            } else if (contentType && contentType.includes("text/")) {
              result = await response.text();
            } else {
              // Try JSON first, fallback to text
              const rawText = await response.text();
              try {
                result = JSON.parse(rawText);
              } catch (e) {
                result = rawText;
              }
            }
          } catch (error) {
            clearTimeout(timeoutId);
            if (!timedOut && outerSignal?.aborted) {
              return reject(
                Object.assign(new Error("The run was stopped."), {
                  code: "RUN_STOPPED",
                }),
              );
            }

            // Handle timeout error
            if (error.name === "AbortError" || timedOut) {
              const timeoutError = new Error(
                `HTTP request timeout after ${timeout}ms: ${finalUrl}`,
              );
              return reject(timeoutError);
            }

            // Handle other errors
            return reject(error);
          } finally {
            outerSignal?.removeEventListener("abort", onOuterAbort);
          }

          resolve();
        } catch (error) {
          reject(error);
        }
      })();
    });
  };

  Object.freeze(this);
}

Block.TypeId = "51d3cd4e-936d-db38-21c1-b596953d81b2";
Block.ParentTypeId = "f7c52b59-ff2a-8f45-b60a-4ee53e5d1e77";
Block.IndexKey = "/main/h";
