// BLOCK: /main/p

import Message from "../../core/message.js";

import sleep from "../../core/sleep.js";

// RETRYABLE CHILD: /main/p/p_retryable
import B_0_0_0_call from "./B_0_0_0_call.js";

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

          engine?.step?.("/main/p");

          // Retry configuration (always an object)
          const attempts = v.n;
          const initialDelay = v.d;
          const backoff = "exponential";
          const maxDelay = null;

          // Create child block instance
          const retryableBlock = new B_0_0_0_call({
            parent: _this,
            engine: engine,
            flow: flow,
          });

          // Retry logic with backoff
          let lastError;
          let currentDelay = initialDelay;
          let childResult;

          for (let attempt = 1; attempt <= attempts; attempt++) {
            try {
              // Execute child block
              childResult = await retryableBlock.run();

              // Success! Break out of retry loop
              break;
            } catch (error) {
              lastError = error;

              // A stopped run is not tried again: the stop goes on as it is (RUN_STOPPED).
              if (error?.code === "RUN_STOPPED" || engine?.signal?.aborted)
                throw error;

              // Last attempt failed - throw error
              if (attempt === attempts) {
                const failed = new Error(
                  `Retry failed after ${attempts} attempts: ${error.message}`,
                  { cause: error },
                );
                // The failure is the last try's: it keeps what that error is called and carries.
                if (error instanceof Error) {
                  if (typeof error.name === "string" && error.name)
                    failed.name = error.name;
                  if (
                    typeof error.code === "string" ||
                    typeof error.code === "number"
                  )
                    failed.code = error.code;
                  if (typeof error.status === "number")
                    failed.status = error.status;
                }
                throw failed;
              }

              // Wait before retry
              await console.log(v.n);
              await sleep(currentDelay, engine?.signal);

              // Calculate next delay based on backoff strategy
              if (backoff === "exponential") {
                currentDelay = currentDelay * 2;
              } else if (backoff === "linear") {
                currentDelay = currentDelay + initialDelay;
              }
              // 'fixed' keeps currentDelay unchanged

              // Apply maxDelay cap if specified
              if (maxDelay && currentDelay > maxDelay) {
                currentDelay = maxDelay;
              }
            }
          }

          // The child's return, or the step it goes on to
          return resolve(childResult);

          resolve();
        } catch (error) {
          reject(error);
        }
      })();
    });
  };

  Object.freeze(this);
}

Block.TypeId = "2323a33c-d9e9-7905-18b4-6ec105d5e14d";
Block.ParentTypeId = "f7c52b59-ff2a-8f45-b60a-4ee53e5d1e77";
Block.IndexKey = "/main/p";
