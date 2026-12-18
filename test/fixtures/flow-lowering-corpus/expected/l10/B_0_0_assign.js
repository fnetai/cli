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

          flow.set(
            "mix",
            (c.module?.fmt || flow.module?.fmt)(c.for.item, c.form.email, v.x),
          );

          flow.set("only_m", c.module?.double(21) || flow.module?.double(21));

          flow.set("only_for", c.for.item.name);

          flow.set("only_f", c.form.email);

          resolve();
        } catch (error) {
          reject(error);
        }
      })();
    });
  };

  Object.freeze(this);
}

Block.TypeId = "48946aa8-09c8-044b-3d36-f5fb5549f5d3";
Block.ParentTypeId = "f7c52b59-ff2a-8f45-b60a-4ee53e5d1e77";
Block.IndexKey = "/main/a";
