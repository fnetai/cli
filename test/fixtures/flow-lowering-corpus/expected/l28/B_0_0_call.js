// BLOCK: /main/b

import Message from "../../core/message.js";

// NEXT : /main/p
import { default as B_0_1_pipeline } from "./B_0_1_pipeline.js";

// BINARY: bin:fx-rate
import { callBin } from "../call-bin.js";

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

          engine?.step?.("/main/b");

          const result = await callBin({
            name: "fx-rate",
            step: "b",
            hasArgs: true,
            args: { pair: v.pair, opts: { k: v.k } },
            timeout: 30000,
            maxBytes: 1024,
            env: { A: v.a },
            cwd: v.dir,
            signal: engine?.signal,
          });

          // NEXT : /main/p

          resolve({
            type: "block",
            from: _this,
            fromType: _this.constructor,
            fromClosure: c,
            toType: B_0_1_pipeline,
            error,
          });
        } catch (error) {
          reject(error);
        }
      })();
    });
  };

  Object.freeze(this);
}

Block.TypeId = "21400552-66d1-6d35-c84c-1a267473a999";
Block.ParentTypeId = "f7c52b59-ff2a-8f45-b60a-4ee53e5d1e77";
Block.IndexKey = "/main/b";
