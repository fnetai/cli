// BLOCK: /main/p

import Message from "../../core/message.js";

import { runPipeline } from "../call-bin.js";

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

          // PIPELINE EXECUTION

          const result = await runPipeline({
            binary: "fx",
            step: "p",
            format: "json",

            args: ["--a", v.a],
            input: { x: v.x },
            timeout: v.t,
            isolate: false,
            env: { B: "1" },

            signal: engine?.signal,
          });

          resolve();
        } catch (error) {
          reject(error);
        }
      })();
    });
  };

  Object.freeze(this);
}

Block.TypeId = "788ec8b2-ca66-7416-b286-143dd7e05f14";
Block.ParentTypeId = "f7c52b59-ff2a-8f45-b60a-4ee53e5d1e77";
Block.IndexKey = "/main/p";
