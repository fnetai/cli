// BLOCK: /main/a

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

          engine?.step?.("/main/a");

          resolve({ type: "return", value: await 1 });
        } catch (error) {
          reject(error);
        }
      })();
    });
  };

  Object.freeze(this);
}

Block.TypeId = "1e8fd4c1-1d99-da4d-2c48-b49978fd5f71";
Block.ParentTypeId = "d9010833-e873-549b-cd3d-540cc5bb799e";
Block.IndexKey = "/main/a";
